import { z } from "zod";
import type { Ctx, Router } from "../http/router.js";
import { HttpError, conflict, forbidden, notFound } from "../http/errors.js";
import { cachedJson, json, redirect, text } from "../http/respond.js";
import { background } from "../services.js";
import { isTrue } from "../env.js";
import { adminKeyUsable } from "../http/router.js";
import { hashPassword, randomToken, safeEqual, sha256Hex } from "../crypto/index.js";
import { getAuthConfig, isGoogleConfigured, requireFullAdmin, saveAuthConfig } from "../auth/guard.js";
import { revokeAllSessions } from "../auth/session.js";
import { cleanText, emailSchema, nameSchema, passwordSchema, roleSchema } from "../auth/validate.js";
import { adminUser, appBase, createUser, linkOrigin, findUserById, issueToken, type UserRow } from "../auth/users.js";
import { audit } from "../integrations/store.js";
import { platformConfirmMail } from "../mail/templates.js";
import { sendMail } from "../mail/index.js";
import { clearTenantCache, createTenant, normalizeSlug, slugAvailable, suggestSlug, updateTenant, type Tenant } from "../tenancy/tenants.js";
import { getStorefront } from "../commerce/storefrontConfig.js";
import { billingEnabled, sampleCatalogue } from "../billing/index.js";
import { maybeSweep, renewInfo, startRenewal, verifyRenewal } from "../billing/orders.js";
import { renewPageCsp, renewPageHtml } from "../billing/renewPage.js";
import { publicPricing } from "../billing/pricing.js";
import { HOLDS_SLUG_SQL, PURGE_SIGNUPS_SQL, REPLACE_SIGNUP_SQL, purgeArgs, checkoutInfo, checkoutStart, checkoutVerify, openCheckout } from "../billing/signupCheckout.js";

const NO_STORE = { "cache-control": "no-store" };
const ok = (data: unknown, status = 200) => json(data, status, NO_STORE);
const backendOf = (t: Tenant): "looq" | "medusa" => (t.config.source.kind === "medusa" ? "medusa" : "looq");

function tenantAdminView(t: Tenant) {
  return { name: t.name, aiEnabled: t.config.aiEnabled, aiCanCompletePayment: t.config.aiCanCompletePayment === true && t.config.hostedMedusa === true, mcpEnabled: t.config.mcpEnabled, backend: backendOf(t) };
}

const actorId = (p: { via: string; user: { id: string } }) => (p.via === "key" ? "admin-key" : `user:${p.user.id}`);
const tpl = (v: string | undefined, slug: string) => (v ? v.replace(/\{slug\}/g, slug).replace(/\/+$/, "") : "");

export function register(r: Router): void {
  /* ---------------- public tenant info ---------------- */
  r.get("/api/tenant/public", async (c) => {
    const t = c.tenant;
    await maybeSweep(c.svc); // renewal reminders for manual payers; throttled. Safety net only: the cron trigger drives the sweep
    const cfg = await getAuthConfig(c.svc, t);
    const med = t.config.source.kind === "medusa" ? t.config.source.medusa : undefined;
    // The name the owner set in Branding wins over the name the store was created with.
    const shown = await getStorefront(c.svc, t).then((sf) => sf.storeName, () => "");
    return cachedJson(c.req, {
      slug: t.slug,
      name: shown || t.name,
      backend: backendOf(t),
      // a new shop starts with sample products until the owner connects their own: both apps label them clearly
      sampleData: sampleCatalogue(c.svc, t),
      ...(med ? { medusa: { baseUrl: med.baseUrl, publishableKey: med.publishableKey } } : {}),
      features: { ai: !!t.config.aiEnabled, google: isGoogleConfigured(cfg), mcp: !!t.config.mcpEnabled },
      aiCanCompletePayment: t.config.aiCanCompletePayment === true && t.config.hostedMedusa === true,
    }, "public, max-age=30, stale-while-revalidate=60");
  });

  /* ---------------- first admin ---------------- */
  r.post("/api/admin/bootstrap-admin", async (c) => {
    // must be the setup key itself, not merely an admin session
    const key = c.header("x-admin-key") ?? "";
    if (!adminKeyUsable(c.svc.env) || !safeEqual(key, c.svc.env.ADMIN_KEY!)) throw forbidden("admin_key_required", "The setup key is required");
    const body = await c.body(z.object({ name: nameSchema, email: emailSchema, password: passwordSchema }));
    const hash = await hashPassword(body.password);
    const u = await createUser(c.svc, c.tenant.id, { email: body.email, name: body.name, passwordHash: hash, role: "admin", verified: true });
    if (!u) throw conflict("email_exists", "An account with this email already exists in this store");
    return ok({ user: adminUser(u) }, 201);
  }, { access: "admin", rate: { limit: 10, windowSec: 60, name: "bootstrap-admin" } });

  /* ---------------- auth settings ---------------- */
  r.get("/api/admin/auth", async (c) => { await requireFullAdmin(c); return ok(await getAuthConfig(c.svc, c.tenant)); }, { access: "admin" });
  r.put("/api/admin/auth", async (c) => {
    const me = await requireFullAdmin(c);
    const body = await c.body(z.object({
      allowSignups: z.boolean().optional(),
      requireEmailVerification: z.boolean().optional(),
      google: z.object({
        enabled: z.boolean().optional(),
        clientId: z.string().trim().max(300).optional(),
        clientSecret: z.string().max(500).nullable().optional(),
        hasSecret: z.boolean().optional(),
      }).optional(),
    }).passthrough());
    const next = await saveAuthConfig(c.svc, c.tenant, {
      allowSignups: body.allowSignups,
      requireEmailVerification: body.requireEmailVerification,
      google: body.google ? { enabled: body.google.enabled, clientId: body.google.clientId, clientSecret: body.google.clientSecret } : undefined,
    });
    if (next.google.enabled && !(next.google.clientId && next.google.hasSecret)) {
      // never leave Google "enabled" half-configured
      await saveAuthConfig(c.svc, c.tenant, { google: { enabled: false } });
      throw new HttpError(422, "google_incomplete", "Google sign-in needs both a client id and a client secret");
    }
    await audit(c.svc, c.tenant.id, actorId(me), "admin", "auth_config_saved", { google: body.google ? { enabled: body.google.enabled, secret: body.google.clientSecret === undefined ? "kept" : body.google.clientSecret === null || body.google.clientSecret === "" ? "removed" : "set" } : undefined, allowSignups: body.allowSignups, requireEmailVerification: body.requireEmailVerification });
    return ok(next);
  }, { access: "admin", rate: { limit: 30, windowSec: 60, name: "admin-auth-config" } });

  /* ---------------- users ---------------- */
  r.get("/api/admin/users", async (c) => {
    await requireFullAdmin(c);
    const q = c.parse(z.object({ q: z.string().max(100).optional(), role: roleSchema.optional(), limit: z.coerce.number().int().min(1).max(500).default(200), offset: z.coerce.number().int().min(0).default(0) }),
      { q: c.query("q"), role: c.query("role"), limit: c.query("limit"), offset: c.query("offset") });
    const where = ["tenant_id = ?"], args: unknown[] = [c.tenant.id];
    if (q.role) { where.push("role = ?"); args.push(q.role); }
    if (q.q) { const like = `%${q.q.toLowerCase().replace(/[%_\\]/g, "")}%`; where.push("(lower(email) LIKE ? OR lower(name) LIKE ?)"); args.push(like, like); }
    const rows = await c.svc.db.all<UserRow>(
      `SELECT id, tenant_id, email, name, phone, role, provider, email_verified, disabled, created_at FROM users WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ? OFFSET ?`, ...args, q.limit, q.offset);
    const total = await c.svc.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM users WHERE ${where.join(" AND ")}`, ...args);
    return ok({ items: rows.map((u) => adminUser(u)), total: total?.n ?? rows.length });
  }, { access: "admin" });

  r.post("/api/admin/users", async (c) => {
    const me = await requireFullAdmin(c);
    const body = await c.body(z.object({ name: nameSchema, email: emailSchema, password: passwordSchema, role: roleSchema.default("customer") }));
    const u = await createUser(c.svc, c.tenant.id, { email: body.email, name: body.name, passwordHash: await hashPassword(body.password), role: body.role, verified: true });
    if (!u) throw conflict("email_exists", "An account with this email already exists in this store");
    await audit(c.svc, c.tenant.id, actorId(me), "admin", "user_created", { userId: u.id, role: u.role });
    return ok({ user: adminUser(u) }, 201);
  }, { access: "admin", rate: { limit: 30, windowSec: 60, name: "admin-users-create" } });

  r.patch("/api/admin/users/:id", async (c) => {
    const me = await requireFullAdmin(c);
    const body = await c.body(z.object({ role: roleSchema.optional(), disabled: z.boolean().optional() }));
    const t = await findUserById(c.svc, c.tenant.id, c.params.id);
    if (!t) throw notFound("user_not_found", "No such user");
    const newRole = body.role ?? t.role;
    const newDisabled = body.disabled ?? !!t.disabled;
    const wasActiveAdmin = t.role === "admin" && !t.disabled;
    if (wasActiveAdmin && !(newRole === "admin" && !newDisabled)) {
      const others = await c.svc.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND role = 'admin' AND disabled = 0 AND id <> ?", c.tenant.id, t.id);
      if (!others || others.n < 1) throw conflict("last_admin", me.user.id === t.id ? "You are the last admin: you can't demote or disable yourself" : "This is the last active admin of the store");
    }
    await c.svc.db.run("UPDATE users SET role = ?, disabled = ? WHERE tenant_id = ? AND id = ?", newRole, newDisabled ? 1 : 0, c.tenant.id, t.id);
    if (newDisabled || newRole !== t.role) await revokeAllSessions(c.svc, c.tenant.id, t.id);
    await audit(c.svc, c.tenant.id, actorId(me), "admin", "user_updated", { userId: t.id, role: `${t.role}->${newRole}`, disabled: newDisabled });
    return ok({ user: adminUser((await findUserById(c.svc, c.tenant.id, t.id))!) });
  }, { access: "admin", rate: { limit: 60, windowSec: 60, name: "admin-users-patch" } });

  /* ---------------- tenant settings ---------------- */
  r.get("/api/admin/tenant", async (c) => { await c.requireAdmin(); return ok(tenantAdminView(c.tenant)); }, { access: "admin" });
  r.put("/api/admin/tenant", async (c) => {
    const me = await requireFullAdmin(c);
    const body = await c.body(z.object({ name: z.string().max(200).transform(cleanText).pipe(z.string().min(1).max(80)).optional(), aiEnabled: z.boolean().optional() }).passthrough());
    const next = await updateTenant(c.svc, c.tenant, { name: body.name, config: body.aiEnabled === undefined ? undefined : { aiEnabled: body.aiEnabled } });
    await audit(c.svc, c.tenant.id, actorId(me), "admin", "tenant_updated", { name: body.name !== undefined, aiEnabled: body.aiEnabled });
    return ok(tenantAdminView(next));
  }, { access: "admin", rate: { limit: 30, windowSec: 60, name: "admin-tenant" } });

  /* ---------------- self-serve store creation (only when PLATFORM_SIGNUP=true) ----------------
   * Two steps, so nobody gets a shop for an address they don't own:
   *  1. POST /api/platform/tenants stores a PENDING sign-up (hashed password, reserved subdomain, 24 h) and mails a link.
   *  2. GET  /api/platform/verify?token=... (the link) creates the shop and its verified owner, then sends them to their admin.
   * Without a mailer (MAILER=console outside development) sign-up is closed: the link could never arrive. */
  const signupOn = (c: Ctx) => { if (!isTrue(c.svc.env.PLATFORM_SIGNUP)) throw notFound("route_not_found", "No such endpoint"); };
  const mailerReady = (c: Ctx) => (c.svc.env.MAILER ?? "console").toLowerCase() !== "console" || c.svc.env.NODE_ENV === "development";
  const SIGNUP_TTL = 24 * 3600;
  const nowSec = () => Math.floor(Date.now() / 1000);
  const purgeExpired = (c: Ctx) => c.svc.db.run(PURGE_SIGNUPS_SQL, ...purgeArgs(nowSec()));
  const pendingHolds = async (c: Ctx, slug: string) => !!(await c.svc.db.first(HOLDS_SLUG_SQL, slug, nowSec()));
  const slugFree = async (c: Ctx, slug: string) => (await slugAvailable(c.svc, slug)) && !(await pendingHolds(c, slug));
  const suggestFree = async (c: Ctx, wanted: string) => {
    for (let i = 0; i < 5; i++) { const s = await suggestSlug(c.svc, i ? `${wanted}-${i}` : wanted); if (!(await pendingHolds(c, s))) return s; }
    return suggestSlug(c.svc, `${wanted}-${Date.now().toString(36)}`);
  };
  const urlsFor = (c: Ctx, slug: string) => {
    const storefrontUrl = tpl(c.svc.env.STOREFRONT_URL, slug) || (c.svc.env.BASE_DOMAIN ? `https://${slug}.${c.svc.env.BASE_DOMAIN}` : linkOrigin(c.svc, slug, c.url.origin));
    return { storefrontUrl, adminUrl: tpl(c.svc.env.ADMIN_URL, slug) || `${storefrontUrl}/admin` };
  };

  // the price looqstore.com shows, in the visitor's currency (country from Cloudflare's edge, never stored)
  r.get("/api/platform/pricing", async (c) => {
    await maybeSweep(c.svc);
    const country = c.req.headers.get("cf-ipcountry") || (c.req as unknown as { cf?: { country?: string } }).cf?.country || "";
    const p = await publicPricing(c.svc, /^[A-Z]{2}$/i.test(country) ? country : "XX");
    return json(p, 200, { "cache-control": "private, max-age=300", vary: "CF-IPCountry" });
  }, { noTenant: true, rate: { limit: 120, windowSec: 60, name: "platform-pricing" } });

  r.get("/api/platform/subdomain-check", async (c) => {
    signupOn(c);
    const { name } = c.parse(z.object({ name: z.string().trim().min(1).max(80) }), { name: c.query("name") });
    const slug = normalizeSlug(name);
    const available = await slugFree(c, slug);
    return ok({ slug, available, suggestion: available ? slug : await suggestFree(c, name) });
  }, { noTenant: true, rate: { limit: 60, windowSec: 60, name: "platform-check" } });

  r.post("/api/platform/tenants", async (c) => {
    signupOn(c);
    if (!mailerReady(c)) throw new HttpError(503, "signup_unavailable", "Sign-up is paused for a moment. Please try again later.");
    const body = await c.body(z.object({
      storeName: z.string().max(200).transform(cleanText).pipe(z.string().min(2).max(80)),
      subdomain: z.string().max(80).optional(),
      email: emailSchema, password: passwordSchema, name: nameSchema,
    }));
    await purgeExpired(c);
    let slug: string;
    if (body.subdomain?.trim()) {
      slug = normalizeSlug(body.subdomain);
      if (!(await slugFree(c, slug))) throw conflict("subdomain_taken", "That address is taken or reserved", { suggestion: await suggestFree(c, body.subdomain) });
    } else slug = await suggestFree(c, body.storeName);
    const { storefrontUrl, adminUrl } = urlsFor(c, slug);
    const raw = randomToken(32);
    // one pending sign-up per email: a new attempt replaces the old one (and frees its subdomain)
    await c.svc.db.run(REPLACE_SIGNUP_SQL, body.email, nowSec() - 90);
    try {
      await c.svc.db.run("INSERT INTO platform_signups (token_hash, slug, store_name, name, email, password_hash, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)",
        await sha256Hex(raw), slug, body.storeName, body.name, body.email, await hashPassword(body.password), new Date().toISOString(), nowSec() + SIGNUP_TTL);
    } catch { throw conflict("subdomain_taken", "That address was just taken, pick another", { suggestion: await suggestFree(c, slug) }); }
    const api = (c.svc.env.PUBLIC_API_URL || c.url.origin).replace(/\/+$/, "");
    const link = `${api}/api/platform/verify?token=${encodeURIComponent(raw)}`;
    background(c.svc, "platform-verify-mail", sendMail(c.svc, { ...platformConfirmMail(body.storeName, body.email, body.name, `${slug}.${c.svc.env.BASE_DOMAIN || new URL(storefrontUrl).host}`, link, billingEnabled(c.svc)), fromName: "looq store" }));
    return ok({ tenant: { slug, name: body.storeName }, storefrontUrl, adminUrl, verificationRequired: true }, 201);
  }, { noTenant: true, rate: { limit: 5, windowSec: 3600, name: "platform-signup" } });

  /* ---------------- contact form on looqstore.com ----------------
   * The message is e-mailed to the team (CONTACT_TO, comma separated) with the visitor as Reply-To, so a plain reply answers them.
   * Nothing from the message is stored: only a daily count in platform_stats, for analytics. */
  r.post("/api/platform/contact", async (c) => {
    const body = await c.body(z.object({
      name: z.string().max(200).transform(cleanText).pipe(z.string().min(1).max(80)),
      email: emailSchema,
      topic: z.enum(["general", "sales", "support", "partnership", "press"]).default("general"),
      message: z.string().max(5000).transform((v) => v.replace(/<[^>]*>/g, "").trim()).pipe(z.string().min(10, "Please write a little more").max(4000)),
      website: z.string().max(200).optional(), // honeypot: real people never fill it
    }));
    if (body.website) return ok({ ok: true });
    const to = (c.svc.env.CONTACT_TO ?? "").split(",").map((x) => x.trim()).filter((x) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x));
    if (!to.length || !mailerReady(c)) throw new HttpError(503, "contact_unavailable", `The contact form is resting. Please email ${c.svc.env.MAIL_REPLY_TO || "support@looqstore.com"}.`);
    const day = new Date().toISOString().slice(0, 10);
    await c.svc.db.run("INSERT INTO platform_stats (metric, day, n) VALUES (?, ?, 1) ON CONFLICT (metric, day) DO UPDATE SET n = n + 1", `contact:${body.topic}`, day);
    const text = `New message from the looqstore.com contact form\n\nName: ${body.name}\nEmail: ${body.email}\nTopic: ${body.topic}\n\n${body.message}\n\n--\nReply to this email to answer ${body.name} directly.`;
    for (const addr of to) await sendMail(c.svc, { to: addr, subject: `[looq store · ${body.topic}] ${body.name}`.slice(0, 150), text, fromName: "looq store contact form", replyTo: body.email, tag: "platform-contact" });
    return ok({ ok: true });
  }, { noTenant: true, rate: { limit: 5, windowSec: 3600, name: "platform-contact" }, maxBody: 16 * 1024 });

  r.get("/api/platform/verify", async (c) => {
    signupOn(c);
    const site = (c.svc.env.SITE_URL || "https://looqstore.com").replace(/\/+$/, "");
    const raw = c.query("token") ?? "";
    const row = raw ? await c.svc.db.first<{ token_hash: string; slug: string; store_name: string; name: string; email: string; password_hash: string; expires_at: number; tenant_id: string | null; rzp_subscription_id: string | null; paid_payment_id: string | null }>(
      "SELECT * FROM platform_signups WHERE token_hash = ?", await sha256Hex(raw)) : null;
    if (!row || (row.expires_at < nowSec() && !row.rzp_subscription_id && !row.paid_payment_id && !row.tenant_id)) {
      if (row) await c.svc.db.run("DELETE FROM platform_signups WHERE token_hash = ? AND rzp_subscription_id IS NULL AND paid_payment_id IS NULL", row.token_hash);
      return redirect(`${site}/signup?error=link_expired`);
    }
    const { adminUrl } = urlsFor(c, row.slug);
    // hosted billing: no shop and no subdomain until the first payment is confirmed. Pay on looqstore.com/checkout first.
    if (billingEnabled(c.svc)) {
      if (row.tenant_id && !row.tenant_id.startsWith("creating")) return redirect(`${adminUrl.replace(/\/admin$/, "")}/login`);
      const checkout = await openCheckout(c.svc, row.token_hash);
      return redirect(`${site}/checkout#${checkout}`, 302, { "cache-control": "no-store", "referrer-policy": "no-referrer" });
    }
    let tenant: Tenant;
    try { tenant = await createTenant(c.svc, row.slug, row.store_name, { source: { kind: "demo" } }); }
    catch { await c.svc.db.run("DELETE FROM platform_signups WHERE token_hash = ?", row.token_hash); return redirect(`${site}/signup?error=address_taken`); }
    const admin = await createUser(c.svc, tenant.id, { email: row.email, name: row.name, passwordHash: row.password_hash, role: "admin", verified: true });
    if (!admin) { await c.svc.db.run("DELETE FROM tenants WHERE id = ?", tenant.id); clearTenantCache(); throw new HttpError(500, "internal_error", "Could not create the store"); }
    await c.svc.db.run("DELETE FROM platform_signups WHERE token_hash = ?", row.token_hash);
    await audit(c.svc, tenant.id, admin.id, "admin", "store_created", { via: "platform_signup" });
    return redirect(`${appBase(c.svc, tenant, "admin", adminUrl)}/login?welcome=1`);
  }, { noTenant: true, rate: { limit: 20, windowSec: 600, name: "platform-verify" } });

  /* ---------------- pay-first checkout on looqstore.com/checkout (hosted billing) ----------------
   * The checkout token travels in the page's #fragment and in POST bodies only, never in a URL the server logs. */
  const tokenBody = z.object({ token: z.string().min(20).max(200) });
  r.post("/api/platform/checkout/info", async (c) => {
    signupOn(c);
    const b = await c.body(tokenBody);
    return json(await checkoutInfo(c.svc, b.token), 200, { "cache-control": "no-store" });
  }, { noTenant: true, rate: { limit: 60, windowSec: 600, name: "platform-checkout-info" } });
  r.post("/api/platform/checkout/start", async (c) => {
    signupOn(c);
    const b = await c.body(tokenBody);
    return json(await checkoutStart(c.svc, b.token), 200, { "cache-control": "no-store" });
  }, { noTenant: true, rate: { limit: 20, windowSec: 600, name: "platform-checkout-start" } });
  r.post("/api/platform/checkout/verify", async (c) => {
    signupOn(c);
    const b = await c.body(tokenBody.extend({
      razorpay_payment_id: z.string().regex(/^pay_[A-Za-z0-9]{6,40}$/),
      razorpay_order_id: z.string().regex(/^order_[A-Za-z0-9]{6,40}$/).optional(),
      razorpay_subscription_id: z.string().regex(/^sub_[A-Za-z0-9]{6,40}$/).optional(),
      razorpay_signature: z.string().regex(/^[a-fA-F0-9]{64}$/),
    }).refine((v) => !!v.razorpay_order_id || !!v.razorpay_subscription_id, { message: "razorpay_order_id is required" }));
    return json(await checkoutVerify(c.svc, b.token, b), 200, { "cache-control": "no-store" });
  }, { noTenant: true, rate: { limit: 20, windowSec: 600, name: "platform-checkout-verify" } });

  /* ---------------- pay again / set up automatic renewal (linked from e-mails; the page is served here, see billing/renewPage.ts) ---------------- */
  r.get("/api/platform/renew", async () => {
    const nonce = randomToken(16);
    return text(renewPageHtml(nonce), 200, "text/html; charset=utf-8", { "content-security-policy": renewPageCsp(nonce), "cache-control": "no-store" });
  }, { noTenant: true, rate: { limit: 60, windowSec: 600, name: "platform-renew-page" } });
  const renewBody = z.object({ token: z.string().min(20).max(200) });
  r.post("/api/platform/renew/info", async (c) => {
    const b = await c.body(renewBody);
    return json(await renewInfo(c.svc, b.token), 200, NO_STORE);
  }, { noTenant: true, rate: { limit: 60, windowSec: 600, name: "platform-renew-info" } });
  r.post("/api/platform/renew/start", async (c) => {
    const b = await c.body(renewBody.extend({ mode: z.enum(["pay", "auto"]) }));
    return json(await startRenewal(c.svc, b.token, b.mode), 200, NO_STORE);
  }, { noTenant: true, rate: { limit: 20, windowSec: 600, name: "platform-renew-start" } });
  r.post("/api/platform/renew/verify", async (c) => {
    const b = await c.body(renewBody.extend({
      razorpay_payment_id: z.string().regex(/^pay_[A-Za-z0-9]{6,40}$/),
      razorpay_order_id: z.string().regex(/^order_[A-Za-z0-9]{6,40}$/).optional(),
      razorpay_subscription_id: z.string().regex(/^sub_[A-Za-z0-9]{6,40}$/).optional(),
      razorpay_signature: z.string().regex(/^[a-fA-F0-9]{64}$/),
    }));
    return json(await verifyRenewal(c.svc, b.token, b), 200, NO_STORE);
  }, { noTenant: true, rate: { limit: 20, windowSec: 600, name: "platform-renew-verify" } });
}
