/**
 * One-time payments (Razorpay Orders) for the hosted plan.
 *
 * Why: asking for a recurring mandate up front made UPI / QR checkouts fail (UPI AutoPay mandates are created
 * asynchronously and often never complete). A one-time payment succeeds at once, so:
 *
 *   first payment   -> an Order is created for the sign-up, paid on looqstore.com/checkout, verified server-side
 *                      (HMAC of order_id|payment_id) and confirmed with Razorpay, then the shop is provisioned and paid for one month;
 *   renewal         -> optional automatic renewal (a card / UPI AutoPay mandate = Razorpay Subscription, started AFTER the first
 *                      payment and charging only when the paid month ends), otherwise the owner is e-mailed a one-click
 *                      pay-again link that creates a fresh Order ("manual" payer);
 *   grace           -> GRACE_DAYS after the paid month ends the shop keeps working, then it pauses.
 *
 * Applying a payment is idempotent: billing_payments.payment_id is the lock, so the browser's verify call, the webhook and
 * retries can all arrive in any order and a payment still extends the shop only once.
 */
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { tenantById } from "../tenancy/tenants.js";
import { HttpError, conflict, notFound, unavailable } from "../http/errors.js";
import { hmacHex, safeEqual } from "../crypto/index.js";
import { sendMail } from "../mail/index.js";
import { paymentDueMail, paymentReceivedMail, renewalReminderMail } from "../mail/templates.js";
import { DAY, GRACE_DAYS, billingEnabled, ensurePlan, exempt, getRow, priceMinor, rzp, syncSubscription, type Row } from "./index.js";

const enc = encodeURIComponent;
const now = () => Math.floor(Date.now() / 1000);
const RENEW_TOKEN_TTL = 90 * DAY;
const REMIND_DAYS = 3;                  // "your shop renews in N days" starts this long before the paid month ends
const SWEEP_EVERY_SEC = 30 * 60;

export interface RzpOrder { id: string; status: string; amount: number; amount_paid?: number; currency: string; notes?: Record<string, string> | unknown[] }
interface RzpPayment { id: string; status: string; amount: number; currency: string; order_id?: string }
interface RzpSubscription { id: string; status: string; current_end?: number | null; start_at?: number | null; plan_id?: string; paid_count?: number; notes?: Record<string, string> | unknown[] }

const notesOf = (o: { notes?: unknown }): Record<string, string> => (o.notes && !Array.isArray(o.notes) && typeof o.notes === "object" ? (o.notes as Record<string, string>) : {});

/* ------------------------------ Razorpay Orders ------------------------------ */
export async function createOrder(svc: Services, receipt: string, notes: Record<string, string>): Promise<RzpOrder> {
  return rzp<RzpOrder>(svc, "POST", "/orders", { amount: priceMinor(svc), currency: "INR", receipt: receipt.slice(0, 40), notes });
}

/**
 * Razorpay's own answer: is this Order settled? Returns the order and the payment that paid it, or null when it isn't paid.
 * A payment that is only "authorized" (an account set to manual capture) is captured here, otherwise it would be voided after a few days.
 */
export async function paidOrder(svc: Services, orderId: string): Promise<{ order: RzpOrder; paymentId: string; amount: number; currency: string } | null> {
  let order = await rzp<RzpOrder>(svc, "GET", `/orders/${enc(orderId)}`);
  if (order.id !== orderId) throw new HttpError(409, "billing_mismatch", "Order mismatch");
  let pays = await rzp<{ items?: RzpPayment[] }>(svc, "GET", `/orders/${enc(orderId)}/payments`);
  if (order.status !== "paid") {
    const auth = pays.items?.find((p) => p.status === "authorized");
    if (!auth) return null;
    await rzp(svc, "POST", `/payments/${enc(auth.id)}/capture`, { amount: auth.amount, currency: auth.currency }).catch(() => null);
    order = await rzp<RzpOrder>(svc, "GET", `/orders/${enc(orderId)}`);
    if (order.status !== "paid") return null;
    pays = await rzp<{ items?: RzpPayment[] }>(svc, "GET", `/orders/${enc(orderId)}/payments`);
  }
  const pay = pays.items?.find((p) => p.status === "captured");
  if (!pay) return null;
  return { order, paymentId: pay.id, amount: order.amount_paid || order.amount, currency: order.currency || "INR" };
}

/** Checkout handler proof for an Order: HMAC_SHA256(order_id + "|" + payment_id, key secret). */
export async function orderSignatureOk(svc: Services, orderId: string, paymentId: string, signature: string): Promise<boolean> {
  const expected = await hmacHex(svc.env.BILLING_RAZORPAY_KEY_SECRET!, `${orderId}|${paymentId}`);
  return safeEqual(expected, signature.trim().toLowerCase());
}

/* ------------------------------ applying a payment ------------------------------ */
const NEW_END_SQL = "CAST(strftime('%s', ?, 'unixepoch', '+1 month') AS INTEGER)";

/**
 * A settled one-time payment extends the shop by one calendar month from the later of "now" and the current paid end.
 * Idempotent per payment id. Returns the new paid-until, and whether THIS call applied it.
 */
export async function applyRenewalPayment(svc: Services, tenantId: string, p: { paymentId: string; orderId: string; amount: number; currency: string }): Promise<{ paidUntil: number; applied: boolean }> {
  const ts = now();
  const won = (await svc.db.run("INSERT OR IGNORE INTO billing_payments (payment_id, tenant_id, order_id, amount, currency, period_end, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
    p.paymentId, tenantId, p.orderId, p.amount, p.currency, ts)).changes === 1;
  if (!won) {
    const done = await svc.db.first<{ period_end: number }>("SELECT period_end FROM billing_payments WHERE payment_id = ?", p.paymentId);
    return { paidUntil: done?.period_end || (await getRow(svc, tenantId))?.paid_until || 0, applied: false };
  }
  try {
    await svc.db.run("INSERT OR IGNORE INTO billing_subscriptions (tenant_id, status, paid_count, synced_at, created_at, updated_at, renewal_mode) VALUES (?, 'created', 0, 0, ?, ?, 'manual')", tenantId, ts, ts);
    // one statement: the new end is computed from the stored one, so two payments racing can't both extend from the same base
    await svc.db.run(
      `UPDATE billing_subscriptions SET
         paid_until = CAST(strftime('%s', MAX(COALESCE(paid_until, 0), COALESCE(current_end, 0), ?), 'unixepoch', '+1 month') AS INTEGER),
         current_end = CASE WHEN rzp_subscription_id IS NULL THEN CAST(strftime('%s', MAX(COALESCE(paid_until, 0), COALESCE(current_end, 0), ?), 'unixepoch', '+1 month') AS INTEGER) ELSE current_end END,
         status = CASE WHEN rzp_subscription_id IS NULL THEN 'active' ELSE status END,
         paid_count = paid_count + 1, rzp_order_id = ?, updated_at = ?
       WHERE tenant_id = ?`, ts, ts, p.orderId, ts, tenantId);
    const row = await getRow(svc, tenantId);
    const end = row?.paid_until ?? 0;
    await svc.db.run("UPDATE billing_payments SET period_end = ? WHERE payment_id = ?", end, p.paymentId);
    return { paidUntil: end, applied: true };
  } catch (e) {
    await svc.db.run("DELETE FROM billing_payments WHERE payment_id = ?", p.paymentId).catch(() => {}); // give the lock back so a retry can apply it
    throw e;
  }
}

/** First payment of a new shop: the billing row is created together with the shop, paid for one month. Idempotent. */
export async function recordFirstPayment(svc: Services, tenantId: string, p: { paymentId: string; orderId: string; amount: number }): Promise<void> {
  const ts = now();
  await svc.db.run(
    `INSERT OR IGNORE INTO billing_subscriptions (tenant_id, rzp_subscription_id, plan_id, status, current_end, paid_count, synced_at, created_at, updated_at, renewal_mode, paid_until, rzp_order_id)
     VALUES (?, NULL, NULL, 'active', ${NEW_END_SQL}, 1, ?, ?, ?, 'manual', ${NEW_END_SQL}, ?)`,
    tenantId, ts, ts, ts, ts, ts, p.orderId);
  const row = await getRow(svc, tenantId);
  await svc.db.run("INSERT OR IGNORE INTO billing_payments (payment_id, tenant_id, order_id, amount, currency, period_end, created_at) VALUES (?, ?, ?, ?, 'INR', ?, ?)",
    p.paymentId, tenantId, p.orderId, p.amount, row?.paid_until ?? 0, ts);
  await sendPaymentMail(svc, tenantId, p.paymentId, true);
}

/* ------------------------------ links ------------------------------ */
const secretOf = (svc: Services) => svc.env.SESSION_SECRET || svc.env.BILLING_RAZORPAY_KEY_SECRET || "";

/** A signed, expiring token that identifies ONE shop for the pay-again / set-up-auto-renew page. It can only start a payment, nothing else. */
export async function renewToken(svc: Services, tenantId: string): Promise<string> {
  const body = `${tenantId}.${now() + RENEW_TOKEN_TTL}`;
  return `${body}.${(await hmacHex(secretOf(svc), `renew|${body}`)).slice(0, 32)}`;
}
export async function readRenewToken(svc: Services, token: string): Promise<string> {
  const bad = () => notFound("renew_link_invalid", "This link isn't valid or has expired. Sign in to your admin to pay.");
  const m = /^([A-Za-z0-9_-]{4,60})\.(\d{9,12})\.([0-9a-f]{32})$/.exec(token ?? "");
  if (!m || !secretOf(svc)) throw bad();
  if (Number(m[2]) < now()) throw bad();
  if (!safeEqual((await hmacHex(secretOf(svc), `renew|${m[1]}.${m[2]}`)).slice(0, 32), m[3])) throw bad();
  return m[1];
}
export function apiBase(svc: Services): string {
  return (svc.env.PUBLIC_API_URL || (svc.env.BASE_DOMAIN ? `https://api.${svc.env.BASE_DOMAIN}` : "")).replace(/\/+$/, "");
}
export async function renewUrl(svc: Services, tenantId: string, mode: "pay" | "auto"): Promise<string> {
  return `${apiBase(svc)}/api/platform/renew?t=${await renewToken(svc, tenantId)}&mode=${mode}`;
}

const shopUrls = (svc: Services, slug: string) => ({
  shop: (svc.env.STOREFRONT_URL ?? "").replace(/\{slug\}/g, slug) || (svc.env.BASE_DOMAIN ? `https://${slug}.${svc.env.BASE_DOMAIN}` : ""),
  admin: (svc.env.ADMIN_URL ?? "").replace(/\{slug\}/g, slug) || (svc.env.BASE_DOMAIN ? `https://${slug}-admin.${svc.env.BASE_DOMAIN}` : ""),
});
const amountText = (svc: Services) => { const m = priceMinor(svc); return `\u20B9${(m / 100).toFixed(m % 100 ? 2 : 0)}`; };
const dateText = (sec: number) => new Date(sec * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });

async function ownerOf(svc: Services, tenantId: string) {
  const t = await svc.db.first<{ slug: string; name: string }>("SELECT slug, name FROM tenants WHERE id = ?", tenantId);
  const owner = await svc.db.first<{ email: string; name: string }>("SELECT email, name FROM users WHERE tenant_id = ? AND role = 'admin' ORDER BY rowid LIMIT 1", tenantId);
  if (!t || !owner) throw new Error("shop or owner not ready");
  return { t, owner };
}

/** Runs `send` once per `key` (INSERT OR IGNORE is the lock); a failed send gives the lock back so the next attempt retries. */
async function once(svc: Services, key: string, send: () => Promise<void>): Promise<boolean> {
  if ((await svc.db.run("INSERT OR IGNORE INTO billing_meta (key, value) VALUES (?, ?)", key, String(now()))).changes !== 1) return false;
  try { await send(); return true; }
  catch (e) { await svc.db.run("DELETE FROM billing_meta WHERE key = ?", key).catch(() => {}); console.error(`[billing] mail ${key.split(":")[1]} failed:`, e instanceof Error ? e.message : "error"); return false; }
}

/** "Payment received" e-mail with the set-up-auto-renew nudge, exactly once per payment. */
export async function sendPaymentMail(svc: Services, tenantId: string, paymentId: string, first: boolean): Promise<void> {
  await once(svc, `mail:paid:${paymentId}`, async () => {
    const { t, owner } = await ownerOf(svc, tenantId);
    const row = await getRow(svc, tenantId);
    const u = shopUrls(svc, t.slug);
    await sendMail(svc, { ...paymentReceivedMail({ to: owner.email, name: owner.name, storeName: t.name, shopUrl: u.shop, adminUrl: u.admin, amount: amountText(svc), paidUntil: dateText(row?.paid_until ?? now()), autoRenewUrl: await renewUrl(svc, tenantId, "auto"), first }), fromName: "looq store" });
  });
}

/* ------------------------------ pay-again page (one-time Order) and auto-renew set-up ------------------------------ */
export interface RenewStart { mode: "pay" | "auto"; keyId: string; shop: string; email: string; name: string; priceMinor: number; orderId?: string; subscriptionId?: string; paid?: { paidUntil: number } }

async function tenantFor(svc: Services, token: string): Promise<{ t: Tenant; row: Row | null }> {
  if (!billingEnabled(svc)) throw unavailable("billing_not_configured", "Billing is not configured on this server");
  const t = await tenantById(svc, await readRenewToken(svc, token));
  if (!t) throw notFound("renew_link_invalid", "This link isn't valid or has expired. Sign in to your admin to pay.");
  if (exempt(svc, t)) throw conflict("billing_exempt", "This shop doesn't need a plan");
  return { t, row: await getRow(svc, t.id) };
}
async function ownerEmail(svc: Services, tenantId: string) {
  return (await svc.db.first<{ email: string; name: string }>("SELECT email, name FROM users WHERE tenant_id = ? AND role = 'admin' ORDER BY rowid LIMIT 1", tenantId)) ?? { email: "", name: "" };
}

const LIVE_MANDATE = ["authenticated", "active", "pending"];

/** Page info: what this shop owes and until when it is paid. */
export async function renewInfo(svc: Services, token: string) {
  const { t, row } = await tenantFor(svc, token);
  const end = Math.max(row?.paid_until ?? 0, row?.current_end ?? 0);
  return {
    shop: t.name, address: shopUrls(svc, t.slug).shop.replace(/^https?:\/\//, ""), priceMinor: priceMinor(svc),
    paidUntil: end || null, autoRenew: !!row?.rzp_subscription_id && LIVE_MANDATE.includes(row.status), adminUrl: shopUrls(svc, t.slug).admin,
  };
}

export async function startRenewal(svc: Services, token: string, mode: "pay" | "auto"): Promise<RenewStart> {
  const { t, row } = await tenantFor(svc, token);
  const keyId = svc.env.BILLING_RAZORPAY_KEY_ID!;
  const o = await ownerEmail(svc, t.id);
  const common = { keyId, shop: t.name, email: o.email, name: o.name, priceMinor: priceMinor(svc) };
  const live = !!row?.rzp_subscription_id && LIVE_MANDATE.includes(row.status);

  if (mode === "pay") {
    if (live && row!.renewal_mode === "auto") throw conflict("auto_renew_on", "Automatic renewal is already on for this shop. Nothing to pay.");
    // an earlier order that was paid while we weren't listening (browser closed, webhook missed): settle it instead of charging again
    if (row?.rzp_order_id) {
      const prev = await paidOrder(svc, row.rzp_order_id).catch(() => null);
      if (prev && notesOf(prev.order).tenant_id === t.id) {
        const r = await applyRenewalPayment(svc, t.id, { paymentId: prev.paymentId, orderId: prev.order.id, amount: prev.amount, currency: prev.currency });
        if (r.applied) { await sendPaymentMail(svc, t.id, prev.paymentId, false); return { mode, ...common, paid: { paidUntil: r.paidUntil } }; }
      }
    }
    const order = await createOrder(svc, `renew_${t.id}`, { kind: "renewal", tenant_id: t.id, shop: t.slug });
    await svc.db.run("INSERT OR IGNORE INTO billing_subscriptions (tenant_id, status, paid_count, synced_at, created_at, updated_at, renewal_mode) VALUES (?, 'created', 0, 0, ?, ?, 'manual')", t.id, now(), now());
    await svc.db.run("UPDATE billing_subscriptions SET rzp_order_id = ? WHERE tenant_id = ?", order.id, t.id);
    return { mode, ...common, orderId: order.id };
  }

  // auto: a mandate that charges only when the already-paid month ends
  if (live) throw conflict("auto_renew_on", "Automatic renewal is already on for this shop.");
  const metaKey = `autorenew:${t.id}`;
  const pending = await svc.db.first<{ value: string }>("SELECT value FROM billing_meta WHERE key = ?", metaKey);
  const paidEnd = Math.max(row?.paid_until ?? 0, row?.current_end ?? 0);
  if (pending) {
    const old = await rzp<RzpSubscription>(svc, "GET", `/subscriptions/${enc(pending.value)}`).catch(() => null);
    if (old && LIVE_MANDATE.includes(old.status)) { await attachMandate(svc, t.id, old); throw conflict("auto_renew_on", "Automatic renewal is already on for this shop."); }
    if (old?.status === "created") return { mode, ...common, subscriptionId: old.id };
  }
  const startAt = paidEnd > now() + 900 ? paidEnd : undefined; // already paid until then: the first mandate charge happens when the month ends
  const sub = await rzp<RzpSubscription>(svc, "POST", "/subscriptions", {
    plan_id: await ensurePlan(svc), total_count: 120, quantity: 1, customer_notify: 1,
    ...(startAt ? { start_at: startAt } : {}),
    notes: { kind: "autorenew", tenant_id: t.id, shop: t.slug },
  });
  await svc.db.run("INSERT INTO billing_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", metaKey, sub.id);
  return { mode, ...common, subscriptionId: sub.id };
}

export async function verifyRenewal(svc: Services, token: string, b: { razorpay_payment_id: string; razorpay_order_id?: string; razorpay_subscription_id?: string; razorpay_signature: string }): Promise<{ state: "paid" | "autorenew" | "processing"; paidUntil: number | null }> {
  const { t } = await tenantFor(svc, token);
  if (b.razorpay_order_id) {
    if (!(await orderSignatureOk(svc, b.razorpay_order_id, b.razorpay_payment_id, b.razorpay_signature))) throw new HttpError(400, "invalid_signature", "We couldn't confirm this payment. Nothing was changed.");
    const paid = await paidOrderSoon(svc, b.razorpay_order_id);
    if (!paid) return { state: "processing", paidUntil: null }; // the webhook finishes it
    if (notesOf(paid.order).tenant_id !== t.id) throw new HttpError(409, "billing_mismatch", "This payment belongs to another shop");
    const r = await applyRenewalPayment(svc, t.id, { paymentId: paid.paymentId, orderId: paid.order.id, amount: paid.amount, currency: paid.currency });
    if (r.applied) await sendPaymentMail(svc, t.id, paid.paymentId, false);
    return { state: "paid", paidUntil: r.paidUntil };
  }
  if (!b.razorpay_subscription_id) throw new HttpError(400, "invalid_request", "razorpay_order_id or razorpay_subscription_id is required");
  const expected = await hmacHex(svc.env.BILLING_RAZORPAY_KEY_SECRET!, `${b.razorpay_payment_id}|${b.razorpay_subscription_id}`);
  if (!safeEqual(expected, b.razorpay_signature.trim().toLowerCase())) throw new HttpError(400, "invalid_signature", "We couldn't confirm this. Nothing was changed.");
  const sub = await rzp<RzpSubscription>(svc, "GET", `/subscriptions/${enc(b.razorpay_subscription_id)}`);
  if (notesOf(sub).tenant_id !== t.id) throw new HttpError(409, "billing_mismatch", "This subscription belongs to another shop");
  if (!LIVE_MANDATE.includes(sub.status)) return { state: "processing", paidUntil: null };
  await attachMandate(svc, t.id, sub);
  const row = await getRow(svc, t.id);
  return { state: "autorenew", paidUntil: row?.paid_until ?? row?.current_end ?? null };
}

/** Razorpay marks the order paid a moment after the browser handler fires: look a couple of times before giving up to the webhook. */
async function paidOrderSoon(svc: Services, orderId: string) {
  for (let i = 0; i < 3; i++) {
    const p = await paidOrder(svc, orderId).catch(() => null);
    if (p) return p;
    if (i < 2) await new Promise((r) => setTimeout(r, 900));
  }
  return null;
}

/** An authorised mandate becomes THE subscription of the shop (the row keeps its paid-until), and Razorpay's state is synced in. */
export async function attachMandate(svc: Services, tenantId: string, sub: RzpSubscription): Promise<void> {
  const ts = now();
  await svc.db.run("INSERT OR IGNORE INTO billing_subscriptions (tenant_id, status, paid_count, synced_at, created_at, updated_at, renewal_mode) VALUES (?, 'created', 0, 0, ?, ?, 'manual')", tenantId, ts, ts);
  const changed = (await svc.db.run(
    `UPDATE billing_subscriptions SET rzp_subscription_id = ?, plan_id = ?, renewal_mode = 'auto', synced_at = 0, updated_at = ?
     WHERE tenant_id = ? AND (rzp_subscription_id IS NULL OR rzp_subscription_id = ? OR status IN ('cancelled', 'halted', 'completed', 'expired'))`,
    sub.id, sub.plan_id ?? null, ts, tenantId, sub.id)).changes;
  if (changed !== 1) throw conflict("auto_renew_on", "This shop already has another automatic renewal.");
  await syncSubscription(svc, tenantId, sub.id);
  await svc.db.run("DELETE FROM billing_meta WHERE key = ?", `autorenew:${tenantId}`).catch(() => {});
}

/* ------------------------------ webhook handlers ------------------------------ */
/** order.paid / payment.captured for a one-time Order: a sign-up's first payment, or a manual renewal. */
export async function handleOrderEvent(svc: Services, orderId: string): Promise<Record<string, unknown>> {
  const order = await rzp<RzpOrder>(svc, "GET", `/orders/${enc(orderId)}`);
  const notes = notesOf(order);
  if (notes.kind === "renewal" && notes.tenant_id) {
    const paid = await paidOrder(svc, orderId);
    if (!paid) return { ok: true, ignored: "not_paid" };
    if (!(await tenantById(svc, notes.tenant_id))) return { ok: true, ignored: "unknown_shop" };
    const r = await applyRenewalPayment(svc, notes.tenant_id, { paymentId: paid.paymentId, orderId, amount: paid.amount, currency: paid.currency });
    if (r.applied) await sendPaymentMail(svc, notes.tenant_id, paid.paymentId, false).catch(() => {});
    return { ok: true, renewal: r.applied ? "applied" : "duplicate" };
  }
  if (notes.kind === "signup") {
    const { handleSignupOrder } = await import("./signupCheckout.js");
    const r = await handleSignupOrder(svc, orderId, notes.signup ?? "");
    if (r === "busy") throw new HttpError(503, "busy", "Sign-up is being created, retry later"); // non-2xx so Razorpay retries
    return r === "not_signup" ? { ok: true, ignored: "unknown_order" } : { ok: true, signup: r };
  }
  return { ok: true, ignored: "unknown_order" };
}

/** subscription.* for a mandate we don't have on a shop yet: if it was set up for auto-renew, attach it. */
export async function handleAutoRenewSubscription(svc: Services, subId: string): Promise<string | null> {
  const sub = await rzp<RzpSubscription>(svc, "GET", `/subscriptions/${enc(subId)}`);
  const n = notesOf(sub);
  if (n.kind !== "autorenew" || !n.tenant_id || !LIVE_MANDATE.includes(sub.status)) return null;
  if (!(await tenantById(svc, n.tenant_id))) return null;
  await attachMandate(svc, n.tenant_id, sub);
  return "attached";
}

/* ------------------------------ reminders (manual payers) ------------------------------ */
type Stage = "remind" | "due" | "paused";

/**
 * Sends the e-mails a manual payer needs: "renews in N days" (REMIND_DAYS before the paid month ends), "payment due" when it ends
 * (the shop keeps working for GRACE_DAYS), and "shop paused" once the grace is over. Each goes out once per paid period.
 * Safe to run any number of times, from any number of isolates.
 */
export async function runBillingSweep(svc: Services): Promise<{ sent: number }> {
  if (!billingEnabled(svc)) return { sent: 0 };
  const ts = now();
  const rows = await svc.db.all<{ tenant_id: string; period_end: number }>(
    `SELECT tenant_id, period_end FROM (
       SELECT tenant_id, MAX(COALESCE(paid_until, 0), COALESCE(current_end, 0)) AS period_end FROM billing_subscriptions WHERE renewal_mode = 'manual'
     ) WHERE period_end > ? AND period_end < ? ORDER BY period_end LIMIT 100`,
    ts - (GRACE_DAYS + 5) * DAY, ts + (REMIND_DAYS + 1) * DAY);
  let sent = 0;
  for (const r of rows) {
    if (ts < r.period_end - REMIND_DAYS * DAY) continue; // not yet time to remind
    const stage: Stage = ts < r.period_end ? "remind" : ts < r.period_end + GRACE_DAYS * DAY ? "due" : "paused";
    try {
      const tenant = await tenantById(svc, r.tenant_id);
      if (!tenant || exempt(svc, tenant)) continue;
      // a mandate that went live meanwhile renews by itself
      const fresh = await getRow(svc, r.tenant_id);
      if (!fresh || fresh.renewal_mode !== "manual") continue;
      const ok = await once(svc, `mail:${stage}:${r.tenant_id}:${r.period_end}`, async () => {
        const { t, owner } = await ownerOf(svc, r.tenant_id);
        const u = shopUrls(svc, t.slug);
        const payUrl = await renewUrl(svc, r.tenant_id, "pay"), autoUrl = await renewUrl(svc, r.tenant_id, "auto");
        const days = Math.max(1, Math.ceil((r.period_end - ts) / DAY));
        const msg = stage === "remind"
          ? renewalReminderMail({ to: owner.email, name: owner.name, storeName: t.name, days, endsOn: dateText(r.period_end), amount: amountText(svc), payUrl, autoRenewUrl: autoUrl })
          : paymentDueMail({ to: owner.email, name: owner.name, storeName: t.name, paused: stage === "paused", endedOn: dateText(r.period_end), pausesOn: dateText(r.period_end + GRACE_DAYS * DAY), amount: amountText(svc), payUrl, autoRenewUrl: autoUrl, adminUrl: u.admin });
        await sendMail(svc, { ...msg, fromName: "looq store" });
      });
      if (ok) sent++;
    } catch (e) { console.error("[billing] sweep:", e instanceof Error ? e.message : "error"); }
  }
  return { sent };
}

/**
 * Runs the sweep at most once per `everySec`, whoever asks: a request handler (traffic-driven safety net, in the background) or the
 * cron trigger (awaited). The claim is a compare-and-swap on one billing_meta row, so two isolates, or a request and the cron at the
 * same moment, never both sweep. Even if they did, `once()` above makes every e-mail go out once per paid period.
 */
export async function maybeSweep(svc: Services, opts: { everySec?: number; wait?: boolean } = {}): Promise<{ sent: number } | null> {
  if (!billingEnabled(svc)) return null;
  try {
    const ts = now();
    await svc.db.run("INSERT OR IGNORE INTO billing_meta (key, value) VALUES ('sweep:last', '0')");
    const won = (await svc.db.run("UPDATE billing_meta SET value = ? WHERE key = 'sweep:last' AND CAST(value AS INTEGER) < ?", String(ts), ts - (opts.everySec ?? SWEEP_EVERY_SEC))).changes === 1;
    if (!won) return null;
    const run = runBillingSweep(svc);
    if (opts.wait) return await run.catch((e) => { console.error("[billing] sweep:", e instanceof Error ? e.message : "error"); return null; });
    svc.waitUntil(run.catch((e) => console.error("[billing] sweep:", e instanceof Error ? e.message : "error")));
    return null;
  } catch { return null; /* never let housekeeping break a request */ }
}

/**
 * The links the owner's own admin offers, built from the shop's billing row (null = not offered):
 *   payUrl       one-time pay-again (a Razorpay Order: card, UPI and QR all work), the reliable way to renew or reopen a lapsed shop;
 *   autoRenewUrl OPTIONAL set-up of automatic renewal (a mandate), only while no live mandate exists. Never required to pay.
 * A shop on a live automatic renewal is charged by Razorpay itself, so it gets neither.
 */
export async function renewLinks(svc: Services, t: Tenant): Promise<{ payUrl: string | null; autoRenewUrl: string | null }> {
  if (!billingEnabled(svc) || exempt(svc, t)) return { payUrl: null, autoRenewUrl: null };
  const row = await getRow(svc, t.id);
  const live = !!row?.rzp_subscription_id && LIVE_MANDATE.includes(row.status);
  return {
    payUrl: live && row!.renewal_mode === "auto" ? null : await renewUrl(svc, t.id, "pay"),
    autoRenewUrl: live ? null : await renewUrl(svc, t.id, "auto"),
  };
}
