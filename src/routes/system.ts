/**
 * The platform owner's private dashboard ("system_admin"). Not a shop account: one username, one password kept as the
 * SYSTEM_ADMIN_PASSWORD secret. Sign-in sets a short-lived, signed, HttpOnly cookie scoped to /api/system on the host
 * it was made on. Read-only: it reports sign-ups, sign-ins, shops, subscriptions and revenue across every shop.
 */
import { z } from "zod";
import type { Ctx, Router } from "../http/router.js";
import { rateLimit } from "../http/router.js";
import { HttpError, forbidden, unauthorized, unavailable } from "../http/errors.js";
import { json } from "../http/respond.js";
import { serializeCookie } from "../http/cookies.js";
import { hmacHex, safeEqual, signToken, verifyToken } from "../crypto/index.js";
import { billingEnabled, priceMinor, rzp } from "../billing/index.js";
import type { Services } from "../services.js";
import { getPricingConfig, publicPricing, setPricingConfig } from "../billing/pricing.js";

const USERNAME = "system_admin";
const COOKIE = "ls_sys";
const TTL = 8 * 3600;
const DAY = 86400;
const NO_STORE = { "cache-control": "no-store" };
const now = () => Math.floor(Date.now() / 1000);

function secrets(svc: Services): { password: string; signing: string } {
  const password = svc.env.SYSTEM_ADMIN_PASSWORD ?? "";
  const session = svc.env.SESSION_SECRET ?? "";
  if (password.length < 20 || session.length < 16) throw unavailable("system_admin_off", "The owner dashboard isn't set up on this server");
  return { password, signing: `${session}:system-admin` };
}

const cookie = (c: Ctx, value: string, maxAge: number) =>
  serializeCookie(COOKIE, value, { httpOnly: true, secure: c.svc.env.NODE_ENV !== "development", sameSite: "Strict", path: "/api/system", maxAge });

async function requireSystem(c: Ctx): Promise<void> {
  const { signing } = secrets(c.svc);
  const tok = c.cookies[COOKIE];
  const p = tok ? await verifyToken<{ sub: string }>(signing, tok) : null;
  if (!p || p.sub !== USERNAME) throw unauthorized("system_signed_out", "Please sign in again");
}

/** Same-origin only: the dashboard is a page on the admin host, never another site. */
function sameOrigin(c: Ctx): void {
  const origin = c.req.headers.get("origin");
  const host = (c.req.headers.get("host") ?? new URL(c.req.url).host).toLowerCase();
  if (!origin) return;
  try { if (new URL(origin).host.toLowerCase() === host) return; } catch { /* fall through */ }
  throw forbidden("origin_not_allowed", "Cross-origin request blocked");
}

/* Razorpay invoices are the money actually collected (GST included). Cached per isolate for 5 minutes. */
let revenueCache: { at: number; key: string; value: { collectedMinor: number; invoices: number } } | null = null;
async function collectedRevenue(svc: Services, subIds: string[]): Promise<{ collectedMinor: number; invoices: number } | null> {
  if (!billingEnabled(svc) || !subIds.length) return { collectedMinor: 0, invoices: 0 };
  const key = subIds.join(",");
  if (revenueCache && revenueCache.key === key && Date.now() - revenueCache.at < 5 * 60_000) return revenueCache.value;
  try {
    let collectedMinor = 0, invoices = 0;
    for (const id of subIds.slice(0, 60)) {
      const r = await rzp<{ items?: { status: string; amount_paid?: number }[] }>(svc, "GET", `/invoices?subscription_id=${encodeURIComponent(id)}&count=100`);
      for (const inv of r.items ?? []) if (inv.status === "paid") { collectedMinor += inv.amount_paid ?? 0; invoices++; }
    }
    revenueCache = { at: Date.now(), key, value: { collectedMinor, invoices } };
    return revenueCache.value;
  } catch (e) {
    console.error("[system] revenue lookup failed:", e instanceof Error ? e.message : "error");
    return null;
  }
}

interface ShopRow {
  id: string; slug: string; name: string; created_at: string; status: string | null; paid_count: number | null;
  current_end: number | null; rzp_subscription_id: string | null; owner: string | null; last_login: number | null; orders: number; customers: number;
}

async function stats(svc: Services) {
  const ts = now(), since30 = ts - 30 * DAY;
  const exempt = new Set((svc.env.BILLING_EXEMPT ?? "demo").split(",").map((s) => s.trim()).filter(Boolean));
  const shops = (await svc.db.all<ShopRow>(`
    SELECT t.id, t.slug, t.name, t.created_at, b.status, b.paid_count, b.current_end, b.rzp_subscription_id,
      (SELECT email FROM users u WHERE u.tenant_id = t.id AND u.role = 'admin' ORDER BY u.rowid LIMIT 1) AS owner,
      (SELECT MAX(at) FROM login_events l WHERE l.tenant_id = t.id) AS last_login,
      (SELECT COUNT(*) FROM orders o WHERE o.tenant_id = t.id) AS orders,
      (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id AND u.role = 'customer') AS customers
    FROM tenants t LEFT JOIN billing_subscriptions b ON b.tenant_id = t.id ORDER BY t.created_at DESC LIMIT 500`));

  const kind = (s: ShopRow) => {
    if (exempt.has(s.slug)) return "free";
    if (s.status === "active" || (s.status === "authenticated" && (s.paid_count ?? 0) > 0)) return "paying";
    if (s.status === "pending" || s.status === "halted") return "past_due";
    if (s.status === "cancelled" || s.status === "completed" || s.status === "expired") return (s.current_end ?? 0) > ts ? "ending" : "ended";
    return "unpaid";
  };
  const counts = { total: 0, paying: 0, past_due: 0, ending: 0, ended: 0, unpaid: 0, free: 0 } as Record<string, number>;
  for (const s of shops) { counts.total++; counts[kind(s)]++; }

  const price = priceMinor(svc);
  const payments = shops.reduce((n, s) => n + (exempt.has(s.slug) ? 0 : s.paid_count ?? 0), 0);
  const subIds = shops.filter((s) => !exempt.has(s.slug) && (s.paid_count ?? 0) > 0 && s.rzp_subscription_id).map((s) => s.rzp_subscription_id!);
  const collected = await collectedRevenue(svc, subIds);

  // sign-ups still on file (finished ones become shops; abandoned ones are purged after their hold ends)
  const signups = await svc.db.all<{ created_at: string; verified: number; rzp_subscription_id: string | null; tenant_id: string | null }>(
    "SELECT created_at, verified, rzp_subscription_id, tenant_id FROM platform_signups");
  const isoAgo = (d: number) => new Date((ts - d * DAY) * 1000).toISOString();
  const pending = signups.filter((s) => !s.tenant_id || s.tenant_id.startsWith("creating"));

  const logins = await svc.db.all<{ owner: number; day: number; n: number }>(`
    SELECT CASE WHEN u.role IN ('admin', 'staff') THEN 1 ELSE 0 END AS owner, CAST((? - l.at) / 86400 AS INTEGER) AS day, COUNT(*) AS n
    FROM login_events l LEFT JOIN users u ON u.id = l.user_id AND u.tenant_id = l.tenant_id
    WHERE l.at >= ? GROUP BY owner, day`, ts, since30);
  const uniq = await svc.db.all<{ owner: number; n: number }>(`
    SELECT CASE WHEN u.role IN ('admin', 'staff') THEN 1 ELSE 0 END AS owner, COUNT(DISTINCT l.user_id) AS n
    FROM login_events l LEFT JOIN users u ON u.id = l.user_id AND u.tenant_id = l.tenant_id WHERE l.at >= ? GROUP BY owner`, since30);
  const sumLogins = (owner: number, days: number) => logins.filter((r) => r.owner === owner && r.day < days).reduce((n, r) => n + r.n, 0);

  // last 30 days, oldest first (index 0 = 29 days ago)
  const daily = Array.from({ length: 30 }, (_, i) => {
    const dayAgo = 29 - i;
    const start = new Date((ts - dayAgo * DAY) * 1000).toISOString().slice(0, 10);
    return {
      date: start,
      logins: logins.filter((r) => r.day === dayAgo).reduce((n, r) => n + r.n, 0),
      signups: signups.filter((s) => s.created_at.slice(0, 10) === start).length,
      newShops: shops.filter((s) => s.created_at.slice(0, 10) === start && !exempt.has(s.slug)).length,
    };
  });

  return {
    generatedAt: new Date(ts * 1000).toISOString(),
    currency: "INR",
    priceMinor: price,
    shops: counts,
    newShops: { d7: shops.filter((s) => !exempt.has(s.slug) && s.created_at >= isoAgo(7)).length, d30: shops.filter((s) => !exempt.has(s.slug) && s.created_at >= isoAgo(30)).length },
    revenue: {
      mrrMinor: counts.paying * price,
      payments,
      collectedMinor: collected?.collectedMinor ?? payments * price,
      collectedExact: collected !== null,
    },
    signups: {
      d1: signups.filter((s) => s.created_at >= isoAgo(1)).length,
      d7: signups.filter((s) => s.created_at >= isoAgo(7)).length,
      d30: signups.filter((s) => s.created_at >= isoAgo(30)).length,
      waitingForEmail: pending.filter((s) => !s.verified).length,
      waitingForPayment: pending.filter((s) => s.verified).length,
    },
    logins: {
      owners: { d1: sumLogins(1, 1), d7: sumLogins(1, 7), d30: sumLogins(1, 30), unique30: uniq.find((u) => u.owner === 1)?.n ?? 0 },
      shoppers: { d1: sumLogins(0, 1), d7: sumLogins(0, 7), d30: sumLogins(0, 30), unique30: uniq.find((u) => u.owner === 0)?.n ?? 0 },
    },
    daily,
    shopList: shops.map((s) => ({
      slug: s.slug, name: s.name, createdAt: s.created_at, owner: s.owner, state: kind(s), subscriptionStatus: s.status,
      payments: s.paid_count ?? 0, paidUntil: s.current_end, lastLoginAt: s.last_login, orders: s.orders, customers: s.customers,
    })),
  };
}

export function register(r: Router): void {
  r.post("/api/system/login", async (c) => {
    sameOrigin(c);
    const { password, signing } = secrets(c.svc);
    // strict, cross-isolate limits: 5 tries per address and 20 in total per 15 minutes
    await rateLimit(c.svc, "system-login-ip", c.ip, 5, 900);
    await rateLimit(c.svc, "system-login-all", "all", 20, 900);
    const b = await c.body(z.object({ username: z.string().max(100), password: z.string().max(200) }));
    const good = b.username.trim().toLowerCase() === USERNAME
      && safeEqual(await hmacHex(signing, b.password), await hmacHex(signing, password));
    if (!good) throw new HttpError(401, "invalid_credentials", "That username and password don't match");
    const tok = await signToken(signing, { sub: USERNAME }, TTL);
    return json({ ok: true }, 200, { ...NO_STORE, "set-cookie": cookie(c, tok, TTL) });
  }, { noTenant: true, noCsrf: true, maxBody: 1024, rate: { limit: 10, windowSec: 900, name: "system-login" } });

  r.post("/api/system/logout", async (c) => {
    sameOrigin(c);
    return json({ ok: true }, 200, { ...NO_STORE, "set-cookie": cookie(c, "", 0) });
  }, { noTenant: true, noCsrf: true, rate: { limit: 60, windowSec: 60, name: "system-logout" } });

  r.get("/api/system/me", async (c) => {
    await requireSystem(c);
    return json({ ok: true, username: USERNAME }, 200, NO_STORE);
  }, { noTenant: true, rate: { limit: 120, windowSec: 60, name: "system-me" } });

  r.get("/api/system/pricing", async (c) => {
    await requireSystem(c);
    return json({ config: await getPricingConfig(c.svc), chargedInr: priceMinor(c.svc) / 100, preview: { IN: await publicPricing(c.svc, "IN"), US: await publicPricing(c.svc, "US"), GB: await publicPricing(c.svc, "GB") } }, 200, NO_STORE);
  }, { noTenant: true, rate: { limit: 60, windowSec: 60, name: "system-pricing" } });

  r.put("/api/system/pricing", async (c) => {
    sameOrigin(c);
    await requireSystem(c);
    const money = (max: number) => z.number().finite().min(0.5).max(max);
    const b = await c.body(z.object({
      priceUsd: money(100),
      compareAtUsd: money(500).nullable(),
      compareAtInr: z.number().int().min(1).max(50_000).nullable(),
      promo: z.object({
        active: z.boolean(),
        label: z.string().trim().max(60).transform((s) => s.replace(/[<>]/g, "")),
        endsAt: z.string().datetime().nullable(),
      }),
    }));
    if (b.compareAtUsd !== null && b.compareAtUsd <= b.priceUsd) throw new HttpError(422, "validation_failed", "The struck-through US price must be higher than the price");
    if (b.compareAtInr !== null && b.compareAtInr <= priceMinor(c.svc) / 100) throw new HttpError(422, "validation_failed", "The struck-through rupee price must be higher than what is charged");
    if (b.promo.active && !b.promo.label) throw new HttpError(422, "validation_failed", "Give the offer a label");
    await setPricingConfig(c.svc, b);
    return json({ ok: true, config: b }, 200, NO_STORE);
  }, { noTenant: true, noCsrf: true, maxBody: 2048, rate: { limit: 30, windowSec: 600, name: "system-pricing-save" } });

  r.get("/api/system/stats", async (c) => {
    await requireSystem(c);
    return json(await stats(c.svc), 200, NO_STORE);
  }, { noTenant: true, rate: { limit: 60, windowSec: 60, name: "system-stats" } });
}


