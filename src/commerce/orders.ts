/** Orders in the platform DB: rows <-> Order/PublicOrder, tokens, lookup, status machine, payment marking, stats. PII lives in `data_json`; only admin + token holders read it. */
import type { Order, OrderStatus, PublicOrder } from "../contract/index.js";
import type { Services } from "../services.js";
import { background, emit } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { conflict, notFound } from "../http/errors.js";
import { hmacB64, randomId, safeEqual } from "../crypto/index.js";
import { secretKey } from "../auth/guard.js";
import { getCatalog } from "../catalog/service.js";
import { mirrorStatus } from "../sources/index.js";
import { afterMoves, insertMoves, type StockMove } from "./stock.js";
import { clampInt, escapeLike, normEmail, normOrderNumber, normPhone, nowIso } from "./util.js";
import "./events.js"; // registers the SSE bridge

export const ORDER_COLUMNS = "id, tenant_id, number, user_id, email, phone, status, payment_status, payment_ref, payment_method, total, data_json, mirrored, created_at, updated_at, rzp_order_id";

/** Validated status flow. cancelled/refunded are terminal. */
export const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ["paid", "processing", "cancelled"],
  paid: ["processing", "cancelled", "refunded"],
  processing: ["shipped", "cancelled", "refunded"],
  shipped: ["delivered", "cancelled"],
  delivered: ["refunded"],
  cancelled: [],
  refunded: [],
};

/**
 * Orders confirmed by the owner outside the platform (chat / UPI / payment link / the owner's own gateway) have no hosted
 * payment or fulfilment flow: the owner may move them forward by hand, skipping steps. Contract PaymentMethod is unchanged
 * (the DB column is free text); these values are written by src/commerce/chatOrders.ts only.
 */
export const OWNER_MANAGED_METHODS: ReadonlySet<string> = new Set(["chat", "upi", "link", "own_razorpay", "own_stripe"]);
export const OWNER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ["paid", "processing", "shipped", "delivered", "cancelled"],
  paid: ["processing", "shipped", "delivered", "cancelled", "refunded"],
  processing: ["shipped", "delivered", "cancelled", "refunded"],
  shipped: ["delivered", "cancelled"],
  delivered: ["refunded"],
  cancelled: [],
  refunded: [],
};
export const transitionsFor = (status: OrderStatus, method: string): OrderStatus[] => ((OWNER_MANAGED_METHODS.has(method) ? OWNER_TRANSITIONS : TRANSITIONS)[status] ?? []);

/* ------------------------------ mapping ------------------------------ */
export function toPublicOrder(o: Order): PublicOrder {
  const { fullName, city, state, pincode, country } = o.address;
  return { ...o, address: { fullName, city, state, pincode, country } };
}
export function rowToOrder(r: any): Order {
  const o = JSON.parse(r.data_json) as Order;
  o.id = r.id; o.number = r.number;
  o.status = r.status; o.paymentStatus = r.payment_status; o.updatedAt = r.updated_at;
  if (r.payment_ref) o.paymentRef = r.payment_ref; else delete o.paymentRef;
  return o;
}

/* ------------------------------ order token (HMAC) ------------------------------ */
/** Deterministic, tenant-bound capability: HMAC(secret, tenant:order). Handed to the buyer by checkout/lookup; never stored. */
export async function orderToken(svc: Services, tenantId: string, orderId: string): Promise<string> {
  return hmacB64(secretKey(svc), `looq-order-token:v1:${tenantId}:${orderId}`);
}
export async function verifyOrderToken(svc: Services, tenantId: string, orderId: string, token: string | null | undefined): Promise<boolean> {
  if (!token || token.length > 200) return false;
  return safeEqual(await orderToken(svc, tenantId, orderId), token);
}

/* ------------------------------ reads ------------------------------ */
export async function getOrderRow(svc: Services, tenantId: string, idOrNumber: string): Promise<any | null> {
  return svc.db.first(`SELECT ${ORDER_COLUMNS} FROM orders WHERE tenant_id = ? AND (id = ? OR number = ?) LIMIT 1`, tenantId, idOrNumber, normOrderNumber(idOrNumber));
}
export async function getOrder(svc: Services, tenant: Tenant, idOrNumber: string): Promise<Order | null> {
  const r = await getOrderRow(svc, tenant.id, idOrNumber);
  return r ? rowToOrder(r) : null;
}
export async function listOrders(svc: Services, tenant: Tenant, o: { status?: OrderStatus; limit?: number; offset?: number; since?: string; q?: string; userId?: string }): Promise<{ items: Order[]; total: number }> {
  const where = ["tenant_id = ?"]; const args: unknown[] = [tenant.id];
  if (o.status) { where.push("status = ?"); args.push(o.status); }
  if (o.since) { where.push("created_at >= ?"); args.push(o.since); }
  if (o.userId) { where.push("user_id = ?"); args.push(o.userId); }
  const q = o.q?.trim().slice(0, 80);
  if (q) {
    const ors = ["number = ?", "idempotency_key = ?"]; const qa: unknown[] = [normOrderNumber(q), `chat:${q}`]; // chat orders can be found by the ref the shopper's message carries
    if (q.includes("@")) { ors.push("email LIKE ? ESCAPE '\\'"); qa.push(`${escapeLike(normEmail(q))}%`); }
    const digits = q.replace(/\D+/g, "");
    if (digits.length >= 4) { ors.push("phone LIKE ? ESCAPE '\\'"); qa.push(`${digits}%`); }
    where.push(`(${ors.join(" OR ")})`); args.push(...qa);
  }
  const limit = clampInt(o.limit, 1, 200, 25), offset = clampInt(o.offset, 0, 1_000_000, 0);
  const rows = await svc.db.all(`SELECT ${ORDER_COLUMNS} FROM orders WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
  const total = await svc.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM orders WHERE ${where.join(" AND ")}`, ...args);
  return { items: rows.map(rowToOrder), total: total?.n ?? rows.length };
}

export interface OrderEventRow { id: number; kind: string; from: string | null; to: string | null; actor: string; note: string | null; at: string }
export async function orderEvents(svc: Services, tenant: Tenant, orderId: string): Promise<OrderEventRow[]> {
  const rows = await svc.db.all<any>("SELECT id, kind, from_status, to_status, actor, note, created_at FROM order_events WHERE tenant_id = ? AND order_id = ? ORDER BY id LIMIT 200", tenant.id, orderId);
  return rows.map((r) => ({ id: r.id, kind: r.kind, from: r.from_status, to: r.to_status, actor: r.actor, note: r.note, at: r.created_at }));
}
export async function logOrderEvent(svc: Services, tenantId: string, orderId: string, kind: string, actor: string, o: { from?: string; to?: string; note?: string } = {}): Promise<void> {
  await svc.db.run("INSERT INTO order_events (tenant_id, order_id, kind, from_status, to_status, actor, note, created_at) VALUES (?,?,?,?,?,?,?,?)",
    tenantId, orderId, kind, o.from ?? null, o.to ?? null, actor.slice(0, 120), o.note?.slice(0, 300) ?? null, nowIso());
}

/** Public lookup: order number + the email OR phone used at checkout. Same answer (null) for "no such order" and "wrong contact"; constant-time compare. */
export async function lookupOrder(svc: Services, tenant: Tenant, orderNumber: string, contact: string): Promise<Order | null> {
  const r = await svc.db.first<any>(`SELECT ${ORDER_COLUMNS} FROM orders WHERE tenant_id = ? AND number = ?`, tenant.id, normOrderNumber(orderNumber));
  const c = contact.trim();
  const asEmail = normEmail(c), asPhone = normPhone(c);
  const wantEmail = c.includes("@");
  // always compare against something so timing doesn't reveal whether the order exists
  const storedEmail = r?.email ?? "\u0000none";
  const storedPhone = r?.phone ?? "\u0000none";
  const emailOk = safeEqual(wantEmail ? asEmail : "\u0001", storedEmail);
  const phoneOk = safeEqual(!wantEmail && asPhone.length >= 6 ? asPhone : "\u0001", storedPhone);
  return r && (emailOk || phoneOk) ? rowToOrder(r) : null;
}

export async function findByIdempotency(svc: Services, tenantId: string, key: string): Promise<{ order: Order; requestHash: string | null } | null> {
  const r = await svc.db.first<any>(`SELECT ${ORDER_COLUMNS}, request_hash FROM orders WHERE tenant_id = ? AND idempotency_key = ?`, tenantId, key);
  return r ? { order: rowToOrder(r), requestHash: r.request_hash } : null;
}

/* ------------------------------ status machine ------------------------------ */
async function restock(svc: Services, tenant: Tenant, orderId: string, actor: string): Promise<void> {
  const rows = await svc.db.all<{ variant_key: string; product_id: string | null; variant_id: string | null; s: number }>(
    "SELECT variant_key, product_id, variant_id, SUM(delta) AS s FROM stock_adjustments WHERE tenant_id = ? AND order_id = ? GROUP BY variant_key, product_id, variant_id", tenant.id, orderId);
  const back = rows.filter((r) => Number(r.s) < 0);
  if (!back.length) return;
  const snap = await getCatalog(svc, tenant);
  const moves: StockMove[] = [];
  const at = nowIso();
  for (const r of back) {
    const product = r.product_id ? snap.index.get(r.product_id) : undefined;
    const variant = product?.variants.find((v) => v.id === r.variant_id);
    if (product && variant) moves.push({ product, variant, delta: -Number(r.s), reason: "order_cancelled", orderId, actor });
    else await svc.db.run("INSERT INTO stock_adjustments (tenant_id, variant_key, delta, reason, order_id, created_at, product_id, variant_id, actor) VALUES (?,?,?,?,?,?,?,?,?)",
      tenant.id, r.variant_key, -Number(r.s), "order_cancelled", orderId, at, r.product_id, r.variant_id, actor);
  }
  if (moves.length) { await insertMoves(svc, tenant.id, moves); afterMoves(svc, tenant, snap, moves); }
}

export async function updateOrderStatus(svc: Services, tenant: Tenant, id: string, status: OrderStatus, actor: string): Promise<Order> {
  const row = await getOrderRow(svc, tenant.id, id);
  if (!row) throw notFound("order_not_found", "No such order");
  const from = row.status as OrderStatus;
  if (from === status) return rowToOrder(row);
  const allowed = transitionsFor(from, row.payment_method);
  if (!allowed.includes(status)) throw conflict("invalid_transition", `An order that is ${from} can't be moved to ${status}`, { from, to: status, allowed });
  let pay = row.payment_status as string;
  if (status === "paid") pay = "paid";
  else if (status === "delivered" && row.payment_method === "cod" && pay === "unpaid") pay = "paid"; // cash collected on delivery
  else if (status === "refunded" && pay === "paid") pay = "refunded";
  const now = nowIso();
  const r = await svc.db.run("UPDATE orders SET status = ?, payment_status = ?, updated_at = ? WHERE tenant_id = ? AND id = ? AND status = ?", status, pay, now, tenant.id, row.id, from);
  if (r.changes !== 1) throw conflict("order_changed", "This order was just changed by someone else. Reload and try again.");
  await logOrderEvent(svc, tenant.id, row.id, "status_changed", actor, { from, to: status });
  if (pay !== row.payment_status) await logOrderEvent(svc, tenant.id, row.id, "payment", actor, { from: row.payment_status, to: pay, note: "payment status follows the order status" });
  if (status === "cancelled") await restock(svc, tenant, row.id, actor);
  emit(svc, { type: "order.status_changed", tenantId: tenant.id, orderId: row.id, from, to: status });
  // The owner explicitly confirming "paid" (e.g. a UPI / chat order) is a real payment confirmation: emit it once.
  if (status === "paid" && row.payment_status === "unpaid" && pay === "paid") emit(svc, { type: "payment.received", tenantId: tenant.id, orderId: row.id });
  background(svc, "mirror-status", mirrorStatus(svc, tenant, row.id, status));
  return rowToOrder({ ...row, status, payment_status: pay, updated_at: now });
}

/** Records a confirmed payment (gateway webhook / verified signature / mock charge path). Idempotent: emits payment.received once. */
export async function markPaid(svc: Services, tenant: Tenant, orderId: string, o: { ref: string; actor: string; rzpPaymentId?: string }): Promise<{ order: Order; changed: boolean } | null> {
  const row = await getOrderRow(svc, tenant.id, orderId);
  if (!row) return null;
  if (row.payment_status === "paid" || row.payment_status === "refunded") return { order: rowToOrder(row), changed: false };
  const from = row.status as OrderStatus;
  const next: OrderStatus = from === "pending" ? "paid" : from;
  const now = nowIso();
  const r = await svc.db.run(
    "UPDATE orders SET payment_status = 'paid', status = ?, payment_ref = ?, rzp_payment_id = COALESCE(?, rzp_payment_id), updated_at = ? WHERE tenant_id = ? AND id = ? AND payment_status NOT IN ('paid','refunded') AND status = ?",
    next, o.ref, o.rzpPaymentId ?? null, now, tenant.id, row.id, from);
  if (r.changes !== 1) return { order: rowToOrder((await getOrderRow(svc, tenant.id, row.id)) ?? row), changed: false };
  const cancelled = from === "cancelled" || from === "refunded";
  await logOrderEvent(svc, tenant.id, row.id, "payment", o.actor, { from: "unpaid", to: "paid", note: cancelled ? "Payment arrived after the order was closed: refund it manually" : undefined });
  emit(svc, { type: "payment.received", tenantId: tenant.id, orderId: row.id });
  if (next !== from) {
    await logOrderEvent(svc, tenant.id, row.id, "status_changed", o.actor, { from, to: next });
    emit(svc, { type: "order.status_changed", tenantId: tenant.id, orderId: row.id, from, to: next });
    background(svc, "mirror-status", mirrorStatus(svc, tenant, row.id, next));
  }
  return { order: rowToOrder({ ...row, status: next, payment_status: "paid", payment_ref: o.ref, updated_at: now }), changed: true };
}
export async function markPaymentFailed(svc: Services, tenant: Tenant, orderId: string, actor: string, note: string): Promise<void> {
  const r = await svc.db.run("UPDATE orders SET payment_status = 'failed', updated_at = ? WHERE tenant_id = ? AND id = ? AND payment_status = 'unpaid'", nowIso(), tenant.id, orderId);
  if (r.changes === 1) await logOrderEvent(svc, tenant.id, orderId, "payment", actor, { from: "unpaid", to: "failed", note });
}

/* ------------------------------ stats ------------------------------ */
export async function orderStats(svc: Services, tenant: Tenant, o: { sinceDays: number }): Promise<{ orders: number; revenue: number; pending: number; byDay: { day: string; orders: number; revenue: number }[] }> {
  const days = clampInt(o.sinceDays, 1, 36_500, 30);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const t = await svc.db.first<{ n: number; rev: number; pend: number }>(
    `SELECT COUNT(*) AS n,
            COALESCE(SUM(CASE WHEN status NOT IN ('cancelled','refunded') THEN total ELSE 0 END), 0) AS rev,
            COALESCE(SUM(CASE WHEN status IN ('pending','paid') THEN 1 ELSE 0 END), 0) AS pend
     FROM orders WHERE tenant_id = ? AND created_at >= ?`, tenant.id, since);
  const rows = await svc.db.all<{ day: string; n: number; rev: number }>(
    `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n, COALESCE(SUM(total), 0) AS rev FROM orders
     WHERE tenant_id = ? AND created_at >= ? AND status NOT IN ('cancelled','refunded') GROUP BY day ORDER BY day`, tenant.id, since);
  const map = new Map(rows.map((r) => [r.day, r]));
  let byDay: { day: string; orders: number; revenue: number }[];
  if (days <= 90) {
    byDay = [];
    for (let i = days - 1; i >= 0; i--) {
      const day = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      const r = map.get(day);
      byDay.push({ day, orders: r?.n ?? 0, revenue: Math.round((r?.rev ?? 0) * 100) / 100 });
    }
  } else byDay = rows.map((r) => ({ day: r.day, orders: r.n, revenue: Math.round(r.rev * 100) / 100 }));
  return { orders: t?.n ?? 0, revenue: Math.round((t?.rev ?? 0) * 100) / 100, pending: t?.pend ?? 0, byDay };
}

export const newOrderId = () => randomId("ord");
