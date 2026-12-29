/** Public commerce endpoints: cart, checkout, order access/lookup, account orders, Razorpay verify + webhook. */
import { z } from "zod";
import type { CartLine, PricedCart } from "../contract/index.js";
import type { Ctx, Router } from "../http/router.js";
import { rateLimit } from "../http/router.js";
import { HttpError, conflict, forbidden, notFound, unavailable } from "../http/errors.js";
import { json } from "../http/respond.js";
import { getCatalog } from "../catalog/service.js";
import { sha256Hex } from "../crypto/index.js";
import { tenantById } from "../tenancy/tenants.js";
import { MAX_CART_LINES, MAX_QTY_PER_LINE, loadCart, priceCart, saveCart } from "../commerce/cart.js";
import { CheckoutSchema, placeOrder, requestFingerprint } from "../commerce/checkout.js";
import { findByIdempotency, getOrderRow, listOrders, logOrderEvent, lookupOrder, markPaid, markPaymentFailed, orderToken, rowToOrder, toPublicOrder, verifyOrderToken } from "../commerce/orders.js";
import { ChatOrderSchema, OwnPaymentOrderSchema, placeChatOrder, placeOwnPaymentOrder } from "../commerce/chatOrders.js";
import { handleTenantPaymentWebhook, verifyOwnRazorpayPayment } from "../commerce/ownPayment.js";
import { assertShopOpen, billingEnabled, handleBillingWebhook, sampleCatalogue } from "../billing/index.js";
import { isGateway } from "../commerce/ownPaymentStore.js";
import { assertAiMayPay, isAiActor, razorpayWebhookSecret, razorpayConfigured, verifyRazorpayPayment, verifyRazorpayWebhook } from "../commerce/payments.js";
import { clampInt } from "../commerce/util.js";
import { bodyZ } from "../sources/types.js";

const NO_STORE = { "cache-control": "no-store" };
const ok = (data: unknown, status = 200, extra: Record<string, string> = {}) => json(data, status, { ...NO_STORE, ...extra });

const Id = z.string().trim().min(1).max(200);
const AddItem = z.object({ productId: Id, variantId: Id, qty: z.number().int().min(1).max(MAX_QTY_PER_LINE).default(1) });
const SetItem = z.object({ variantId: Id, productId: Id.optional(), qty: z.number().int().min(0).max(MAX_QTY_PER_LINE) });
const Lookup = z.object({ orderNumber: z.string().trim().min(1).max(40), contact: z.string().trim().min(3).max(254) });
const IDEM = /^[A-Za-z0-9_\-:.]{1,100}$/;

const emptyCart = (c: Ctx): PricedCart => ({ id: "", lines: [], itemCount: 0, subtotal: 0, shipping: 0, total: 0, currency: c.tenant.config.currency });
async function cartView(c: Ctx, id: string | null, lines: CartLine[]): Promise<Response> {
  if (!id) return ok(emptyCart(c));
  const snap = await getCatalog(c.svc, c.tenant);
  return ok(priceCart(snap, c.tenant, lines, id).cart);
}
const tokenOf = (c: Ctx, bodyToken?: string) => c.header("x-order-token") ?? c.query("token") ?? bodyToken ?? null;
const notFoundOrder = () => notFound("order_not_found", "We couldn't find that order");

async function sessionUserId(c: Ctx): Promise<string | null> {
  if (!c.cookies["ls_session"] && !c.header("authorization")) return null;
  try { const p = await c.principal(); return p && p.via !== "key" ? p.user.id : null; } catch { return null; }
}

/** Orders on a hosted shop's sample catalogue are refused (see sampleCatalogue). */
const assertRealCatalogue = (c: Ctx) => {
  if (c.tenant && sampleCatalogue(c.svc, c.tenant)) throw new HttpError(409, "sample_products", "This shop is still being set up: its products are samples and can't be ordered yet.");
  // the public demo on the hosted platform shows the whole flow but never stores a real order, moves stock or sends mail
  if (c.tenant && billingEnabled(c.svc) && c.tenant.slug === (c.svc.env.DEFAULT_TENANT ?? "demo"))
    throw new HttpError(409, "demo_shop", "This is a demo shop, so no real order was placed. Open your own shop at looqstore.com to start selling.");
};

export function register(r: Router): void {
  /* ------------------------------ cart ------------------------------ */
  r.get("/api/cart", async (c) => { const cart = await loadCart(c); return cartView(c, cart.id, cart.lines); });

  r.post("/api/cart/items", async (c) => {
    const b = await bodyZ(c, AddItem, 2048);
    const snap = await getCatalog(c.svc, c.tenant);
    const product = snap.live ? snap.index.get(b.productId) : undefined;
    if (!product || product.status !== "active") throw notFound("product_not_found", "That product isn't available");
    const variant = product.variants.find((v) => v.id === b.variantId);
    if (!variant) throw notFound("variant_not_found", "That option isn't available");
    const cart = await loadCart(c);
    const lines = cart.lines.slice();
    const ex = lines.find((l) => l.productId === product.id && l.variantId === variant.id);
    const qty = (ex?.qty ?? 0) + b.qty;
    if (qty > MAX_QTY_PER_LINE) throw conflict("max_quantity", `You can add at most ${MAX_QTY_PER_LINE} of one item`, { maxQty: MAX_QTY_PER_LINE });
    if (variant.stock !== null && qty > variant.stock) throw conflict("out_of_stock", variant.stock > 0 ? `Only ${variant.stock} left` : "Sold out", { maxQty: variant.stock });
    if (ex) ex.qty = qty;
    else { if (lines.length >= MAX_CART_LINES) throw conflict("cart_full", `A cart can hold at most ${MAX_CART_LINES} different items`); lines.push({ productId: product.id, variantId: variant.id, qty }); }
    const id = await saveCart(c, cart.id, lines);
    return cartView(c, id, lines);
  }, { rate: { limit: 120, windowSec: 60, name: "cart-write" }, maxBody: 2048 });

  r.patch("/api/cart/items", async (c) => {
    const b = await bodyZ(c, SetItem, 2048);
    const cart = await loadCart(c);
    const hits = cart.lines.filter((l) => l.variantId === b.variantId && (!b.productId || l.productId === b.productId));
    if (!cart.id || !hits.length) throw notFound("cart_item_not_found", "That item isn't in your cart");
    if (hits.length > 1) throw conflict("ambiguous_variant", "Send productId too", { productIds: hits.map((h) => h.productId) });
    const line = hits[0];
    let lines: CartLine[];
    if (b.qty === 0) lines = cart.lines.filter((l) => l !== line);
    else {
      const snap = await getCatalog(c.svc, c.tenant);
      const v = snap.index.get(line.productId)?.variants.find((x) => x.id === line.variantId);
      if (v && v.stock !== null && b.qty > v.stock) throw conflict("out_of_stock", v.stock > 0 ? `Only ${v.stock} left` : "Sold out", { maxQty: v.stock });
      lines = cart.lines.map((l) => (l === line ? { ...l, qty: b.qty } : l));
    }
    const id = await saveCart(c, cart.id, lines);
    return cartView(c, id, lines);
  }, { rate: { limit: 120, windowSec: 60, name: "cart-write" }, maxBody: 2048 });

  r.del("/api/cart/items/:variantId", async (c) => {
    const cart = await loadCart(c);
    const pid = c.query("productId");
    const lines = cart.lines.filter((l) => !(l.variantId === c.params.variantId && (!pid || l.productId === pid)));
    if (!cart.id) return ok(emptyCart(c));
    const id = await saveCart(c, cart.id, lines);
    return cartView(c, id, lines);
  }, { rate: { limit: 120, windowSec: 60, name: "cart-write" } });

  r.del("/api/cart", async (c) => {
    const cart = await loadCart(c);
    if (!cart.id) return ok(emptyCart(c));
    const id = await saveCart(c, cart.id, []);
    return cartView(c, id, []);
  }, { rate: { limit: 120, windowSec: 60, name: "cart-write" } });

  /* ------------------------------ checkout ------------------------------ */
  r.post("/api/checkout", async (c) => {
    if (/^chat:/i.test(c.header("idempotency-key") ?? "")) throw new HttpError(422, "invalid_idempotency_key", "Idempotency-Key must not start with \"chat:\" (reserved)"); // chat-order refs live in the same column
    const body = await bodyZ(c, CheckoutSchema, 8 * 1024);
    await rateLimit(c.svc, "checkout-tenant", c.tenant.id, 600, 3600); // unauthenticated order creation: cap per store as well as per IP
    // The AI assistant can never complete a payment unless this tenant is on our hosted Medusa AND opted in.
    if (isAiActor(c, body.actor) && !assertAiMayPay(c.tenant)) throw forbidden("ai_cannot_pay", "The shopping assistant can't place or pay for orders. Please complete checkout yourself.");

    const idemKey = c.header("idempotency-key");
    if (idemKey != null && !IDEM.test(idemKey)) throw new HttpError(422, "invalid_idempotency_key", "Idempotency-Key must be 1-100 characters: letters, digits, - _ : .");
    const requestHash = await sha256Hex(requestFingerprint(body));
    if (idemKey) {
      const ex = await findByIdempotency(c.svc, c.tenant.id, idemKey);
      if (ex) {
        if (ex.requestHash !== requestHash) throw new HttpError(422, "idempotency_key_reused", "This Idempotency-Key was already used for a different checkout");
        return ok({ order: toPublicOrder(ex.order), token: await orderToken(c.svc, c.tenant.id, ex.order.id) }, 200, { "idempotent-replay": "true" });
      }
    }
    const cart = await loadCart(c);
    await assertShopOpen(c.svc, c.tenant); assertRealCatalogue(c);
    const res = await placeOrder(c.svc, c.tenant, {
      lines: cart.lines, input: body, userId: await sessionUserId(c), idempotencyKey: idemKey, requestHash,
      actor: isAiActor(c, body.actor) ? "ai" : "customer",
    });
    if (cart.id && !res.replay) await saveCart(c, cart.id, []).catch(() => {});
    return ok({ order: toPublicOrder(res.order), token: res.token, ...(res.payment ? { payment: res.payment } : {}) }, res.replay ? 200 : 201, res.replay ? { "idempotent-replay": "true" } : {});
  }, { rate: { limit: 20, windowSec: 600, name: "checkout" }, maxBody: 8 * 1024 });

  /* ------------------------------ order access ------------------------------ */
  r.get("/api/orders/:id", async (c) => {
    const id = c.params.id;
    const tokenOk = await verifyOrderToken(c.svc, c.tenant.id, id, tokenOf(c));
    const row = await getOrderRow(c.svc, c.tenant.id, id);
    let allowed = tokenOk && !!row && row.id === id;
    if (!allowed && row && row.id === id && row.user_id) allowed = (await sessionUserId(c)) === row.user_id;
    if (!allowed || !row) throw notFoundOrder(); // same answer for "no such order" and "not yours"
    return ok(toPublicOrder(rowToOrder(row)));
  }, { rate: { limit: 60, windowSec: 60, name: "order-get" } });

  r.post("/api/orders/lookup", async (c) => {
    const b = await bodyZ(c, Lookup, 2048);
    await rateLimit(c.svc, "lookup-num", `${c.tenant.id}:${b.orderNumber.trim().toUpperCase()}`, 10, 3600); // blocks distributed contact guessing for one order
    const o = await lookupOrder(c.svc, c.tenant, b.orderNumber, b.contact);
    if (!o) throw notFoundOrder();
    return ok({ order: toPublicOrder(o), token: await orderToken(c.svc, c.tenant.id, o.id) });
  }, { rate: { limit: 10, windowSec: 600, name: "order-lookup" }, maxBody: 2048 });

  r.get("/api/account/orders", async (c) => {
    const p = await c.requireUser();
    const limit = clampInt(c.query("limit"), 1, 100, 50), offset = clampInt(c.query("offset"), 0, 100_000, 0);
    const { items, total } = await listOrders(c.svc, c.tenant, { userId: p.user.id, limit, offset });
    return ok({ items: items.map(toPublicOrder), total });
  }, { access: "user" });

  /* ------------------------------ Razorpay ------------------------------ */
  r.post("/api/payments/razorpay/verify", async (c) => {
    if (!razorpayConfigured(c.svc)) throw unavailable("payment_not_configured", "Razorpay is not configured for this store");
    const b = await bodyZ(c, z.object({ orderId: Id, razorpay_order_id: Id, razorpay_payment_id: Id, razorpay_signature: z.string().trim().min(10).max(200), token: z.string().max(200).optional() }), 4096);
    if (!(await verifyOrderToken(c.svc, c.tenant.id, b.orderId, tokenOf(c, b.token)))) throw notFoundOrder();
    const row = await getOrderRow(c.svc, c.tenant.id, b.orderId);
    if (!row || row.id !== b.orderId || !row.rzp_order_id || row.rzp_order_id !== b.razorpay_order_id) throw notFoundOrder();
    if (!(await verifyRazorpayPayment(c.svc, b.razorpay_order_id, b.razorpay_payment_id, b.razorpay_signature))) {
      await logOrderEvent(c.svc, c.tenant.id, row.id, "payment", "gateway", { note: "Rejected: bad payment signature" }).catch(() => {});
      throw new HttpError(400, "invalid_signature", "The payment could not be verified");
    }
    const res = await markPaid(c.svc, c.tenant, row.id, { ref: b.razorpay_payment_id, actor: "razorpay", rzpPaymentId: b.razorpay_payment_id });
    return ok({ order: toPublicOrder(res ? res.order : rowToOrder(row)) });
  }, { rate: { limit: 20, windowSec: 600, name: "rzp-verify" }, maxBody: 4096 });

  // Hosted-plan billing (shop owners paying looq store). Its own keys and its own webhook URL, see src/billing.
  r.post("/webhooks/billing/razorpay", async (c) => {
    const raw = await c.text(256 * 1024);
    return json(await handleBillingWebhook(c.svc, raw, c.header("x-razorpay-signature") ?? "", c.header("x-razorpay-event-id") ?? ""), 200, NO_STORE);
  }, { noTenant: true, noCsrf: true, rate: { limit: 300, windowSec: 60, name: "billing-webhook" }, maxBody: 256 * 1024 });

  r.post("/webhooks/razorpay", async (c) => {
    const secret = razorpayWebhookSecret(c.svc);
    if (!razorpayConfigured(c.svc) || !secret) throw unavailable("payment_not_configured", "Razorpay webhooks are not configured on this server");
    const raw = await c.text(256 * 1024);
    const sig = c.header("x-razorpay-signature") ?? "";
    if (!sig || !(await verifyRazorpayWebhook(secret, raw, sig))) throw new HttpError(401, "unauthorized", "Bad webhook signature");
    let ev: any;
    try { ev = JSON.parse(raw); } catch { throw new HttpError(400, "invalid_json", "Body must be JSON"); }
    const type = String(ev?.event ?? "");
    const pay = ev?.payload?.payment?.entity;
    const ordE = ev?.payload?.order?.entity;
    const rzpOrderId = String(pay?.order_id ?? ev?.payload?.order?.entity?.id ?? "");
    if (!rzpOrderId || !/^(payment\.captured|order\.paid|payment\.failed)$/.test(type)) return json({ ok: true, ignored: true });
    // one platform-wide webhook URL: the order (globally unique gateway id) tells us the tenant
    const row = await c.svc.db.first<any>("SELECT id, tenant_id, total, status, payment_status FROM orders WHERE rzp_order_id = ?", rzpOrderId);
    if (!row) return json({ ok: true, ignored: true });
    const tenant = await tenantById(c.svc, row.tenant_id);
    if (!tenant) return json({ ok: true, ignored: true });
    if (type === "payment.failed") { await markPaymentFailed(c.svc, tenant, row.id, "razorpay", String(pay?.error_description ?? "Payment failed").slice(0, 200)); return json({ ok: true }); }
    const paymentId = String(pay?.id ?? ev?.payload?.order?.entity?.id ?? rzpOrderId);
    // never mark an order paid without an amount that matches the order total (payment entity, else the order entity)
    const paidMinor = pay?.amount ?? ordE?.amount_paid ?? ordE?.amount;
    if (paidMinor == null || Number(paidMinor) !== Math.round(Number(row.total) * 100)) {
      await logOrderEvent(c.svc, tenant.id, row.id, "payment", "razorpay", { note: `Ignored ${type}: amount mismatch (${paidMinor == null ? "missing" : Number(paidMinor)} vs ${Math.round(Number(row.total) * 100)})` });
      return json({ ok: true, ignored: "amount_mismatch" });
    }
    await markPaid(c.svc, tenant, row.id, { ref: paymentId, actor: "razorpay", rzpPaymentId: pay?.id ? String(pay.id) : undefined });
    return json({ ok: true });
  }, { noTenant: true, noCsrf: true, rate: { limit: 300, windowSec: 60, name: "rzp-webhook" }, maxBody: 256 * 1024 });

  /* ------------------------------ order modes: chat / UPI / link / owner's own gateway ------------------------------ */
  // Public, tenant scoped, rate limited. The storefront treats any failure here as non-fatal (the chat message / payment still goes ahead).
  r.post("/api/orders/chat", async (c) => {
    const b = await bodyZ(c, ChatOrderSchema, 8 * 1024);
    await rateLimit(c.svc, "chat-order-tenant", c.tenant.id, 300, 3600);
    await assertShopOpen(c.svc, c.tenant); assertRealCatalogue(c);
    const res = await placeChatOrder(c.svc, c.tenant, b);
    return ok({ ref: b.ref, orderNumber: res.order.number, token: res.token, total: res.order.total, currency: res.order.currency }, res.replay ? 200 : 201, res.replay ? { "idempotent-replay": "true" } : {});
  }, { rate: { limit: 10, windowSec: 60, name: "chat-order" }, maxBody: 8 * 1024 });

  r.post("/api/orders/own-payment", async (c) => {
    const b = await bodyZ(c, OwnPaymentOrderSchema, 8 * 1024);
    await rateLimit(c.svc, "own-payment-tenant", c.tenant.id, 300, 3600);
    await assertShopOpen(c.svc, c.tenant); assertRealCatalogue(c);
    const res = await placeOwnPaymentOrder(c.svc, c.tenant, b, { origin: c.header("origin"), requestOrigin: c.url.origin });
    const o = res.own;
    const common = { ref: b.ref, orderNumber: res.order.number, token: res.token, total: res.order.total, currency: res.order.currency, provider: o?.provider };
    const payment = o?.provider === "stripe" ? { url: o.url, sessionId: o.gatewayOrderId } : { keyId: res.keyId, razorpayOrderId: o?.gatewayOrderId, amount: o?.amount };
    return ok({ ...common, ...payment }, res.replay ? 200 : 201, res.replay ? { "idempotent-replay": "true" } : {});
  }, { rate: { limit: 10, windowSec: 60, name: "own-payment" }, maxBody: 8 * 1024 });

  r.post("/api/orders/own-payment/verify", async (c) => {
    const b = await bodyZ(c, z.object({
      ref: z.string().trim().min(4).max(80),
      razorpay_order_id: z.string().trim().regex(/^order_[A-Za-z0-9]{3,40}$/, "razorpay_order_id is missing or invalid"),
      razorpay_payment_id: z.string().trim().regex(/^pay_[A-Za-z0-9]{6,40}$/, "razorpay_payment_id is missing or invalid"),
      razorpay_signature: z.string().trim().regex(/^[A-Fa-f0-9]{64}$/, "razorpay_signature is missing or invalid"),
    }), 4096);
    return ok(await verifyOwnRazorpayPayment(c.svc, c.tenant, b), 200, NO_STORE);
  }, { rate: { limit: 20, windowSec: 60, name: "own-payment-verify" }, maxBody: 4096 });

  // The owner configures this URL in their own Razorpay / Stripe dashboard. Authenticated by the owner's webhook secret, not by a session.
  r.post("/webhooks/tenant-payments/:tenantId/:provider", async (c) => {
    const provider = c.params.provider;
    const tenant = isGateway(provider) ? await tenantById(c.svc, c.params.tenantId) : null;
    if (!tenant || !isGateway(provider)) throw notFound("not_found", "Not found");
    const raw = await c.text(256 * 1024);
    return json(await handleTenantPaymentWebhook(c.svc, tenant, provider, raw, { razorpay: c.header("x-razorpay-signature"), stripe: c.header("stripe-signature") }), 200, NO_STORE);
  }, { noTenant: true, noCsrf: true, rate: { limit: 300, windowSec: 60, name: "tenant-pay-webhook" }, maxBody: 256 * 1024 });
}
