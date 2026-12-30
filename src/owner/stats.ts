/** Everything the owner dashboard reports, across every shop. A handful of cheap queries; the result is cached for 20 s per isolate. */
import { billingEnabled, priceMinor, rzp } from "../billing/index.js";
import type { Services } from "../services.js";

const DAY = 86400;
const IST = 19800; // days run on India time
const now = () => Math.floor(Date.now() / 1000);
const istDay = (epochSec: number) => new Date((epochSec + IST) * 1000).toISOString().slice(0, 10);
const isoDay = (iso: string) => istDay(Math.floor(Date.parse(iso) / 1000) || 0);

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
  id: string; slug: string; name: string; created_at: string; status: string | null; paid_count: number | null; sub_updated: number | null;
  current_end: number | null; rzp_subscription_id: string | null; owner: string | null; last_login: number | null; orders: number; customers: number;
}
interface SignupRow { created_at: string; verified: number; rzp_subscription_id: string | null; tenant_id: string | null; email: string; expires_at: number }
export interface ActivityItem { at: number; kind: "shop" | "signup" | "order" | "payment"; text: string }

let cache: { at: number; value: Awaited<ReturnType<typeof compute>> } | null = null;
export async function stats(svc: Services, fresh = false) {
  if (!fresh && cache && Date.now() - cache.at < 20_000) return cache.value;
  const value = await compute(svc);
  cache = { at: Date.now(), value };
  return value;
}
/** Tests clear this between runs. */
export const clearStatsCache = () => { cache = null; };

async function compute(svc: Services) {
  const ts = now(), since30 = ts - 31 * DAY;
  const exempt = new Set((svc.env.BILLING_EXEMPT ?? "demo").split(",").map((s) => s.trim()).filter(Boolean));
  const shops = (await svc.db.all<ShopRow>(`
    SELECT t.id, t.slug, t.name, t.created_at, b.status, b.paid_count, b.current_end, b.rzp_subscription_id, b.updated_at AS sub_updated,
      (SELECT email FROM users u WHERE u.tenant_id = t.id AND u.role = 'admin' ORDER BY u.rowid LIMIT 1) AS owner,
      (SELECT MAX(at) FROM login_events l WHERE l.tenant_id = t.id) AS last_login,
      (SELECT COUNT(*) FROM orders o WHERE o.tenant_id = t.id) AS orders,
      (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id AND u.role = 'customer') AS customers
    FROM tenants t LEFT JOIN billing_subscriptions b ON b.tenant_id = t.id ORDER BY t.created_at DESC LIMIT 500`));
  const isFree = (s: ShopRow) => exempt.has(s.slug);

  const kind = (s: ShopRow) => {
    if (isFree(s)) return "free";
    if (s.status === "active" || (s.status === "authenticated" && (s.paid_count ?? 0) > 0)) return "paying";
    if (s.status === "pending" || s.status === "halted") return "past_due";
    if (s.status === "cancelled" || s.status === "completed" || s.status === "expired") return (s.current_end ?? 0) > ts ? "ending" : "ended";
    return "unpaid";
  };
  const counts = { total: 0, paying: 0, past_due: 0, ending: 0, ended: 0, unpaid: 0, free: 0 } as Record<string, number>;
  for (const s of shops) { counts.total++; counts[kind(s)]++; }

  const price = priceMinor(svc);
  const real = shops.filter((s) => !isFree(s));
  const payments = real.reduce((n, s) => n + (s.paid_count ?? 0), 0);
  const subIds = real.filter((s) => (s.paid_count ?? 0) > 0 && s.rzp_subscription_id).map((s) => s.rzp_subscription_id!);
  const collected = await collectedRevenue(svc, subIds);
  const collectedMinor = collected?.collectedMinor ?? payments * price;

  // sign-ups still on file (finished ones become shops; abandoned ones are purged after their hold ends)
  const signups = await svc.db.all<SignupRow>("SELECT created_at, verified, rzp_subscription_id, tenant_id, email, expires_at FROM platform_signups");
  const isoAgo = (d: number) => new Date((ts - d * DAY) * 1000).toISOString();
  const unfinished = signups.filter((s) => !s.tenant_id || s.tenant_id.startsWith("creating"));
  const live = unfinished.filter((s) => s.expires_at > ts);
  const abandoned = unfinished.filter((s) => s.expires_at <= ts);

  // last 30 days, oldest first (index 0 = 29 days ago), on India-time days
  const days = Array.from({ length: 30 }, (_, i) => istDay(ts - (29 - i) * DAY));
  const first = days[0], today = days[29], weekStart = days[23];

  const logins = await svc.db.all<{ d: string; owner: number; n: number }>(`
    SELECT strftime('%Y-%m-%d', l.at + ${IST}, 'unixepoch') AS d, CASE WHEN u.role IN ('admin', 'staff') THEN 1 ELSE 0 END AS owner, COUNT(*) AS n
    FROM login_events l LEFT JOIN users u ON u.id = l.user_id AND u.tenant_id = l.tenant_id
    WHERE l.at >= ? GROUP BY d, owner`, since30);
  const uniq = await svc.db.all<{ owner: number; n: number }>(`
    SELECT CASE WHEN u.role IN ('admin', 'staff') THEN 1 ELSE 0 END AS owner, COUNT(DISTINCT l.user_id) AS n
    FROM login_events l LEFT JOIN users u ON u.id = l.user_id AND u.tenant_id = l.tenant_id WHERE l.at >= ? GROUP BY owner`, ts - 30 * DAY);
  const sumLogins = (owner: number, from: string) => logins.filter((r) => r.owner === owner && r.d >= from && r.d >= first).reduce((n, r) => n + r.n, 0);

  // orders and new shoppers per day, in real (non-demo) shops only
  const realIds = real.map((s) => s.id);
  const inIds = (col: string) => (realIds.length ? `${col} IN (${realIds.map(() => "?").join(",")})` : "0");
  const iso30 = isoAgo(31);
  const ordersByDay = realIds.length ? await svc.db.all<{ d: string; n: number }>(
    `SELECT strftime('%Y-%m-%d', created_at, '+330 minutes') AS d, COUNT(*) AS n FROM orders WHERE created_at >= ? AND ${inIds("tenant_id")} GROUP BY d`, iso30, ...realIds) : [];
  const customersByDay = realIds.length ? await svc.db.all<{ d: string; n: number }>(
    `SELECT strftime('%Y-%m-%d', created_at, '+330 minutes') AS d, COUNT(*) AS n FROM users WHERE role = 'customer' AND created_at >= ? AND ${inIds("tenant_id")} GROUP BY d`, iso30, ...realIds) : [];
  const recentOrders = realIds.length ? await svc.db.all<{ created_at: string; slug: string; number: string }>(
    `SELECT o.created_at, t.slug, o.number FROM orders o JOIN tenants t ON t.id = o.tenant_id WHERE o.created_at >= ? AND ${inIds("o.tenant_id")} ORDER BY o.created_at DESC LIMIT 8`, iso30, ...realIds) : [];

  const sumDay = (rows: { d: string; n: number }[], d: string) => rows.filter((r) => r.d === d).reduce((n, r) => n + r.n, 0);
  const daily = days.map((d) => ({
    date: d,
    ownerLogins: logins.filter((r) => r.d === d && r.owner === 1).reduce((n, r) => n + r.n, 0),
    shopperLogins: logins.filter((r) => r.d === d && r.owner === 0).reduce((n, r) => n + r.n, 0),
    signups: signups.filter((s) => isoDay(s.created_at) === d).length,
    newShops: real.filter((s) => isoDay(s.created_at) === d).length,
    orders: sumDay(ordersByDay, d),
    customers: sumDay(customersByDay, d),
  }));

  // funnel (last 30 days): started = sign-ups not yet finished + shops that were created; paid = those shops that have paid
  const newReal30 = real.filter((s) => s.created_at >= isoAgo(30));
  const started30 = unfinished.filter((s) => s.created_at >= isoAgo(30)).length + newReal30.length;
  const paid30 = newReal30.filter((s) => (s.paid_count ?? 0) > 0).length;
  const everPaid = real.filter((s) => (s.paid_count ?? 0) > 0);
  const churned = everPaid.filter((s) => ["ending", "ended"].includes(kind(s)));

  const activity: ActivityItem[] = [
    ...real.slice(0, 8).map((s) => ({ at: Math.floor(Date.parse(s.created_at) / 1000), kind: "shop" as const, text: `New shop ${s.name} (${s.slug})` })),
    ...unfinished.slice(0, 40).map((s) => ({ at: Math.floor(Date.parse(s.created_at) / 1000), kind: "signup" as const, text: `${s.email} started sign-up${s.verified ? " (email confirmed, not paid yet)" : ""}` })),
    ...recentOrders.map((o) => ({ at: Math.floor(Date.parse(o.created_at) / 1000), kind: "order" as const, text: `Order ${o.number} in ${o.slug}` })),
    ...real.filter((s) => (s.paid_count ?? 0) > 0 && s.sub_updated).map((s) => ({ at: s.sub_updated!, kind: "payment" as const, text: `${s.slug}: subscription updated (${s.paid_count} payment${s.paid_count === 1 ? "" : "s"})` })),
  ].filter((a) => Number.isFinite(a.at) && a.at > 0).sort((a, b) => b.at - a.at).slice(0, 15);

  return {
    generatedAt: new Date(ts * 1000).toISOString(),
    currency: "INR",
    timezone: "Asia/Kolkata",
    priceMinor: price,
    shops: counts,
    newShops: { d7: real.filter((s) => s.created_at >= isoAgo(7)).length, d30: newReal30.length },
    totals: { orders: real.reduce((n, s) => n + s.orders, 0), customers: real.reduce((n, s) => n + s.customers, 0) },
    revenue: {
      mrrMinor: counts.paying * price,
      payments,
      collectedMinor,
      collectedExact: collected !== null,
      avgPerPaidShopMinor: everPaid.length ? Math.round(collectedMinor / everPaid.length) : null,
    },
    funnel: {
      started30, paid30,
      conversionPct: started30 ? Math.round((paid30 / started30) * 100) : null,
      waitingForEmail: live.filter((s) => !s.verified).length,
      waitingForPayment: live.filter((s) => s.verified).length,
      abandoned: abandoned.filter((s) => s.verified).length,
    },
    churn: { everPaid: everPaid.length, churned: churned.length, ratePct: everPaid.length ? Math.round((churned.length / everPaid.length) * 100) : null },
    signups: {
      d1: signups.filter((s) => isoDay(s.created_at) === today).length,
      d7: signups.filter((s) => isoDay(s.created_at) >= weekStart).length,
      d30: signups.filter((s) => s.created_at >= isoAgo(30)).length,
      waitingForEmail: live.filter((s) => !s.verified).length,
      waitingForPayment: live.filter((s) => s.verified).length,
    },
    logins: {
      owners: { d1: sumLogins(1, today), d7: sumLogins(1, weekStart), d30: sumLogins(1, first), unique30: uniq.find((u) => u.owner === 1)?.n ?? 0 },
      shoppers: { d1: sumLogins(0, today), d7: sumLogins(0, weekStart), d30: sumLogins(0, first), unique30: uniq.find((u) => u.owner === 0)?.n ?? 0 },
    },
    daily,
    activity,
    shopList: shops.map((s) => ({
      slug: s.slug, name: s.name, createdAt: s.created_at, owner: s.owner, state: kind(s), subscriptionStatus: s.status,
      payments: s.paid_count ?? 0, paidUntil: s.current_end, lastLoginAt: s.last_login, orders: s.orders, customers: s.customers,
    })),
  };
}
