/**
 * Order modes: orders the shopper places by chat (WhatsApp / Telegram), by UPI / payment link, or through the owner's own gateway.
 * looq only RECORDS these (so the owner sees them in admin + Telegram); it never handles the money.
 *  - prices and availability are recomputed from the catalogue snapshot, client totals are ignored;
 *  - stock is NOT reserved (the shopper may never actually send the message, or pay): the owner confirms by marking the order paid/processing;
 *  - idempotent on `ref` (the client generated order ref); a replay is only answered when the request body is identical (the response carries the order token);
 *  - status stays `pending` (contract OrderStatus) with payment `unpaid`: "awaiting payment" = pending + unpaid + an owner-managed payment method.
 */
import { z } from "zod";
import type { Address, CartLine, Order, OrderLine, PaymentMethod, StorefrontConfig } from "../contract/index.js";
import { round2 } from "../contract/index.js";
import type { Services } from "../services.js";
import { background, emit } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { HttpError, conflict } from "../http/errors.js";
import { getCatalog } from "../catalog/service.js";
import { mirrorOrder } from "../sources/index.js";
import { serialize } from "../sources/types.js";
import { sha256Hex } from "../crypto/index.js";
import { appBase } from "../auth/users.js";
import { originAllowed } from "../http/cors.js";
import { MAX_CART_LINES, MAX_QTY_PER_LINE, priceCart } from "./cart.js";
import { isUnique, nextNumber } from "./checkout.js";
import { createOwnRazorpayOrder, createOwnStripeSession, type GatewayOrder } from "./ownPayment.js";
import { findByIdempotency, logOrderEvent, newOrderId, orderToken } from "./orders.js";
import { UPI_RE, getStorefront, isMedusaTenant } from "./storefrontConfig.js";
import { normPhone, nowIso, plain, isHttpsUrl } from "./util.js";

export type OwnerMethod = "chat" | "upi" | "link" | "own_razorpay" | "own_stripe";
export type ChatChannel = "whatsapp" | "telegram" | "upi" | "link";

/* ------------------------------ input ------------------------------ */
const Id = z.string().trim().min(1).max(200);
const text = (max: number) => z.string().max(max * 3).transform(plain).pipe(z.string().max(max, `At most ${max} characters`));
const Ref = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{5,39}$/, "ref: 6-40 letters, digits, - or _");
const Items = z.array(z.object({
  handle: Id.optional(), productId: Id.optional(), variantId: Id.optional(),
  qty: z.number().int().min(1).max(MAX_QTY_PER_LINE),
}).refine((i) => !!(i.productId || i.handle), "Each item needs a handle or productId")).min(1, "Your cart is empty").max(30, "At most 30 different items");
const Customer = z.object({
  name: text(100).optional(),
  phone: z.string().max(60).transform(plain).pipe(z.string().regex(/^(|\+?[0-9][0-9 ()\-]{5,19})$/, "Enter a valid phone number")).optional(),
  address: text(400).optional(),
  note: text(500).optional(),
}).default({});
/** Unknown keys (the client's `total`, prices, …) are dropped by zod on purpose. */
export const ChatOrderSchema = z.object({ ref: Ref, items: Items, customer: Customer, channel: z.enum(["whatsapp", "telegram", "upi", "link"]) });
export const OwnPaymentOrderSchema = z.object({
  ref: Ref, items: Items, customer: Customer,
  successUrl: z.string().trim().max(600).optional(), cancelUrl: z.string().trim().max(600).optional(),
});
type OrderInput = { ref: string; items: z.output<typeof Items>; customer: z.output<typeof Customer> };

/* ------------------------------ which modes are on ------------------------------ */
function modeDisabled(msg: string): HttpError { return conflict("order_mode_disabled", msg); }
/** Throws 409 when the tenant has not enabled the way of ordering the request uses. */
export function assertChannelEnabled(tenant: Tenant, cfg: StorefrontConfig, channel: ChatChannel | "razorpay" | "stripe"): void {
  const { chat, ownPayment: op } = cfg.orderModes;
  if (isMedusaTenant(tenant)) throw modeDisabled("This store uses the platform checkout only");
  if (channel === "whatsapp" || channel === "telegram") {
    if (!chat.enabled || !chat[channel].enabled) throw modeDisabled(`Ordering by ${channel === "whatsapp" ? "WhatsApp" : "Telegram"} isn't turned on for this store`);
  } else if (!op.enabled || op.provider !== channel || (channel === "upi" && !UPI_RE.test(op.upiId)) || (channel === "link" && !isHttpsUrl(op.paymentLink))) {
    throw modeDisabled("That payment option isn't turned on for this store");
  }
}

/* ------------------------------ recording ------------------------------ */
interface Placed { order: Order; token: string; replay: boolean; own?: GatewayOrder & { amount?: number; currency?: string } }
interface Plan { method: OwnerMethod; channel: string; source: "chat" | "own-payment" }

const fingerprint = (plan: Plan, i: OrderInput) => JSON.stringify([plan.method, plan.channel, i.items.map((x) => [x.productId ?? "", x.handle ?? "", x.variantId ?? "", x.qty]), i.customer.name ?? "", i.customer.phone ?? "", i.customer.address ?? "", i.customer.note ?? ""]);

/** Resolves items to catalogue lines; client prices are never read. */
function toLines(snap: Awaited<ReturnType<typeof getCatalog>>, items: OrderInput["items"]): CartLine[] {
  const merged = new Map<string, CartLine>();
  for (const it of items) {
    const p = snap.live ? snap.index.get(it.productId ?? it.handle!) ?? (it.handle ? snap.index.get(it.handle) : undefined) : undefined;
    if (!p || p.status !== "active") throw conflict("item_unavailable", "One of the items isn't available any more", { item: it.handle ?? it.productId });
    const v = it.variantId ? p.variants.find((x) => x.id === it.variantId) : p.variants.length === 1 ? p.variants[0] : undefined;
    if (!v) throw new HttpError(422, "variant_required", it.variantId ? "That option isn't available" : `Choose an option for ${p.title}`, { item: it.handle ?? it.productId });
    const k = `${p.id}:${v.id}`;
    const ex = merged.get(k);
    if (ex) ex.qty += it.qty; else merged.set(k, { productId: p.id, variantId: v.id, qty: it.qty });
  }
  if (merged.size > MAX_CART_LINES) throw conflict("cart_full", `At most ${MAX_CART_LINES} different items`);
  return [...merged.values()];
}

async function replayOf(svc: Services, tenant: Tenant, ref: string, hash: string): Promise<Placed | null> {
  const ex = await findByIdempotency(svc, tenant.id, `chat:${ref}`);
  if (!ex) return null;
  // the order token is only handed back to someone who sends the very same order (a guessed ref alone gets nothing)
  if (ex.requestHash !== hash) throw new HttpError(409, "ref_conflict", "This order reference was already used for a different order");
  const own = (ex.order as Order & { own?: GatewayOrder & { amount?: number; currency?: string } }).own;
  return { order: ex.order, token: await orderToken(svc, tenant.id, ex.order.id), replay: true, own };
}

async function record(svc: Services, tenant: Tenant, input: OrderInput, plan: Plan, gateway?: (o: { id: string; number: string; total: number; currency: string }) => Promise<(GatewayOrder & { amount?: number; currency?: string }) | undefined>): Promise<Placed> {
  return serialize(`chat-order:${tenant.id}`, async () => {
    const hash = await sha256Hex(fingerprint(plan, input));
    const again = await replayOf(svc, tenant, input.ref, hash);
    if (again) return again;

    const snap = await getCatalog(svc, tenant);
    if (!snap.live) throw conflict("checkout_disabled", snap.checkoutDisabledReason ?? "The catalogue is unavailable right now");
    const lines = toLines(snap, input.items);
    const { cart, resolved, dropped, allAvailable } = priceCart(snap, tenant, lines, "");
    if (dropped || !allAvailable || resolved.length !== lines.length) {
      throw conflict("out_of_stock", "Some items are no longer available in the quantity you asked for.", { lines: cart.lines.filter((l) => !l.available).map((l) => ({ productId: l.productId, variantId: l.variantId, title: l.title, requested: l.qty, maxQty: l.maxQty })) });
    }
    const { subtotal, shipping, total, currency } = cart;

    const cfg = await getStorefront(svc, tenant);
    const collect = cfg.orderModes.chat.collect;
    const keep = (rule: string, v: string | undefined) => (rule === "off" ? "" : v ?? ""); // fields the owner turned off are not stored
    const c = input.customer;
    const name = keep(collect.name, c.name), phone = keep(collect.phone, c.phone), addr = keep(collect.address, c.address), note = keep(collect.note, c.note);

    const number = await nextNumber(svc, tenant.id);
    const id = newOrderId();
    const own = gateway ? await gateway({ id, number, total, currency }) : undefined; // may throw 503: nothing has been stored yet
    const now = nowIso();
    const orderLines: OrderLine[] = resolved.map((r) => ({
      productId: r.product.id, variantId: r.variant.id, ...(r.variant.sku ? { sku: r.variant.sku } : {}), title: r.product.title,
      ...(r.product.variants.length > 1 ? { variantLabel: r.variant.label } : {}), ...((r.variant.image ?? r.product.images[0]) ? { image: r.variant.image ?? r.product.images[0] } : {}),
      qty: r.qty, unitPrice: round2(r.variant.price), lineTotal: round2(r.variant.price * r.qty),
    }));
    const address: Address = { fullName: name || "Chat customer", phone, line1: addr, city: "", state: "", pincode: "", country: currency === "INR" ? "IN" : "" };
    // contract PaymentMethod is cod|mock|razorpay; owner-managed methods are stored as text (see orders.OWNER_MANAGED_METHODS)
    const base: Order = { id, number, status: "pending", lines: orderLines, address, paymentMethod: plan.method as unknown as PaymentMethod, paymentStatus: "unpaid", subtotal, shipping, total, currency, delivery: "standard", createdAt: now, updatedAt: now };
    const data = { ...base, ref: input.ref, source: plan.source, channel: plan.channel, ...(note ? { note } : {}), ...(own ? { own } : {}) };
    try {
      await svc.db.run(
        `INSERT INTO orders (id, tenant_id, number, user_id, email, phone, status, payment_status, payment_ref, payment_method, idempotency_key, request_hash, data_json, total, rzp_order_id, mirrored, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
        id, tenant.id, number, null, null, normPhone(phone) || null, "pending", "unpaid", null, plan.method, `chat:${input.ref}`, hash, JSON.stringify(data), total, null, now, now);
    } catch (e) {
      if (isUnique(e)) { const r = await replayOf(svc, tenant, input.ref, hash); if (r) return r; } // parallel duplicate (another isolate): the first one won
      throw e;
    }
    for (let i = 0; i < orderLines.length; i += 9) {
      const chunk = orderLines.slice(i, i + 9);
      await svc.db.run(`INSERT INTO order_items (tenant_id, order_id, product_id, variant_id, sku, title, variant_label, qty, unit_price, line_total) VALUES ${chunk.map(() => "(?,?,?,?,?,?,?,?,?,?)").join(",")}`,
        ...chunk.flatMap((l) => [tenant.id, id, l.productId, l.variantId, l.sku ?? null, l.title, l.variantLabel ?? null, l.qty, l.unitPrice, l.lineTotal])).catch((e) => console.error("[order_items]", e instanceof Error ? e.message : e));
    }
    await logOrderEvent(svc, tenant.id, id, "created", "customer", { to: "pending", note: `${plan.method} via ${plan.channel} (ref ${input.ref}); stock not reserved` }).catch(() => {});
    emit(svc, { type: "order.created", tenantId: tenant.id, orderId: id });
    background(svc, "mirror-order", mirrorOrder(svc, tenant, base).then((ok) => ok ? svc.db.run("UPDATE orders SET mirrored = 1 WHERE tenant_id = ? AND id = ?", tenant.id, id) : undefined));
    return { order: base, token: await orderToken(svc, tenant.id, id), replay: false, own };
  });
}

/** POST /api/orders/chat */
export async function placeChatOrder(svc: Services, tenant: Tenant, b: z.output<typeof ChatOrderSchema>): Promise<Placed & { channel: ChatChannel }> {
  assertChannelEnabled(tenant, await getStorefront(svc, tenant), b.channel);
  const method: OwnerMethod = b.channel === "upi" ? "upi" : b.channel === "link" ? "link" : "chat";
  return { ...(await record(svc, tenant, b, { method, channel: b.channel, source: "chat" })), channel: b.channel };
}

/** Where Stripe sends the shopper back: only the storefront's own origin (or the page's Origin header) is accepted, otherwise the store home. */
function returnUrl(svc: Services, tenant: Tenant, candidate: string | undefined, fallbackPath: string, origin: string | null, requestOrigin: string): string {
  const base = appBase(svc, tenant, "storefront", svc.env.BASE_DOMAIN ? `https://${tenant.slug}.${svc.env.BASE_DOMAIN}` : requestOrigin);
  const allowed = new Set<string>();
  try { allowed.add(new URL(base).origin); } catch { /* no base */ }
  // the Origin header is client-controlled: it is only honoured when it is one of the configured CORS origins (the store's own front ends)
  if (origin && originAllowed(svc.env, origin)) { try { const u = new URL(origin); if (u.protocol === "https:" || u.hostname === "localhost") allowed.add(u.origin); } catch { /* ignore */ } }
  if (candidate) { try { const u = new URL(candidate); if (allowed.has(u.origin) && (u.protocol === "https:" || u.hostname === "localhost") && !u.username) return u.toString(); } catch { /* fall through */ } }
  return `${base || requestOrigin}${fallbackPath}`;
}

/** POST /api/orders/own-payment: creates the order + the gateway order with the OWNER's keys. */
export async function placeOwnPaymentOrder(svc: Services, tenant: Tenant, b: z.output<typeof OwnPaymentOrderSchema>, env: { origin: string | null; requestOrigin: string }): Promise<Placed & { keyId?: string }> {
  const cfg = await getStorefront(svc, tenant);
  const { provider, publishableKey } = cfg.orderModes.ownPayment;
  if (provider !== "razorpay" && provider !== "stripe") throw modeDisabled("This store doesn't take card/UPI payments through its own payment provider");
  assertChannelEnabled(tenant, cfg, provider);
  if (!cfg.orderModes.ownPayment.secretConfigured) throw new HttpError(503, "payment_not_configured", `${provider === "stripe" ? "Stripe" : "Razorpay"} is not configured for this store yet`);
  const plan: Plan = { method: provider === "stripe" ? "own_stripe" : "own_razorpay", channel: provider, source: "own-payment" };
  const placed = await record(svc, tenant, b, plan, async (o) => {
    const amountMinor = Math.round(o.total * 100);
    if (provider === "razorpay") return createOwnRazorpayOrder(svc, tenant, { keyId: publishableKey, amountMinor, currency: o.currency, receipt: o.number, orderId: o.id });
    return createOwnStripeSession(svc, tenant, {
      amountMinor, currency: o.currency, number: o.number, orderId: o.id,
      successUrl: returnUrl(svc, tenant, b.successUrl, `/?order=${encodeURIComponent(o.number)}&payment=success`, env.origin, env.requestOrigin),
      cancelUrl: returnUrl(svc, tenant, b.cancelUrl, `/?order=${encodeURIComponent(o.number)}&payment=cancelled`, env.origin, env.requestOrigin),
    });
  });
  return { ...placed, keyId: provider === "razorpay" ? publishableKey : undefined };
}
