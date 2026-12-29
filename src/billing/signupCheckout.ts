/**
 * Pay-first sign-up (only when hosted billing is on). No shop and no subdomain exist until the first payment is confirmed:
 *
 *   1. The e-mail link (or Google) confirms the sign-up. The row in platform_signups gets verified = 1 and a fresh checkout
 *      token, and the person goes to looqstore.com/checkout#<token>. The address stays reserved for them meanwhile.
 *   2. POST /api/platform/checkout/start creates (or hands back) ONE Razorpay subscription for that sign-up.
 *   3. POST /api/platform/checkout/verify checks Razorpay's signature, confirms the subscription with Razorpay, and only
 *      then creates the shop, its owner and its billing row, and signs the owner in on their new admin.
 *   If the browser drops after paying, the webhook (handleSignupSubscription) creates the shop on its own.
 *
 * Every step is idempotent and safe under concurrent calls: the subscription slot and the "create the shop" step are each
 * claimed with a compare-and-swap UPDATE, and a retry finds what an earlier call already did.
 */
import type { Services } from "../services.js";
import { HttpError, conflict, notFound, unavailable } from "../http/errors.js";
import { hmacHex, randomToken, safeEqual, sha256Hex } from "../crypto/index.js";
import { appBase, createUser, findUserByEmail, issueToken } from "../auth/users.js";
import { audit } from "../integrations/store.js";
import { clearTenantCache, createTenant, tenantBySlug, type Tenant } from "../tenancy/tenants.js";
import { billingEnabled, ensurePlan, priceMinor, rzp, syncSubscription } from "./index.js";

export interface SignupRow {
  token_hash: string; slug: string; store_name: string; name: string; email: string; password_hash: string;
  created_at: string; expires_at: number; verified: number; google_sub: string | null; checkout_hash: string | null;
  rzp_subscription_id: string | null; plan_id: string | null; claim_at: number; tenant_id: string | null;
}

/**
 * Sign-up rows that may be deleted: expired and never given a subscription, or already turned into a shop.
 * A row holding a subscription but no shop yet is kept (that customer may have paid); after 60 days it goes.
 */
export const PURGE_SIGNUPS_SQL = `DELETE FROM platform_signups WHERE expires_at < ? AND (
  (rzp_subscription_id IS NULL AND (tenant_id IS NULL OR tenant_id NOT LIKE 'creating:%'))
  OR (tenant_id IS NOT NULL AND tenant_id NOT LIKE 'creating:%')
  OR (rzp_subscription_id IS NOT NULL AND tenant_id IS NULL AND expires_at < ? - 5184000))`;
/** Arguments for PURGE_SIGNUPS_SQL (plain "?" placeholders work on D1 and on SQLite alike). */
export const purgeArgs = (nowSec: number) => [nowSec, nowSec];
/** A sign-up holds its address while it is live, has a subscription, or is being / was turned into a shop. */
export const HOLDS_SLUG_SQL = "SELECT 1 AS x FROM platform_signups WHERE slug = ? AND (expires_at >= ? OR rzp_subscription_id IS NOT NULL OR tenant_id IS NOT NULL)";
/** Same e-mail signing up again replaces its old unpaid attempt, but never one whose payment is being set up. */
export const REPLACE_SIGNUP_SQL = "DELETE FROM platform_signups WHERE email = ? AND rzp_subscription_id IS NULL AND tenant_id IS NULL AND claim_at < ?";
const PROVISION_HANDOFF_SEC = 15 * 60;
interface RzpSub { id: string; status: string; notes?: Record<string, string> }

const now = () => Math.floor(Date.now() / 1000);
export const CHECKOUT_TTL = 7 * 86400;   // a confirmed sign-up keeps its address this long while they decide to pay
const CLAIM_STALE_SEC = 90;
const PAID = new Set(["authenticated", "active"]);

/** Turns a confirmed sign-up into "ready to pay": returns the raw checkout token (only its hash is stored). */
export async function openCheckout(svc: Services, tokenHash: string, extra: { googleSub?: string } = {}): Promise<string> {
  const raw = randomToken(32);
  await svc.db.run("UPDATE platform_signups SET verified = 1, prev_checkout_hash = checkout_hash, checkout_hash = ?, google_sub = COALESCE(?, google_sub), expires_at = ? WHERE token_hash = ?",
    await sha256Hex(raw), extra.googleSub ?? null, now() + CHECKOUT_TTL, tokenHash);
  return raw;
}

async function rowForToken(svc: Services, raw: string): Promise<SignupRow> {
  if (!raw || raw.length > 200) throw notFound("checkout_not_found", "This checkout link isn't valid. Please sign up again.");
  const h = await sha256Hex(raw);
  const row = await svc.db.first<SignupRow>("SELECT * FROM platform_signups WHERE checkout_hash = ? OR prev_checkout_hash = ?", h, h);
  if (!row || !row.verified) throw notFound("checkout_not_found", "This checkout link isn't valid. Please sign up again.");
  if (row.expires_at < now() && !row.tenant_id && !row.rzp_subscription_id) throw notFound("checkout_expired", "This checkout link has expired. Please sign up again.");
  return row;
}

const adminBase = (svc: Services, t: Tenant) => appBase(svc, t, "admin", svc.env.BASE_DOMAIN ? `https://${t.slug}-admin.${svc.env.BASE_DOMAIN}` : "");
const shopHost = (svc: Services, slug: string) => (svc.env.BASE_DOMAIN ? `${slug}.${svc.env.BASE_DOMAIN}` : slug);

/** What the checkout page shows. */
export async function checkoutInfo(svc: Services, raw: string) {
  let row = await rowForToken(svc, raw);
  // paid, but the shop wasn't created (browser closed and the webhook hasn't arrived): finish it now
  if (row.rzp_subscription_id && !row.tenant_id && billingEnabled(svc)) {
    const sub = await rzp<RzpSub>(svc, "GET", `/subscriptions/${encodeURIComponent(row.rzp_subscription_id)}`).catch(() => null);
    if (sub && PAID.has(sub.status)) { await provisionSignup(svc, row).catch(() => null); row = await rowForToken(svc, raw); }
  }
  const creating = !!row.tenant_id?.startsWith("creating");
  const t = row.tenant_id && !creating ? await tenantBySlug(svc, row.slug) : null;
  return {
    storeName: row.store_name, address: shopHost(svc, row.slug), email: row.email, name: row.name,
    priceMinor: priceMinor(svc), currency: "INR",
    state: t ? "ready" : creating ? "processing" : "pay",
    adminUrl: t ? `${adminBase(svc, t)}/login` : null,
  };
}

/** Creates (or hands back) the sign-up's single subscription. */
export async function checkoutStart(svc: Services, raw: string): Promise<{ subscriptionId: string; keyId: string; priceMinor: number; storeName: string; email: string; name: string }> {
  if (!billingEnabled(svc)) throw unavailable("billing_not_configured", "Billing is not configured on this server");
  let row = await rowForToken(svc, raw);
  if (row.tenant_id) throw conflict("already_paid", "This shop is already paid for. Sign in to your admin.");
  const keyId = svc.env.BILLING_RAZORPAY_KEY_ID!;
  const out = (subscriptionId: string) => ({ subscriptionId, keyId, priceMinor: priceMinor(svc), storeName: row.store_name, email: row.email, name: row.name });
  const ts = now();
  if (row.rzp_subscription_id) {
    const sub = await rzp<RzpSub>(svc, "GET", `/subscriptions/${encodeURIComponent(row.rzp_subscription_id)}`);
    if (PAID.has(sub.status)) { await provisionSignup(svc, row).catch(() => null); throw conflict("already_paid",  "Your payment went through. We're opening your shop: refresh this page in a moment."); }
    if (sub.status === "created") return out(sub.id); // not paid yet: same one again (idempotent)
    // expired / cancelled before paying: free the slot and start a new one below
    await svc.db.run("UPDATE platform_signups SET rzp_subscription_id = NULL, plan_id = NULL WHERE token_hash = ? AND rzp_subscription_id = ?", row.token_hash, row.rzp_subscription_id);
    row = { ...row, rzp_subscription_id: null };
  }
  // claim the slot: exactly one request creates the subscription
  const claimed = (await svc.db.run(
    "UPDATE platform_signups SET claim_at = ? WHERE token_hash = ? AND rzp_subscription_id IS NULL AND tenant_id IS NULL AND claim_at < ?",
    ts, row.token_hash, ts - CLAIM_STALE_SEC)).changes === 1;
  if (!claimed) throw conflict("billing_in_progress", "We're already setting this up. Try again in a few seconds.");
  let sub: RzpSub, planId: string;
  try {
    planId = await ensurePlan(svc);
    sub = await rzp<RzpSub>(svc, "POST", "/subscriptions", {
      plan_id: planId, total_count: 120, quantity: 1, customer_notify: 1,
      notes: { signup: row.token_hash.slice(0, 24), shop: row.slug, owner_email: row.email.slice(0, 120) },
    });
  } catch (e) {
    await svc.db.run("UPDATE platform_signups SET claim_at = 0 WHERE token_hash = ? AND claim_at = ?", row.token_hash, ts);
    throw e;
  }
  const stored = (await svc.db.run("UPDATE platform_signups SET rzp_subscription_id = ?, plan_id = ?, claim_at = 0 WHERE token_hash = ? AND claim_at = ? AND rzp_subscription_id IS NULL", sub.id, planId, row.token_hash, ts)).changes === 1;
  if (!stored) {
    // another request took over our (slow) claim: never hand out a subscription we don't track
    await rzp(svc, "POST", `/subscriptions/${encodeURIComponent(sub.id)}/cancel`, { cancel_at_cycle_end: 0 }).catch(() => {});
    throw conflict("billing_in_progress", "We're already setting this up. Try again in a few seconds.");
  }
  return out(sub.id);
}

/**
 * Creates the shop for a PAID sign-up. Idempotent: a second call (verify racing the webhook, a retry) returns the same shop.
 * `paid` must already be established by the caller (Razorpay said so, or its checkout signature matched).
 */
export async function provisionSignup(svc: Services, row: SignupRow): Promise<{ tenant: Tenant; ownerId: string } | null> {
  const ts = now();
  const fresh = await svc.db.first<SignupRow>("SELECT * FROM platform_signups WHERE token_hash = ?", row.token_hash);
  if (!fresh) return null;
  if (fresh.tenant_id && !fresh.tenant_id.startsWith("creating")) return existing(svc, fresh);
  // claim the creation (stale claims from a request that died can be taken over)
  const claim = `creating:${ts}`;
  const won = (await svc.db.run(
    "UPDATE platform_signups SET tenant_id = ? WHERE token_hash = ? AND (tenant_id IS NULL OR (tenant_id LIKE 'creating:%' AND CAST(substr(tenant_id, 10) AS INTEGER) < ?))",
    claim, fresh.token_hash, ts - CLAIM_STALE_SEC)).changes === 1;
  if (!won) return null; // someone else is creating it right now
  try {
    let tenant: Tenant | null = null;
    try { tenant = await createTenant(svc, fresh.slug, fresh.store_name, { source: { kind: "demo" } }); }
    catch (createErr) {
      if (!/unique|constraint|taken|exists/i.test(createErr instanceof Error ? createErr.message : String(createErr))) throw createErr; // transient: retry later
      // an earlier attempt created it and died before recording it: adopt it only if it is clearly ours (owner = this e-mail, or nobody yet)
      const t = await tenantBySlug(svc, fresh.slug);
      const users = t ? await svc.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE tenant_id = ?", t.id) : null;
      const mine = t && (users?.n === 0 || (await findUserByEmail(svc, t.id, fresh.email)));
      if (!t || !mine) {
        console.error(`[signup] PAID SIGN-UP BLOCKED: address ${fresh.slug} belongs to another shop (subscription ${fresh.rzp_subscription_id}). Refund or move it by hand.`);
        throw new HttpError(409, "address_taken", "That address was taken. Our team has been alerted and will contact you.");
      }
      tenant = t;
    }
    let owner = await findUserByEmail(svc, tenant.id, fresh.email);
    if (!owner) owner = await createUser(svc, tenant.id, fresh.google_sub
      ? { email: fresh.email, name: fresh.name, provider: "google", googleSub: fresh.google_sub, role: "admin", verified: true }
      : { email: fresh.email, name: fresh.name, passwordHash: fresh.password_hash || null, role: "admin", verified: true });
    if (!owner) throw new HttpError(500, "internal_error", "Could not create the owner");
    // the billing row, then Razorpay's real state (the only writer of subscription state)
    await svc.db.run("INSERT OR IGNORE INTO billing_subscriptions (tenant_id, rzp_subscription_id, plan_id, status, paid_count, synced_at, created_at, updated_at) VALUES (?, ?, ?, 'created', 0, 0, ?, ?)",
      tenant.id, fresh.rzp_subscription_id, fresh.plan_id, ts, ts);
    if (fresh.rzp_subscription_id) await syncSubscription(svc, tenant.id, fresh.rzp_subscription_id).catch((e) => console.error("[signup] first sync failed:", e instanceof Error ? e.message : "error"));
    await svc.db.run("UPDATE platform_signups SET tenant_id = ?, password_hash = '', expires_at = ? WHERE token_hash = ? AND tenant_id = ?", tenant.id, ts + CHECKOUT_TTL, fresh.token_hash, claim);
    await audit(svc, tenant.id, owner.id, "admin", "store_created", { via: fresh.google_sub ? "platform_google_paid" : "platform_signup_paid" });
    clearTenantCache();
    return { tenant, ownerId: owner.id };
  } catch (e) {
    await svc.db.run("UPDATE platform_signups SET tenant_id = NULL WHERE token_hash = ? AND tenant_id = ?", fresh.token_hash, claim);
    throw e;
  }
}

async function existing(svc: Services, row: SignupRow) {
  const tenant = await tenantBySlug(svc, row.slug);
  if (!tenant || tenant.id !== row.tenant_id) return null;
  const owner = await findUserByEmail(svc, tenant.id, row.email);
  return owner ? { tenant, ownerId: owner.id } : null;
}

/** Checkout handler proof -> confirm with Razorpay -> create the shop -> a one-time sign-in link to the new admin. */
export async function checkoutVerify(svc: Services, raw: string, b: { razorpay_payment_id: string; razorpay_subscription_id: string; razorpay_signature: string }): Promise<{ state: "ready" | "processing"; redirect?: string }> {
  if (!billingEnabled(svc)) throw unavailable("billing_not_configured", "Billing is not configured on this server");
  const row = await rowForToken(svc, raw);
  if (!row.rzp_subscription_id || row.rzp_subscription_id !== b.razorpay_subscription_id) throw notFound("subscription_not_found", "We couldn't find that payment");
  const expected = await hmacHex(svc.env.BILLING_RAZORPAY_KEY_SECRET!, `${b.razorpay_payment_id}|${b.razorpay_subscription_id}`);
  if (!safeEqual(expected, b.razorpay_signature.trim().toLowerCase())) throw new HttpError(400, "invalid_signature", "We couldn't confirm this payment. No shop was created.");
  // the signature proves the payment; Razorpay's own answer is still checked when it is reachable
  const sub = await rzp<RzpSub>(svc, "GET", `/subscriptions/${encodeURIComponent(row.rzp_subscription_id)}`).catch(() => null);
  if (sub && !PAID.has(sub.status) && sub.status !== "created") throw new HttpError(402, "payment_not_completed", "Razorpay says this payment didn't complete. Nothing was charged for a shop.");
  const done = await provisionSignup(svc, row);
  if (!done) return { state: "processing" }; // the webhook is creating it right now: the page polls checkoutInfo
  // the one-time sign-in only right after the shop was made: a replayed verify later just gets the login page
  const provisionedAt = row.tenant_id && !row.tenant_id.startsWith("creating") ? row.expires_at - CHECKOUT_TTL : now();
  if (now() - provisionedAt > PROVISION_HANDOFF_SEC) return { state: "ready", redirect: `${adminBase(svc, done.tenant)}/login` };
  const token = await issueToken(svc, done.tenant.id, done.ownerId, "handoff", 120);
  return { state: "ready", redirect: `${adminBase(svc, done.tenant)}/api/auth/handoff?token=${encodeURIComponent(token)}` };
}

/** Webhook path: a subscription we don't know as a shop yet may belong to a paid sign-up whose browser went away. */
export async function handleSignupSubscription(svc: Services, subId: string): Promise<"provisioned" | "not_signup" | "not_paid" | "busy"> {
  let row = await svc.db.first<SignupRow>("SELECT * FROM platform_signups WHERE rzp_subscription_id = ?", subId);
  if (!row) {
    // a subscription whose id never got stored (request died after creating it): find its sign-up from the notes
    const sub = await rzp<RzpSub>(svc, "GET", `/subscriptions/${encodeURIComponent(subId)}`).catch(() => null);
    const prefix = sub?.notes?.signup;
    if (!prefix || !/^[0-9a-f]{24}$/.test(prefix) || !PAID.has(sub!.status)) return "not_signup";
    await svc.db.run("UPDATE platform_signups SET rzp_subscription_id = ? WHERE substr(token_hash, 1, 24) = ? AND rzp_subscription_id IS NULL AND tenant_id IS NULL", subId, prefix);
    row = await svc.db.first<SignupRow>("SELECT * FROM platform_signups WHERE rzp_subscription_id = ?", subId);
    if (!row) return "not_signup";
  }
  if (row.tenant_id && !row.tenant_id.startsWith("creating")) return "provisioned";
  const sub = await rzp<RzpSub>(svc, "GET", `/subscriptions/${encodeURIComponent(subId)}`);
  if (!PAID.has(sub.status)) return "not_paid";
  return (await provisionSignup(svc, row)) ? "provisioned" : "busy";
}
