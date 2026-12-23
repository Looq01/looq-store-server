import { z } from "zod";
import type { Ctx, Router } from "../http/router.js";
import { HttpError, conflict, forbidden, notFound } from "../http/errors.js";
import { cachedJson, json } from "../http/respond.js";
import { background } from "../services.js";
import { isTrue } from "../env.js";
import { adminKeyUsable } from "../http/router.js";
import { hashPassword, safeEqual } from "../crypto/index.js";
import { getAuthConfig, isGoogleConfigured, requireFullAdmin, saveAuthConfig } from "../auth/guard.js";
import { revokeAllSessions } from "../auth/session.js";
import { cleanText, emailSchema, nameSchema, passwordSchema, roleSchema } from "../auth/validate.js";
import { adminUser, appBase, createUser, linkOrigin, findUserById, issueToken, type UserRow } from "../auth/users.js";
import { audit } from "../integrations/store.js";
import { verifyEmailMail } from "../mail/templates.js";
import { sendMail } from "../mail/index.js";
import { clearTenantCache, createTenant, normalizeSlug, slugAvailable, suggestSlug, updateTenant, type Tenant } from "../tenancy/tenants.js";
import { getStorefront } from "../commerce/storefrontConfig.js";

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
    const cfg = await getAuthConfig(c.svc, t);
    const med = t.config.source.kind === "medusa" ? t.config.source.medusa : undefined;
    // The name the owner set in Branding wins over the name the store was created with.
    const shown = await getStorefront(c.svc, t).then((sf) => sf.storeName, () => "");
    return cachedJson(c.req, {
      slug: t.slug,
      name: shown || t.name,
      backend: backendOf(t),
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

  /* ---------------- self-serve store creation (only when PLATFORM_SIGNUP=true) ---------------- */
  const signupOn = (c: Ctx) => { if (!isTrue(c.svc.env.PLATFORM_SIGNUP)) throw notFound("route_not_found", "No such endpoint"); };

  r.get("/api/platform/subdomain-check", async (c) => {
    signupOn(c);
    const { name } = c.parse(z.object({ name: z.string().trim().min(1).max(80) }), { name: c.query("name") });
    const slug = normalizeSlug(name);
    const available = await slugAvailable(c.svc, slug);
    return ok({ slug, available, suggestion: available ? slug : await suggestSlug(c.svc, name) });
  }, { noTenant: true, rate: { limit: 30, windowSec: 60, name: "platform-check" } });

  r.post("/api/platform/tenants", async (c) => {
    signupOn(c);
    const body = await c.body(z.object({
      storeName: z.string().max(200).transform(cleanText).pipe(z.string().min(2).max(80)),
      subdomain: z.string().max(80).optional(),
      email: emailSchema, password: passwordSchema, name: nameSchema,
    }));
    let slug: string;
    if (body.subdomain?.trim()) {
      slug = normalizeSlug(body.subdomain);
      if (!(await slugAvailable(c.svc, slug))) throw conflict("subdomain_taken", "That address is taken or reserved", { suggestion: await suggestSlug(c.svc, body.subdomain) });
    } else slug = await suggestSlug(c.svc, body.storeName);
    const hash = await hashPassword(body.password);
    // build the links first: with no trustworthy base URL configured we refuse before creating anything
    const storefrontUrl = tpl(c.svc.env.STOREFRONT_URL, slug) || (c.svc.env.BASE_DOMAIN ? `https://${slug}.${c.svc.env.BASE_DOMAIN}` : linkOrigin(c.svc, slug, c.url.origin));
    const adminUrl = tpl(c.svc.env.ADMIN_URL, slug) || `${storefrontUrl}/admin`;
    let tenant: Tenant;
    try { tenant = await createTenant(c.svc, slug, body.storeName, { source: { kind: "demo" } }); }
    catch { throw conflict("subdomain_taken", "That address was just taken, pick another", { suggestion: await suggestSlug(c.svc, slug) }); }
    // the owner proves their mailbox before the first sign-in (default AuthConfig.requireEmailVerification = true),
    // unless no real mailer is configured (MAILER=console): then the link could never arrive and the owner would be locked out
    const canMail = (c.svc.env.MAILER ?? "console").toLowerCase() !== "console";
    const admin = await createUser(c.svc, tenant.id, { email: body.email, name: body.name, passwordHash: hash, role: "admin", verified: !canMail });
    if (!admin) { await c.svc.db.run("DELETE FROM tenants WHERE id = ?", tenant.id); clearTenantCache(); throw new HttpError(500, "internal_error", "Could not create the store"); }
    if (canMail) background(c.svc, "platform-verify-mail", (async () => {
      const raw = await issueToken(c.svc, tenant.id, admin.id, "verify", 24 * 3600);
      await sendMail(c.svc, verifyEmailMail(tenant.name, admin.email, admin.name, `${appBase(c.svc, tenant, "admin", adminUrl)}/verify?token=${encodeURIComponent(raw)}`));
    })());
    return ok({ tenant: { slug: tenant.slug, name: tenant.name }, storefrontUrl, adminUrl, verificationRequired: canMail }, 201);
  }, { noTenant: true, rate: { limit: 5, windowSec: 3600, name: "platform-signup" } });
}
