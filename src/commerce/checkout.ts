/** Checkout: re-prices from the catalogue, validates stock, charges (mock) / creates the gateway order (Razorpay), persists the order and fans out side effects. */
import { z } from "zod";
import type { Address, CartLine, Order, OrderLine, PaymentMethod } from "../contract/index.js";
import { formatMoney, round2 } from "../contract/index.js";
import type { Services } from "../services.js";
import { background, emit } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { HttpError, conflict, unavailable } from "../http/errors.js";
import { getCatalog, paymentMethodsFor } from "../catalog/service.js";
import { mirrorOrder } from "../sources/index.js";
import { sendMail, type MailMessage } from "../mail/index.js";
import { orderConfirmationMail } from "../mail/templates.js";
import { appBase } from "../auth/users.js";
import { serialize } from "../sources/types.js";
import { cleanText, emailSchema } from "../auth/validate.js";
import { codFeeFor, priceCart, shippingFor } from "./cart.js";
import { CardSchema, chargeMock, createRazorpayOrder, razorpayConfigured, type Card } from "./payments.js";
import { findByIdempotency, logOrderEvent, orderToken, newOrderId } from "./orders.js";
import { afterMoves, takeStock, type StockMove } from "./stock.js";
import { normEmail, normPhone, nowIso, plain } from "./util.js";

/* ------------------------------ input ------------------------------ */
const field = (min: number, max: number, msg: string) => z.string({ required_error: msg }).max(max * 3, `At most ${max} characters`).transform(plain).pipe(z.string().min(min, msg).max(max, `At most ${max} characters`));
export const AddressSchema = z.object({
  fullName: field(1, 100, "Enter your full name"),
  phone: z.string({ required_error: "Enter a phone number" }).max(40).transform(cleanText).pipe(z.string().regex(/^\+?[0-9][0-9 ()\-]{5,19}$/, "Enter a valid phone number")),
  email: z.union([z.literal(""), emailSchema]).optional(),
  line1: field(1, 200, "Enter the street address"),
  line2: z.string().max(600).transform(plain).pipe(z.string().max(200)).optional(),
  city: field(1, 80, "Enter the city"),
  state: field(1, 80, "Enter the state"),
  pincode: z.string({ required_error: "Enter the PIN code" }).trim().max(12),
  country: z.string().max(60).transform(plain).pipe(z.string().min(2).max(60)).default("IN"),
}).superRefine((a, ctx) => {
  const india = /^(in|india)$/i.test(a.country);
  if (india ? !/^[1-9]\d{5}$/.test(a.pincode) : !/^[A-Za-z0-9][A-Za-z0-9 -]{2,9}$/.test(a.pincode)) ctx.addIssue({ code: "custom", path: ["pincode"], message: india ? "Enter a valid 6-digit PIN code" : "Enter a valid postal code" });
});
export const CheckoutSchema = z.object({
  address: AddressSchema,
  delivery: z.enum(["standard", "express"]).default("standard"),
  paymentMethod: z.enum(["cod", "mock", "card", "razorpay"], { errorMap: () => ({ message: "Choose a payment method" }) }),
  card: CardSchema.optional(),
  actor: z.enum(["user", "ai"]).optional(),
});
export type CheckoutInput = z.output<typeof CheckoutSchema>;

export interface RazorpayPayment { provider: "razorpay"; keyId: string; razorpayOrderId: string; amount: number; currency: string }
export interface PlaceResult { order: Order; token: string; replay: boolean; payment?: RazorpayPayment }

/** Stable fingerprint of what the buyer asked for (never includes the card). */
export function requestFingerprint(i: CheckoutInput): string {
  const a = i.address;
  return JSON.stringify([a.fullName, a.phone, normEmail(a.email), a.line1, a.line2 ?? "", a.city, a.state, a.pincode, a.country, i.delivery, i.paymentMethod === "card" ? "mock" : i.paymentMethod]);
}

/* ------------------------------ create ------------------------------ */
export async function nextNumber(svc: Services, tenantId: string): Promise<string> {
  const r = await svc.db.first<{ next: number }>("INSERT INTO order_counters (tenant_id, next) VALUES (?, 1001) ON CONFLICT(tenant_id) DO UPDATE SET next = next + 1 RETURNING next", tenantId);
  return `LQ-${r!.next}`;
}
export const isUnique = (e: unknown) => /UNIQUE|constraint/i.test(e instanceof Error ? e.message : String(e));

export async function placeOrder(svc: Services, tenant: Tenant, o: {
  lines: CartLine[]; input: CheckoutInput; userId?: string | null; idempotencyKey?: string | null; requestHash: string; actor: string;
}): Promise<PlaceResult> {
  return serialize(`checkout:${tenant.id}`, () => doPlace(svc, tenant, o));
}

async function doPlace(svc: Services, tenant: Tenant, o: { lines: CartLine[]; input: CheckoutInput; userId?: string | null; idempotencyKey?: string | null; requestHash: string; actor: string }): Promise<PlaceResult> {
  const { input } = o;
  if (o.idempotencyKey) { // a parallel duplicate that queued behind the first submit: answer with the first order
    const ex = await findByIdempotency(svc, tenant.id, o.idempotencyKey);
    if (ex) {
      if (ex.requestHash !== o.requestHash) throw new HttpError(422, "idempotency_key_reused", "This Idempotency-Key was already used for a different checkout");
      return { order: ex.order, token: await orderToken(svc, tenant.id, ex.order.id), replay: true };
    }
  }
  const method: PaymentMethod = input.paymentMethod === "card" ? "mock" : input.paymentMethod;
  const snap = await getCatalog(svc, tenant);
  if (!snap.live || !snap.canWriteOrders) throw conflict("checkout_disabled", snap.checkoutDisabledReason ?? "Checkout is unavailable right now");
  if (method === "razorpay") { if (!razorpayConfigured(svc)) throw unavailable("payment_not_configured", "Razorpay is not configured for this store"); }
  else if (!paymentMethodsFor(svc, tenant).includes(method)) throw new HttpError(422, "payment_method_unavailable", "That payment method isn't available for this store");

  const { cart, resolved, dropped, allAvailable } = priceCart(snap, tenant, o.lines, "");
  if (!o.lines.length) throw new HttpError(409, "cart_empty", "Your cart is empty");
  if (dropped || !allAvailable || resolved.length !== o.lines.length) {
    throw conflict("out_of_stock", "Some items are no longer available in the quantity you asked for. Review your cart.", {
      lines: cart.lines.filter((l) => !l.available).map((l) => ({ productId: l.productId, variantId: l.variantId, title: l.title, requested: l.qty, maxQty: l.maxQty })),
      removed: dropped,
    });
  }
  // aggregate per variant (defence in depth: carts merge lines, but never trust it)
  const need = new Map<string, number>();
  for (const r of resolved) if (r.variant.stock !== null) need.set(`${r.product.id}:${r.variant.id}`, (need.get(`${r.product.id}:${r.variant.id}`) ?? 0) + r.qty);
  for (const r of resolved) if (r.variant.stock !== null && (need.get(`${r.product.id}:${r.variant.id}`) ?? 0) > r.variant.stock) throw conflict("out_of_stock", `Only ${r.variant.stock} left of ${r.product.title}`, { lines: [{ productId: r.product.id, variantId: r.variant.id, title: r.product.title, requested: need.get(`${r.product.id}:${r.variant.id}`), maxQty: r.variant.stock }] });

  const subtotal = cart.subtotal;
  const shipping = round2(shippingFor(tenant, subtotal, input.delivery) + (method === "cod" ? codFeeFor(tenant) : 0));
  const total = round2(subtotal + shipping);

  // payment
  let paymentStatus: Order["paymentStatus"] = "unpaid", status: Order["status"] = "pending", paymentRef: string | undefined, last4: string | undefined;
  if (method === "mock") {
    if (!input.card) throw new HttpError(422, "validation_failed", "Card details are required", { fieldErrors: { card: ["Enter your card details"] }, formErrors: [] });
    const res = chargeMock(input.card as Card);
    if (!res.ok) throw new HttpError(402, "payment_failed", res.message, { reason: res.code });
    paymentStatus = "paid"; status = "paid"; paymentRef = res.ref; last4 = res.last4;
  }

  const number = await nextNumber(svc, tenant.id);
  const now = nowIso();
  const id = newOrderId();
  let rzp: { id: string; amount: number; currency: string } | undefined;
  if (method === "razorpay") {
    rzp = await createRazorpayOrder(svc, { amountMinor: Math.round(total * 100), currency: tenant.config.currency, receipt: number, notes: { tenant: tenant.slug, order: number } });
    paymentRef = rzp.id;
  }

  const a = input.address;
  const address: Address = { fullName: a.fullName, phone: a.phone, ...(a.email ? { email: normEmail(a.email) } : {}), line1: a.line1, ...(a.line2 ? { line2: a.line2 } : {}), city: a.city, state: a.state, pincode: a.pincode, country: a.country };
  const lines: OrderLine[] = resolved.map((r) => ({
    productId: r.product.id, variantId: r.variant.id, ...(r.variant.sku ? { sku: r.variant.sku } : {}), title: r.product.title,
    ...(r.product.variants.length > 1 ? { variantLabel: r.variant.label } : {}), ...((r.variant.image ?? r.product.images[0]) ? { image: r.variant.image ?? r.product.images[0] } : {}),
    qty: r.qty, unitPrice: round2(r.variant.price), lineTotal: round2(r.variant.price * r.qty),
  }));
  const order: Order = { id, number, status, lines, address, paymentMethod: method, paymentStatus, ...(paymentRef ? { paymentRef } : {}), subtotal, shipping, total, currency: tenant.config.currency, delivery: input.delivery, createdAt: now, updatedAt: now };

  try {
    await svc.db.run(
      `INSERT INTO orders (id, tenant_id, number, user_id, email, phone, status, payment_status, payment_ref, payment_method, idempotency_key, request_hash, data_json, total, rzp_order_id, mirrored, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
      id, tenant.id, number, o.userId ?? null, address.email ?? null, normPhone(a.phone), status, paymentStatus, paymentRef ?? null, method, o.idempotencyKey ?? null, o.requestHash, JSON.stringify(order), total, rzp?.id ?? null, now, now);
  } catch (e) {
    if (o.idempotencyKey && isUnique(e)) { // parallel duplicate submit: the first one won, answer with it
      const ex = await findByIdempotency(svc, tenant.id, o.idempotencyKey);
      if (ex) return { order: ex.order, token: await orderToken(svc, tenant.id, ex.order.id), replay: true };
    }
    throw e;
  }

  const moves: StockMove[] = resolved.filter((r) => r.variant.stock !== null).map((r) => ({ product: r.product, variant: r.variant, delta: -r.qty, reason: "sale", orderId: id, actor: o.actor }));
  // The stock check above read a snapshot; between that read and here, another shopper may have taken the last one.
  // takeStock re-checks inside the INSERT, so exactly one of two racing orders can win.
  try {
    if (moves.length) {
      const took = await takeStock(svc, tenant.id, moves, snap.baseStock);
      if (!took.ok) {
        const { product, variant } = took.move;
        throw conflict("out_of_stock", `${product.title} sold out while you were checking out`, {
          lines: [{ productId: product.id, variantId: variant.id, title: product.title, requested: -took.move.delta, maxQty: 0 }],
        });
      }
    }
  } catch (e) {
    await svc.db.run("DELETE FROM orders WHERE tenant_id = ? AND id = ?", tenant.id, id).catch(() => {});
    throw e;
  }
  // order_items: 9 rows (90 bound params) per statement, D1 allows at most 100
  for (let i = 0; i < lines.length; i += 9) {
    const chunk = lines.slice(i, i + 9);
    await svc.db.run(`INSERT INTO order_items (tenant_id, order_id, product_id, variant_id, sku, title, variant_label, qty, unit_price, line_total) VALUES ${chunk.map(() => "(?,?,?,?,?,?,?,?,?,?)").join(",")}`,
      ...chunk.flatMap((l) => [tenant.id, id, l.productId, l.variantId, l.sku ?? null, l.title, l.variantLabel ?? null, l.qty, l.unitPrice, l.lineTotal])).catch((e) => console.error("[order_items]", e instanceof Error ? e.message : e));
  }
  await logOrderEvent(svc, tenant.id, id, "created", o.actor, { to: status, note: `${method}${last4 ? ` •••• ${last4}` : ""}` }).catch(() => {});

  // side effects (never fail the checkout)
  afterMoves(svc, tenant, snap, moves);
  emit(svc, { type: "order.created", tenantId: tenant.id, orderId: id });
  if (paymentStatus === "paid") emit(svc, { type: "payment.received", tenantId: tenant.id, orderId: id });
  background(svc, "mirror-order", mirrorOrder(svc, tenant, order).then((ok) => ok ? svc.db.run("UPDATE orders SET mirrored = 1 WHERE tenant_id = ? AND id = ?", tenant.id, id) : undefined));
  if (address.email) background(svc, "order-mail", sendMail(svc, confirmationMail(svc, tenant, order, address.email)));

  const token = await orderToken(svc, tenant.id, id);
  return {
    order, token, replay: false,
    ...(rzp ? { payment: { provider: "razorpay" as const, keyId: svc.env.RAZORPAY_KEY_ID!, razorpayOrderId: rzp.id, amount: rzp.amount, currency: rzp.currency } } : {}),
  };
}

function confirmationMail(svc: Services, tenant: Tenant, o: Order, to: string): MailMessage {
  const money = (v: number) => formatMoney(v, o.currency);
  const shop = appBase(svc, tenant, "storefront");
  const m = orderConfirmationMail({
    store: tenant.name, to, customerName: o.address.fullName, number: o.number,
    lines: o.lines.map((l) => ({ qty: l.qty, title: l.title, variant: l.variantLabel || undefined, total: money(l.lineTotal) })),
    shipping: o.shipping > 0 ? money(o.shipping) : "Free", total: money(o.total),
    payment: o.paymentMethod === "cod" ? "Cash on delivery" : o.paymentStatus === "paid" ? "Paid" : "Payment pending",
    trackUrl: shop ? `${shop}/track` : undefined,
  });
  return { ...m, fromName: tenant.name };
}
