/**
 * The store owner's OWN payment provider (Razorpay / Stripe): looq never touches the money, it only creates the gateway order with the
 * owner's keys, and learns about the payment from the owner's webhook (signature verified with the owner's webhook secret).
 * Provider settings: publishable key / provider live in the storefront config; secrets live in ownPaymentStore (AES-GCM, write-only).
 */
import { z } from "zod";
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { HttpError, unavailable } from "../http/errors.js";
import { hmacHex, safeEqual } from "../crypto/index.js";
import { createRazorpayOrder, verifyRazorpayWebhook } from "./payments.js";
import { getStorefront, saveStorefront } from "./storefrontConfig.js";
import { isGateway, loadOwnSecrets, saveOwnSecrets, type GatewayProvider } from "./ownPaymentStore.js";
import { ORDER_COLUMNS, getOrderRow, logOrderEvent, markPaid, markPaymentFailed } from "./orders.js";

export const STRIPE_TOLERANCE_SEC = 300;
const notConfigured = (p: string) => unavailable("payment_not_configured", `${p === "stripe" ? "Stripe" : "Razorpay"} is not configured for this store yet`);

/* ------------------------------ admin: provider settings (secrets are write-only) ------------------------------ */
const secret = (re: RegExp, msg: string) => z.string().max(400).refine((v) => v === "" || re.test(v), msg);
const ProviderBody = z.object({
  provider: z.enum(["none", "razorpay", "stripe", "upi", "link"]),
  publishableKey: z.string().trim().max(200).optional(),
  secretKey: z.string().max(400).optional(),
  webhookSecret: z.string().max(400).optional(),
}).strict();
const SECRET_RULES: Record<GatewayProvider, { secretKey: z.ZodTypeAny; webhookSecret: z.ZodTypeAny }> = {
  razorpay: {
    secretKey: secret(/^[A-Za-z0-9]{10,64}$/, "That doesn't look like a Razorpay key secret (it is the secret shown next to your key id, not the rzp_ id)"),
    webhookSecret: secret(/^[\x21-\x7e]{8,256}$/, "Webhook secret: 8-256 visible characters, no spaces"),
  },
  stripe: {
    secretKey: secret(/^(sk|rk)_(test|live)_[A-Za-z0-9]{10,250}$/, "Stripe secret key looks like sk_live_... or sk_test_... (or a restricted rk_ key)"),
    webhookSecret: secret(/^whsec_[A-Za-z0-9+/=_-]{10,250}$/, "Stripe webhook signing secret looks like whsec_..."),
  },
};
export interface ProviderView { provider: string; publishableKey: string; secretConfigured: boolean }

export async function getProviderView(svc: Services, tenant: Tenant): Promise<ProviderView> {
  const { provider, publishableKey, secretConfigured } = (await getStorefront(svc, tenant)).orderModes.ownPayment;
  return { provider, publishableKey, secretConfigured };
}
/** secretKey / webhookSecret: undefined = keep, "" = remove. Nothing secret is ever returned or logged. */
export async function saveProvider(svc: Services, tenant: Tenant, raw: unknown): Promise<ProviderView> {
  const parsed = ProviderBody.safeParse(raw);
  if (!parsed.success) throw new HttpError(422, "validation_failed", "Some fields are invalid", parsed.error.flatten());
  const b = parsed.data;
  const hasSecrets = b.secretKey !== undefined || b.webhookSecret !== undefined;
  if (hasSecrets && !isGateway(b.provider)) throw new HttpError(422, "validation_failed", "Secret keys only apply to Razorpay and Stripe");
  if (isGateway(b.provider)) {
    for (const k of ["secretKey", "webhookSecret"] as const) {
      if (b[k] === undefined) continue;
      const r = SECRET_RULES[b.provider][k].safeParse(b[k]);
      if (!r.success) throw new HttpError(422, "validation_failed", r.error.issues[0]?.message ?? "Invalid secret", { fieldErrors: { [k]: [r.error.issues[0]?.message ?? "Invalid"] }, formErrors: [] });
    }
  }
  // provider + publishable key live in the (public) storefront config and go through its full validation first
  await saveStorefront(svc, tenant, { orderModes: { ownPayment: { provider: b.provider, ...(b.publishableKey !== undefined ? { publishableKey: b.publishableKey } : {}) } } });
  await saveOwnSecrets(svc, tenant.id, b.provider, { secretKey: b.secretKey, webhookSecret: b.webhookSecret });
  return getProviderView(svc, tenant);
}

/* ------------------------------ gateway orders (owner's keys) ------------------------------ */
export interface GatewayOrder { provider: GatewayProvider; gatewayOrderId: string; url?: string }

export async function createOwnRazorpayOrder(svc: Services, tenant: Tenant, o: { keyId: string; amountMinor: number; currency: string; receipt: string; orderId: string }): Promise<GatewayOrder & { amount: number; currency: string }> {
  const { secretKey } = await loadOwnSecrets(svc, tenant.id, "razorpay");
  if (!o.keyId || !secretKey) throw notConfigured("razorpay");
  const r = await createRazorpayOrder(svc, { amountMinor: o.amountMinor, currency: o.currency, receipt: o.receipt, notes: { order: o.orderId, tenant: tenant.id }, creds: { keyId: o.keyId, keySecret: secretKey } });
  return { provider: "razorpay", gatewayOrderId: r.id, amount: r.amount, currency: r.currency };
}

export async function createOwnStripeSession(svc: Services, tenant: Tenant, o: { amountMinor: number; currency: string; number: string; orderId: string; successUrl: string; cancelUrl: string }): Promise<GatewayOrder> {
  const { secretKey } = await loadOwnSecrets(svc, tenant.id, "stripe");
  if (!secretKey) throw notConfigured("stripe");
  const f = new URLSearchParams();
  f.set("mode", "payment");
  f.set("client_reference_id", o.orderId);
  f.set("line_items[0][quantity]", "1");
  f.set("line_items[0][price_data][currency]", o.currency.toLowerCase());
  f.set("line_items[0][price_data][unit_amount]", String(o.amountMinor));
  f.set("line_items[0][price_data][product_data][name]", `Order ${o.number} - ${tenant.name}`.slice(0, 120));
  f.set("metadata[order]", o.orderId);
  f.set("metadata[tenant]", tenant.id);
  f.set("success_url", o.successUrl);
  f.set("cancel_url", o.cancelUrl);
  let res: Response;
  try {
    res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: { authorization: `Bearer ${secretKey}`, "content-type": "application/x-www-form-urlencoded", "idempotency-key": `looq:${tenant.id}:${o.orderId}` },
      body: f.toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch { throw unavailable("payment_gateway_unavailable", "The payment provider is not reachable right now. Please try again."); }
  if (!res.ok) throw unavailable("payment_gateway_unavailable", "The payment provider rejected the request. Please try again or pick another way to pay.");
  const j = (await res.json().catch(() => null)) as { id?: string; url?: string } | null;
  if (!j?.id || typeof j.url !== "string" || !j.url.startsWith("https://")) throw unavailable("payment_gateway_unavailable", "The payment provider returned an unexpected answer.");
  return { provider: "stripe", gatewayOrderId: j.id, url: j.url };
}

/* ------------------------------ checkout proof (Razorpay Standard Checkout) ------------------------------ */
/**
 * POST /api/orders/own-payment/verify. The checkout handler hands over razorpay_order_id, razorpay_payment_id and razorpay_signature;
 * the signature is HMAC_SHA256(order_id + "|" + payment_id) with the OWNER's key secret. Only a match marks the order paid, so a
 * shopper can't fake a payment; the owner's webhook (handleTenantPaymentWebhook) stays the backstop when the browser never reports back.
 */
export async function verifyOwnRazorpayPayment(svc: Services, tenant: Tenant, b: { ref: string; razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }): Promise<{ paid: true; orderNumber: string }> {
  const { secretKey } = await loadOwnSecrets(svc, tenant.id, "razorpay");
  if (!secretKey || (await getStorefront(svc, tenant)).orderModes.ownPayment.provider !== "razorpay") throw notConfigured("razorpay");
  const row = await svc.db.first<any>(`SELECT ${ORDER_COLUMNS} FROM orders WHERE tenant_id = ? AND idempotency_key = ?`, tenant.id, `chat:${b.ref}`);
  const own = row ? ((JSON.parse(row.data_json) as { own?: OwnData }).own ?? {}) : {};
  if (!row || row.payment_method !== "own_razorpay" || own.provider !== "razorpay" || own.gatewayOrderId !== b.razorpay_order_id)
    throw new HttpError(404, "order_not_found", "We couldn't find that order");
  const expected = await hmacHex(secretKey, `${b.razorpay_order_id}|${b.razorpay_payment_id}`);
  if (!safeEqual(expected, b.razorpay_signature.trim().toLowerCase())) {
    await logOrderEvent(svc, tenant.id, row.id, "payment", "own-razorpay", { note: "Checkout reported a payment whose signature did not match: not marked paid" });
    throw new HttpError(400, "invalid_signature", "We couldn't confirm this payment. If money left your account, contact the store with your payment id.");
  }
  await markPaid(svc, tenant, row.id, { ref: b.razorpay_payment_id.slice(0, 120), actor: "own-razorpay" }); // idempotent with the webhook
  return { paid: true, orderNumber: row.number };
}

/* ------------------------------ webhook signatures ------------------------------ */
/** `Stripe-Signature: t=<unix>,v1=<hex>[,v1=<hex>]`; signed payload `${t}.${rawBody}`, HMAC-SHA256 hex. Constant-time, 5-minute tolerance (replay window). */
export async function verifyStripeSignature(secretValue: string, raw: string, header: string, nowSec = Math.floor(Date.now() / 1000)): Promise<boolean> {
  let t = "";
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === "t") t = v; else if (k === "v1") sigs.push(v.toLowerCase());
  }
  const ts = Number(t);
  if (!/^\d{1,12}$/.test(t) || !sigs.length || sigs.length > 6 || Math.abs(nowSec - ts) > STRIPE_TOLERANCE_SEC) return false;
  const expected = await hmacHex(secretValue, `${t}.${raw}`);
  let ok = false;
  for (const s of sigs) ok = safeEqual(expected, s) || ok; // no early exit
  return ok;
}

/* ------------------------------ webhook handler ------------------------------ */
interface OwnData { provider?: string; gatewayOrderId?: string }
const ignored = (why: string) => ({ ok: true, ignored: why });

/**
 * POST /webhooks/tenant-payments/:tenantId/:provider. The tenant comes from the path, but nothing is trusted from it:
 * the signature is checked with THAT tenant's own webhook secret, and the order is looked up with `tenant_id = path tenant`,
 * must be an own-payment order of the same provider, with the same gateway order id and the same amount.
 */
export async function handleTenantPaymentWebhook(svc: Services, tenant: Tenant, provider: GatewayProvider, raw: string, headers: { razorpay: string | null; stripe: string | null }): Promise<Record<string, unknown>> {
  const { webhookSecret } = await loadOwnSecrets(svc, tenant.id, provider);
  const cfg = (await getStorefront(svc, tenant)).orderModes.ownPayment;
  if (!webhookSecret || cfg.provider !== provider) throw notConfigured(provider);
  const sig = (provider === "stripe" ? headers.stripe : headers.razorpay) ?? "";
  const valid = !sig ? false : provider === "stripe" ? await verifyStripeSignature(webhookSecret, raw, sig) : await verifyRazorpayWebhook(webhookSecret, raw, sig);
  if (!valid) throw new HttpError(401, "unauthorized", "Bad webhook signature");
  let ev: any;
  try { ev = JSON.parse(raw); } catch { throw new HttpError(400, "invalid_json", "Body must be JSON"); }

  let type: "paid" | "failed" | null = null, orderId = "", gatewayOrderId = "", payRef = "", amountMinor: number | null = null, currency = "";
  if (provider === "razorpay") {
    const name = String(ev?.event ?? "");
    const pay = ev?.payload?.payment?.entity, ord = ev?.payload?.order?.entity;
    type = name === "payment.captured" || name === "order.paid" ? "paid" : name === "payment.failed" ? "failed" : null;
    orderId = String(pay?.notes?.order ?? ord?.notes?.order ?? "");
    gatewayOrderId = String(pay?.order_id ?? ord?.id ?? "");
    payRef = String(pay?.id ?? gatewayOrderId);
    const amt = pay?.amount ?? ord?.amount_paid;
    amountMinor = amt === undefined || amt === null ? null : Number(amt);
    currency = String(pay?.currency ?? ord?.currency ?? "").toUpperCase();
  } else {
    const name = String(ev?.type ?? "");
    const s = ev?.data?.object;
    type = (name === "checkout.session.completed" || name === "checkout.session.async_payment_succeeded") && s?.payment_status === "paid" ? "paid" : name === "checkout.session.async_payment_failed" ? "failed" : null;
    orderId = String(s?.client_reference_id ?? s?.metadata?.order ?? "");
    gatewayOrderId = String(s?.id ?? "");
    payRef = String(s?.payment_intent ?? gatewayOrderId);
    amountMinor = s?.amount_total === undefined || s?.amount_total === null ? null : Number(s.amount_total);
    currency = String(s?.currency ?? "").toUpperCase();
  }
  if (!type || !orderId || !gatewayOrderId) return ignored("event");

  const row = await getOrderRow(svc, tenant.id, orderId); // tenant scoped: another tenant's order can never match
  const own = row ? ((JSON.parse(row.data_json) as { own?: OwnData }).own ?? {}) : {};
  if (!row || row.id !== orderId || row.payment_method !== `own_${provider}` || own.provider !== provider || own.gatewayOrderId !== gatewayOrderId) return ignored("unknown_order");
  if (type === "failed") { await markPaymentFailed(svc, tenant, row.id, `own-${provider}`, "Payment failed at your payment provider"); return { ok: true }; }
  const expected = Math.round(Number(row.total) * 100);
  if (amountMinor !== expected || (currency && currency !== String(tenant.config.currency).toUpperCase())) {
    await logOrderEvent(svc, tenant.id, row.id, "payment", `own-${provider}`, { note: `Ignored paid event: amount/currency mismatch (${amountMinor} ${currency} vs ${expected} ${tenant.config.currency})` });
    return ignored("amount_mismatch");
  }
  const res = await markPaid(svc, tenant, row.id, { ref: payRef.slice(0, 120), actor: `own-${provider}` }); // idempotent: payment.received is emitted once
  return { ok: true, ...(res && !res.changed ? { duplicate: true } : {}) };
}
