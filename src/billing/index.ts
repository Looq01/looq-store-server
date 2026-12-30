/**
 * Hosted-plan billing: the shop owner pays looq store. The FIRST payment (and every payment of a "manual" payer) is a one-time
 * Razorpay Order, see ./orders.ts: card / UPI / QR succeed instantly. Automatic renewal is optional and uses a Razorpay
 * Subscription (card mandate or UPI AutoPay), which is what the rest of this file manages.
 *
 *   start trial  -> POST /v1/subscriptions with start_at = now + trial: the owner authorizes the card once, nothing is charged
 *                   until the trial ends; then Razorpay charges the plan price every month.
 *   checkout     -> Razorpay Standard Checkout with subscription_id; the handler's signature is
 *                   HMAC_SHA256(payment_id + "|" + subscription_id, key secret).
 *   webhooks     -> /webhooks/billing/razorpay, signed with BILLING_RAZORPAY_WEBHOOK_SECRET.
 *
 * Safety rules (payments must survive retries, races and crashes):
 *   - one subscription per shop: the billing_subscriptions PRIMARY KEY is the lock; claiming it is a single INSERT or a
 *     compare-and-swap UPDATE, so two clicks / tabs / isolates can never create two subscriptions;
 *   - a created-but-unpaid subscription is handed back on retry (idempotent);
 *   - webhook events are de-duplicated by event id, and never applied from their payload: we re-fetch the subscription
 *     from Razorpay and store that snapshot only if it is newer than the stored one (out-of-order events can't roll back);
 *   - if the browser or the server drops mid-payment, the next billing page load re-syncs from Razorpay, and the webhook
 *     does the same on its own.
 *
 * Billing uses its OWN keys (BILLING_RAZORPAY_*), never RAZORPAY_KEY_*: those are offered at shop checkouts, so the
 * platform's account must never be reachable from a shopper's payment.
 */
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { HttpError, conflict, unavailable } from "../http/errors.js";
import { hmacHex, safeEqual } from "../crypto/index.js";
import { isTrue } from "../env.js";
import { sendMail } from "../mail/index.js";
import { planPaidMail } from "../mail/templates.js";

const API = "https://api.razorpay.com/v1";
export const DAY = 86400;
export const GRACE_DAYS = 3;          // access continues this long after a period ends while Razorpay retries the charge
const CLAIM_STALE_SEC = 90;    // a "creating" claim older than this belongs to a request that died
const RESYNC_AFTER_SEC = 600;  // the billing page re-checks Razorpay at most this often per shop
const FINAL = new Set(["halted", "cancelled", "completed", "expired"]);

export type BillingState = "free" | "needs_card" | "trial" | "active" | "past_due" | "ending" | "inactive";
export interface BillingView {
  enabled: boolean;
  state: BillingState;
  canSell: boolean;
  priceMinor: number; currency: string; trialDays: number;
  trialEndsAt: number | null; currentEnd: number | null; accessUntil: number | null;
  subscriptionStatus: string | null;
  trialAvailable: boolean;
  /** auto = a mandate renews the shop each month; manual = the owner pays one month at a time. paidUntil: end of the one-time-paid period. */
  renewalMode: "auto" | "manual"; paidUntil: number | null;
}
export interface Row {
  tenant_id: string; rzp_subscription_id: string | null; plan_id: string | null; status: string;
  trial_ends_at: number | null; current_end: number | null; paid_count: number; synced_at: number; created_at: number; updated_at: number;
  renewal_mode: string; paid_until: number | null; rzp_order_id: string | null;
}

const now = () => Math.floor(Date.now() / 1000);
export const billingEnabled = (svc: Services) => isTrue(svc.env.BILLING_ENABLED) && !!(svc.env.BILLING_RAZORPAY_KEY_ID && svc.env.BILLING_RAZORPAY_KEY_SECRET);
export const exempt = (svc: Services, t: Tenant) => (svc.env.BILLING_EXEMPT ?? "demo").split(",").map((s) => s.trim()).filter(Boolean).includes(t.slug);
export const priceMinor = (svc: Services) => { const n = Number(svc.env.BILLING_PRICE_PAISE ?? 19900); return Number.isInteger(n) && n >= 100 ? n : 19900; };
/** Free-trial days before the first charge. Default 0: the hosted plan is paid upfront (try it on the demo shop first). */
export const trialDays = (svc: Services) => { const n = Number(svc.env.BILLING_TRIAL_DAYS ?? 0); return Number.isInteger(n) && n >= 0 && n <= 60 ? n : 0; };

/* ------------------------------ Razorpay calls (billing keys) ------------------------------ */
export async function rzp<T>(svc: Services, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const id = svc.env.BILLING_RAZORPAY_KEY_ID, secret = svc.env.BILLING_RAZORPAY_KEY_SECRET;
  if (!id || !secret) throw unavailable("billing_not_configured", "Billing is not configured on this server");
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      headers: { authorization: `Basic ${btoa(`${id}:${secret}`)}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(12000),
    });
  } catch { throw new HttpError(502, "gateway_unreachable", "Couldn't reach Razorpay. Please try again in a minute."); }
  const j = (await res.json().catch(() => null)) as any;
  if (res.status === 401) { console.error("[billing] razorpay rejected the billing keys"); throw new HttpError(502, "gateway_auth_failed", "Payments are not available right now. Please try again later."); }
  if (!res.ok) {
    console.error(`[billing] razorpay ${method} ${path.split("?")[0]} -> ${res.status}: ${String(j?.error?.description ?? "").slice(0, 160)}`);
    throw new HttpError(502, "gateway_error", "Razorpay couldn't process this right now. Please try again in a minute.");
  }
  return j as T;
}

/** The monthly plan for this key + price, created once and remembered. A lost race only leaves an unused plan behind. */
export async function ensurePlan(svc: Services): Promise<string> {
  const key = `plan:${svc.env.BILLING_RAZORPAY_KEY_ID}:${priceMinor(svc)}:INR:monthly`;
  const hit = await svc.db.first<{ value: string }>("SELECT value FROM billing_meta WHERE key = ?", key);
  if (hit) return hit.value;
  const plan = await rzp<{ id: string }>(svc, "POST", "/plans", {
    period: "monthly", interval: 1,
    item: { name: "looq store Hosted", amount: priceMinor(svc), currency: "INR", description: "Hosted shop on looqstore.com, billed monthly" },
  });
  await svc.db.run("INSERT OR IGNORE INTO billing_meta (key, value) VALUES (?, ?)", key, plan.id);
  return (await svc.db.first<{ value: string }>("SELECT value FROM billing_meta WHERE key = ?", key))!.value;
}

/* ------------------------------ state ------------------------------ */
export const getRow = (svc: Services, tenantId: string) => svc.db.first<Row>("SELECT * FROM billing_subscriptions WHERE tenant_id = ?", tenantId);

export function viewOf(svc: Services, t: Tenant, row: Row | null): BillingView {
  const base = { priceMinor: priceMinor(svc), currency: "INR", trialDays: trialDays(svc) };
  if (!billingEnabled(svc) || exempt(svc, t))
    return { enabled: false, state: "free", canSell: true, ...base, trialEndsAt: null, currentEnd: null, accessUntil: null, subscriptionStatus: null, trialAvailable: false, renewalMode: "auto", paidUntil: null };
  const ts = now(), s = row?.status ?? null;
  const trialEnd = row?.trial_ends_at ?? null, curEnd = row?.current_end ?? null;
  const paidUntilOneTime = row?.paid_until ?? 0;
  const renewalMode: "auto" | "manual" = row?.renewal_mode === "manual" ? "manual" : "auto";
  const out = (state: BillingState, accessUntil: number | null): BillingView =>
    ({ enabled: true, state, canSell: accessUntil !== null && ts < accessUntil, ...base, trialEndsAt: trialEnd, currentEnd: curEnd, accessUntil, subscriptionStatus: s, trialAvailable: !trialEnd && trialDays(svc) > 0, renewalMode, paidUntil: paidUntilOneTime || null });
  // a one-time payer (no mandate): open until the paid month ends, then the grace days, then paused
  if (paidUntilOneTime && !row?.rzp_subscription_id) {
    const until = paidUntilOneTime + GRACE_DAYS * DAY;
    return out(ts < paidUntilOneTime ? "active" : ts < until ? "past_due" : "inactive", until);
  }
  // a trial date only counts once a card was actually authorised; a never-paid subscription grants nothing
  const everAuthorised = (row?.paid_count ?? 0) > 0 || s === "authenticated" || s === "active" || s === "pending" || s === "halted";
  const paidUntil = Math.max(everAuthorised ? trialEnd ?? 0 : 0, curEnd ?? 0, paidUntilOneTime) || null;
  let state: BillingState = "needs_card", accessUntil: number | null = null;
  if (s === "authenticated") { state = trialEnd && ts < trialEnd ? "trial" : "past_due"; accessUntil = trialEnd ? trialEnd + GRACE_DAYS * DAY : (row?.created_at ?? ts) + DAY; }
  else if (s === "active") { state = "active"; accessUntil = (paidUntil ?? ts) + GRACE_DAYS * DAY; }
  else if (s === "pending" || s === "halted") { state = "past_due"; accessUntil = (paidUntil ?? ts) + GRACE_DAYS * DAY; }
  else if (s && FINAL.has(s)) { accessUntil = paidUntil; state = paidUntil && ts < paidUntil ? "ending" : "inactive"; }
  // months paid with one-time Orders before a mandate was set up stay honoured while it starts
  if (paidUntilOneTime) {
    accessUntil = Math.max(accessUntil ?? 0, paidUntilOneTime + GRACE_DAYS * DAY);
    if (ts < paidUntilOneTime && state !== "active" && state !== "trial") state = "active";
    else if (state === "needs_card" || state === "inactive") state = ts < accessUntil ? "past_due" : "inactive";
  }
  return out(state, accessUntil);
}

/** Throws 402 when this shop has no paid/trial access. Used by every way of placing an order. */
export async function assertShopOpen(svc: Services, t: Tenant): Promise<void> {
  if (!billingEnabled(svc) || exempt(svc, t)) return;
  if (!viewOf(svc, t, await getRow(svc, t.id)).canSell) throw new HttpError(402, "shop_paused", "This shop isn't taking orders right now. Please try again later.");
}

/** A hosted shop still on the sample catalogue can't take orders: nobody should pay for a product that doesn't exist. */
export function sampleCatalogue(svc: Services, t: Tenant): boolean {
  return billingEnabled(svc) && !exempt(svc, t) && t.config.source.kind === "demo" && t.slug !== (svc.env.DEFAULT_TENANT ?? "demo");
}

/** The public shop (not its admin) stays hidden until the owner has paid, and again once access has lapsed. */
export async function assertShopVisible(svc: Services, t: Tenant): Promise<void> {
  if (!billingEnabled(svc) || exempt(svc, t)) return;
  if (!viewOf(svc, t, await getRow(svc, t.id)).canSell) throw new HttpError(403, "shop_not_open", "This shop isn't open yet.");
}

/* ------------------------------ sync from Razorpay (the only writer of subscription state) ------------------------------ */
interface RzpSub { id: string; status: string; current_end?: number | null; charge_at?: number | null; start_at?: number | null; paid_count?: number; plan_id?: string; notes?: Record<string, string> }

export async function syncSubscription(svc: Services, tenantId: string, subId: string): Promise<void> {
  const fetchedAt = Date.now(); // ms: finer than the stored second-level timestamps of earlier fetches
  const sub = await rzp<RzpSub>(svc, "GET", `/subscriptions/${encodeURIComponent(subId)}`);
  if (sub.id !== subId || (sub.notes?.tenant_id && sub.notes.tenant_id !== tenantId)) throw new HttpError(409, "billing_mismatch", "Subscription does not belong to this shop");
  // only a NEWER snapshot may replace the stored one: two syncs racing can't leave the older answer behind
  await svc.db.run(
    `UPDATE billing_subscriptions SET status = ?, current_end = COALESCE(?, current_end), paid_count = MAX(paid_count, ?), synced_at = ?, updated_at = ?
     WHERE tenant_id = ? AND rzp_subscription_id = ? AND synced_at <= ?`,
    sub.status, sub.current_end ?? null, sub.paid_count ?? 0, fetchedAt, now(), tenantId, subId, fetchedAt);
  // a live mandate renews by itself; a stopped one (cancelled, halted, ...) leaves the owner paying month by month
  if (["authenticated", "active", "pending"].includes(sub.status)) await svc.db.run("UPDATE billing_subscriptions SET renewal_mode = 'auto' WHERE tenant_id = ? AND rzp_subscription_id = ? AND renewal_mode <> 'auto'", tenantId, subId);
  else if (FINAL.has(sub.status)) await svc.db.run("UPDATE billing_subscriptions SET renewal_mode = 'manual' WHERE tenant_id = ? AND rzp_subscription_id = ? AND renewal_mode <> 'manual'", tenantId, subId);
  if ((sub.status === "active" || sub.status === "authenticated") && (sub.paid_count ?? 0) >= 1) await sendPaidOnce(svc, tenantId, subId);
}

/** "Payment received" e-mail, exactly once per subscription (the INSERT OR IGNORE is the lock: verify, webhook and resync may all get here). */
async function sendPaidOnce(svc: Services, tenantId: string, subId: string): Promise<void> {
  const key = `mail:paid:${subId}`;
  if ((await svc.db.run("INSERT OR IGNORE INTO billing_meta (key, value) VALUES (?, ?)", key, String(now()))).changes !== 1) return;
  try {
    const t = await svc.db.first<{ slug: string; name: string }>("SELECT slug, name FROM tenants WHERE id = ?", tenantId);
    const owner = await svc.db.first<{ email: string; name: string }>("SELECT email, name FROM users WHERE tenant_id = ? AND role = 'admin' ORDER BY rowid LIMIT 1", tenantId);
    if (!t || !owner) throw new Error("shop or owner not ready");
    const shop = (svc.env.STOREFRONT_URL ?? "").replace(/\{slug\}/g, t.slug) || (svc.env.BASE_DOMAIN ? `https://${t.slug}.${svc.env.BASE_DOMAIN}` : "");
    const admin = (svc.env.ADMIN_URL ?? "").replace(/\{slug\}/g, t.slug) || (svc.env.BASE_DOMAIN ? `https://${t.slug}-admin.${svc.env.BASE_DOMAIN}` : "");
    const minor = priceMinor(svc);
    const amount = `\u20B9${(minor / 100).toFixed(minor % 100 ? 2 : 0)}`;
    await sendMail(svc, { ...planPaidMail(owner.email, owner.name, t.name, shop, admin, amount), fromName: "looq store" });
  } catch (e) {
    // give the lock back so the next sync (webhook retry, page load) tries again instead of never sending
    await svc.db.run("DELETE FROM billing_meta WHERE key = ?", key).catch(() => {});
    console.error("[billing] paid mail failed:", e instanceof Error ? e.message : "error");
  }
}

/* ------------------------------ owner actions ------------------------------ */
export async function billingStatus(svc: Services, t: Tenant): Promise<BillingView> {
  let row = billingEnabled(svc) && !exempt(svc, t) ? await getRow(svc, t.id) : null;
  // self-heal: a payment finished while our server or the browser was away, or a webhook was missed
  if (row?.rzp_subscription_id && row.status !== "creating" && !(FINAL.has(row.status) && row.synced_at) && Date.now() - row.synced_at > RESYNC_AFTER_SEC * 1000) {
    try { await syncSubscription(svc, t.id, row.rzp_subscription_id); row = await getRow(svc, t.id); }
    catch (e) { console.error("[billing] resync failed:", e instanceof Error ? e.message : "error"); }
  }
  return viewOf(svc, t, row);
}

/**
 * Starts (or resumes) the shop's subscription and returns what Standard Checkout needs. Idempotent per shop:
 * calling it again before paying returns the same subscription.
 */
export async function startSubscription(svc: Services, t: Tenant, owner: { email?: string; name?: string }): Promise<{ subscriptionId: string; keyId: string; trial: boolean; trialDays: number; priceMinor: number }> {
  if (!billingEnabled(svc)) throw unavailable("billing_not_configured", "Billing is not configured on this server");
  if (exempt(svc, t)) throw conflict("billing_exempt", "This shop doesn't need a plan");
  const keyId = svc.env.BILLING_RAZORPAY_KEY_ID!;
  const ts = now();
  let row = await getRow(svc, t.id);

  if (row && ["authenticated", "active", "pending"].includes(row.status)) {
    if (viewOf(svc, t, row).canSell) throw conflict("already_subscribed", "Your plan is already active");
    // lapsed (payment retries ran past the grace period): stop the old subscription so a fresh one can't double-charge
    if (row.rzp_subscription_id) await rzp(svc, "POST", `/subscriptions/${encodeURIComponent(row.rzp_subscription_id)}/cancel`, { cancel_at_cycle_end: 0 }).catch(() => {});
  }
  // created but not paid yet: hand the same one back while it can still be paid
  if (row?.status === "created" && row.rzp_subscription_id && ts - row.updated_at < 6 * 3600)
    return { subscriptionId: row.rzp_subscription_id, keyId, trial: !!row.trial_ends_at && row.trial_ends_at > ts, trialDays: trialDays(svc), priceMinor: priceMinor(svc) };
  if (row?.status === "created" && row.rzp_subscription_id) {
    // replacing an old unpaid checkout: if it was paid meanwhile keep it, otherwise cancel it so it can never charge
    const old = await rzp<RzpSub>(svc, "GET", `/subscriptions/${encodeURIComponent(row.rzp_subscription_id)}`);
    if (["authenticated", "active", "pending"].includes(old.status)) {
      await syncSubscription(svc, t.id, row.rzp_subscription_id);
      throw conflict("already_subscribed", "Your plan is already active");
    }
    if (old.status === "created") await rzp(svc, "POST", `/subscriptions/${encodeURIComponent(row.rzp_subscription_id)}/cancel`, { cancel_at_cycle_end: 0 }).catch(() => {});
  }
  if (row?.status === "creating" && ts - row.updated_at < CLAIM_STALE_SEC) throw conflict("billing_in_progress", "We're already setting this up. Try again in a few seconds.");

  // claim the shop's single slot: INSERT for a new shop, compare-and-swap for an old row. Exactly one request wins.
  let claimed: boolean;
  if (!row) {
    try { await svc.db.run("INSERT INTO billing_subscriptions (tenant_id, status, created_at, updated_at) VALUES (?, 'creating', ?, ?)", t.id, ts, ts); claimed = true; }
    catch { claimed = false; }
  } else {
    claimed = (await svc.db.run("UPDATE billing_subscriptions SET status = 'creating', updated_at = ? WHERE tenant_id = ? AND status = ? AND updated_at = ?", ts, t.id, row.status, row.updated_at)).changes === 1;
  }
  if (!claimed) throw conflict("billing_in_progress", "We're already setting this up. Try again in a few seconds.");

  const giveTrial = !row?.trial_ends_at && trialDays(svc) > 0;
  const trialEnd = giveTrial ? ts + trialDays(svc) * DAY : null;
  let sub: RzpSub, planId: string;
  try {
    planId = await ensurePlan(svc);
    sub = await rzp<RzpSub>(svc, "POST", "/subscriptions", {
      plan_id: planId, total_count: 120, quantity: 1, customer_notify: 1,
      ...(trialEnd ? { start_at: trialEnd } : {}),
      notes: { tenant_id: t.id, shop: t.slug, ...(owner.email ? { owner_email: owner.email.slice(0, 120) } : {}) },
    });
  } catch (e) {
    // release the claim so the owner can simply try again
    if (!row) await svc.db.run("DELETE FROM billing_subscriptions WHERE tenant_id = ? AND status = 'creating'", t.id);
    else await svc.db.run("UPDATE billing_subscriptions SET status = ?, updated_at = ? WHERE tenant_id = ? AND status = 'creating'", row.status, now(), t.id);
    throw e;
  }
  await svc.db.run(
    "UPDATE billing_subscriptions SET status = 'created', rzp_subscription_id = ?, plan_id = ?, trial_ends_at = COALESCE(trial_ends_at, ?), current_end = NULL, paid_count = 0, synced_at = 0, created_at = ?, updated_at = ? WHERE tenant_id = ? AND status = 'creating'",
    sub.id, planId, trialEnd, now(), now(), t.id);
  return { subscriptionId: sub.id, keyId, trial: !!trialEnd, trialDays: trialDays(svc), priceMinor: priceMinor(svc) };
}

/** Checkout handler proof. Marks nothing by itself: a valid signature triggers a sync, and Razorpay's answer is what's stored. */
export async function verifyCheckout(svc: Services, t: Tenant, b: { razorpay_payment_id: string; razorpay_subscription_id: string; razorpay_signature: string }): Promise<BillingView> {
  if (!billingEnabled(svc)) throw unavailable("billing_not_configured", "Billing is not configured on this server");
  const row = await getRow(svc, t.id);
  if (!row?.rzp_subscription_id || row.rzp_subscription_id !== b.razorpay_subscription_id) throw new HttpError(404, "subscription_not_found", "We couldn't find that subscription");
  const expected = await hmacHex(svc.env.BILLING_RAZORPAY_KEY_SECRET!, `${b.razorpay_payment_id}|${b.razorpay_subscription_id}`);
  if (!safeEqual(expected, b.razorpay_signature.trim().toLowerCase())) throw new HttpError(400, "invalid_signature", "We couldn't confirm this payment. Nothing was activated.");
  try { await syncSubscription(svc, t.id, row.rzp_subscription_id); }
  catch (e) {
    // the payment is real (signature matched); Razorpay just didn't answer. The webhook / next page load will finish it.
    console.error("[billing] post-checkout sync failed:", e instanceof Error ? e.message : "error");
  }
  return viewOf(svc, t, await getRow(svc, t.id));
}

/** Stops renewal at the end of the paid period (or ends a trial). The shop keeps access until then. */
export async function cancelSubscription(svc: Services, t: Tenant): Promise<BillingView> {
  const row = await getRow(svc, t.id);
  if (!row?.rzp_subscription_id || !["authenticated", "active", "pending"].includes(row.status)) throw conflict("not_subscribed", "There is no active plan to cancel");
  const inTrial = row.status === "authenticated";
  await rzp(svc, "POST", `/subscriptions/${encodeURIComponent(row.rzp_subscription_id)}/cancel`, { cancel_at_cycle_end: inTrial ? 0 : 1 });
  await syncSubscription(svc, t.id, row.rzp_subscription_id).catch(() => {});
  return viewOf(svc, t, await getRow(svc, t.id));
}

/* ------------------------------ webhook ------------------------------ */
export async function handleBillingWebhook(svc: Services, raw: string, signature: string, eventId: string): Promise<Record<string, unknown>> {
  const secret = svc.env.BILLING_RAZORPAY_WEBHOOK_SECRET;
  if (!billingEnabled(svc) || !secret) throw unavailable("billing_not_configured", "Billing webhooks are not configured on this server");
  const expected = await hmacHex(secret, raw);
  if (!signature || !safeEqual(expected, signature.trim().toLowerCase())) throw new HttpError(401, "unauthorized", "Bad webhook signature");
  let ev: any;
  try { ev = JSON.parse(raw); } catch { throw new HttpError(400, "invalid_json", "Body must be JSON"); }
  const subId = String(ev?.payload?.subscription?.entity?.id ?? ev?.payload?.payment?.entity?.subscription_id ?? "");
  if (!subId) {
    // a one-time Order (first payment, or a manual renewal): order.paid / payment.captured. The payload is only a pointer: Razorpay is asked again.
    const orderId = String(ev?.payload?.order?.entity?.id ?? ev?.payload?.payment?.entity?.order_id ?? "");
    if (!/^order_[A-Za-z0-9]{6,40}$/.test(orderId)) return { ok: true, ignored: "no_subscription" };
    const { handleOrderEvent } = await import("./orders.js");
    try { return await handleOrderEvent(svc, orderId); }
    catch (e) { throw e instanceof HttpError ? e : new HttpError(502, "gateway_error", "Payment processing failed, retry later"); }
  }
  const row = await svc.db.first<{ tenant_id: string }>("SELECT tenant_id FROM billing_subscriptions WHERE rzp_subscription_id = ?", subId);
  if (!row) {
    // a mandate set up for auto-renew whose browser went away before we heard back: attach it to its shop now
    const { handleAutoRenewSubscription } = await import("./orders.js");
    const attached = await handleAutoRenewSubscription(svc, subId).catch(() => null);
    if (attached) return { ok: true, autorenew: attached };
    // a pay-first sign-up whose browser went away after paying: create its shop now
    const { handleSignupSubscription } = await import("./signupCheckout.js");
    let r: string;
    try { r = await handleSignupSubscription(svc, subId); }
    catch (e) { throw e instanceof HttpError ? e : new HttpError(502, "gateway_error", "Sign-up provisioning failed, retry later"); }
    if (r === "busy") throw new HttpError(503, "busy", "Sign-up is being created, retry later"); // non-2xx so Razorpay retries
    return r === "not_signup" ? { ok: true, ignored: "unknown_subscription" } : { ok: true, signup: r };
  }

  // no event-id dedupe: the sync re-fetches from Razorpay and is idempotent, so a replay is harmless and a
  // retry after a sync that died half-way still gets processed
  void eventId;
  try { await syncSubscription(svc, row.tenant_id, subId); }
  catch (e) { throw e instanceof HttpError ? e : new HttpError(502, "gateway_error", "Sync failed, retry later"); }
  return { ok: true };
}
