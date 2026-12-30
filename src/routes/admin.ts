/** Admin: ping, stats, orders, stock, sponsored flag, read-only product writes, subscribers, contact messages and the SSE event stream. */
import { z } from "zod";
import { ORDER_STATUSES, type OrderStatus } from "../contract/index.js";
import type { Ctx, Router } from "../http/router.js";
import { HttpError, conflict, forbidden, notFound, tooMany } from "../http/errors.js";
import { json } from "../http/respond.js";
import { getCatalog, sourceInfo } from "../catalog/service.js";
import { getOrder, listOrders, orderEvents, orderStats, updateOrderStatus } from "../commerce/orders.js";
import { adjustStock, lowStock, lowStockThreshold, stockLog } from "../commerce/stock.js";
import { getProviderView, saveProvider } from "../commerce/ownPayment.js";
import { setSponsored } from "../commerce/ads.js";
import { MAX_SSE_PER_TENANT, connectionCount, subscribe } from "../commerce/events.js";
import { clampInt } from "../commerce/util.js";
import { bodyZ, parseZ } from "../sources/types.js";
import { audit } from "../integrations/store.js";
import { billingStatus, cancelSubscription, startSubscription, verifyCheckout } from "../billing/index.js";
import { renewLinks } from "../billing/orders.js";

const NO_STORE = { "cache-control": "no-store" };
const ok = (data: unknown, status = 200) => json(data, status, NO_STORE);
const actorOf = async (c: Ctx) => { const p = await c.requireAdmin(); return p.via === "key" ? "admin-key" : (p.user.email || p.user.id); };
const StatusSchema = z.enum(ORDER_STATUSES as [OrderStatus, ...OrderStatus[]]);

export function register(r: Router): void {
  r.get("/api/admin/ping", async (c) => ok({ ok: true, source: await sourceInfo(c.svc, c.tenant) }), { access: "admin" });

  r.get("/api/admin/stats", async (c) => {
    const days = clampInt(c.query("days"), 1, 3650, 3650);
    const [s, snap] = await Promise.all([orderStats(c.svc, c.tenant, { sinceDays: days }), getCatalog(c.svc, c.tenant)]);
    const chart = days > 30 ? await orderStats(c.svc, c.tenant, { sinceDays: 30 }) : s;
    const low = snap.live ? await lowStock(c.svc, c.tenant, lowStockThreshold(c.tenant)) : [];
    return ok({ orders: s.orders, revenue: s.revenue, pendingOrders: s.pending, products: snap.products.filter((p) => p.status === "active").length, lowStock: low.length, currency: c.tenant.config.currency, byDay: chart.byDay });
  }, { access: "admin" });

  /* ------------------------------ orders ------------------------------ */
  r.get("/api/admin/orders", async (c) => {
    const q = parseZ(z.object({ status: StatusSchema.optional(), q: z.string().max(80).optional(), page: z.coerce.number().int().min(1).max(100_000).default(1), limit: z.coerce.number().int().min(1).max(100).default(25) }),
      { status: c.query("status") || undefined, q: c.query("q") || undefined, page: c.query("page"), limit: c.query("limit") });
    const { items, total } = await listOrders(c.svc, c.tenant, { status: q.status, q: q.q, limit: q.limit, offset: (q.page - 1) * q.limit });
    return ok({ items, total, page: q.page, limit: q.limit });
  }, { access: "admin" });

  r.get("/api/admin/orders/:id", async (c) => {
    const o = await getOrder(c.svc, c.tenant, c.params.id);
    if (!o) throw notFound("order_not_found", "No such order");
    return ok(o);
  }, { access: "admin" });

  r.get("/api/admin/orders/:id/events", async (c) => {
    const o = await getOrder(c.svc, c.tenant, c.params.id);
    if (!o) throw notFound("order_not_found", "No such order");
    return ok({ items: await orderEvents(c.svc, c.tenant, o.id) });
  }, { access: "admin" });

  r.patch("/api/admin/orders/:id/status", async (c) => {
    const actor = await actorOf(c);
    const b = await bodyZ(c, z.object({ status: StatusSchema }), 1024);
    return ok(await updateOrderStatus(c.svc, c.tenant, c.params.id, b.status, actor));
  }, { access: "admin", rate: { limit: 120, windowSec: 60, name: "admin-order-status" } });

  /* ------------------------------ owner's own payment provider (secrets are write-only) ------------------------------ */
  // Owners only (not staff): this holds the keys to the owner's gateway account.
  const requireOwner = async (c: Ctx) => { const p = await c.requireAdmin(); if (p.via !== "key" && p.user.role !== "admin") throw forbidden("owner_only", "Only the store owner can change payment provider settings"); };
  /* ---- hosted-plan billing (owner pays looq store). Staff can see the state; only the owner can start or cancel. ---- */
  // The owner also gets the pay-again link (one-time payment, the reliable way to renew or reopen a lapsed shop) and the optional
  // set-up-automatic-renewal link. Staff only see the state.
  r.get("/api/admin/billing", async (c) => {
    const p = await c.requireAdmin();
    const view = await billingStatus(c.svc, c.tenant);
    const owner = p.via === "key" || p.user.role === "admin";
    return ok(owner && view.enabled ? { ...view, ...(await renewLinks(c.svc, c.tenant)) } : view);
  }, { access: "admin", rate: { limit: 60, windowSec: 60, name: "admin-billing" } });
  // LEGACY: starts a recurring mandate (Razorpay Subscription), which UPI users often fail to complete. The admin app no longer calls it:
  // it sends owners to the one-time pay-again link from GET /api/admin/billing instead. Kept so an already-open old admin tab keeps working.
  r.post("/api/admin/billing/subscribe", async (c) => {
    await requireOwner(c);
    const p = await c.requireAdmin();
    const res = await startSubscription(c.svc, c.tenant, p.via === "key" ? {} : { email: p.user.email, name: p.user.name });
    await audit(c.svc, c.tenant.id, await actorOf(c), "admin", "billing_checkout_started", { trial: res.trial });
    return ok(res);
  }, { access: "admin", rate: { limit: 10, windowSec: 300, name: "admin-billing-subscribe" } });
  r.post("/api/admin/billing/verify", async (c) => {
    await requireOwner(c);
    const b = await c.body(z.object({
      razorpay_payment_id: z.string().trim().regex(/^pay_[A-Za-z0-9]{6,40}$/, "razorpay_payment_id is missing or invalid"),
      razorpay_subscription_id: z.string().trim().regex(/^sub_[A-Za-z0-9]{6,40}$/, "razorpay_subscription_id is missing or invalid"),
      razorpay_signature: z.string().trim().regex(/^[A-Fa-f0-9]{64}$/, "razorpay_signature is missing or invalid"),
    }), 4096);
    const view = await verifyCheckout(c.svc, c.tenant, b);
    await audit(c.svc, c.tenant.id, await actorOf(c), "admin", "billing_checkout_verified", { state: view.state });
    return ok(view);
  }, { access: "admin", maxBody: 4096, rate: { limit: 20, windowSec: 300, name: "admin-billing-verify" } });
  r.post("/api/admin/billing/cancel", async (c) => {
    await requireOwner(c);
    const view = await cancelSubscription(c.svc, c.tenant);
    await audit(c.svc, c.tenant.id, await actorOf(c), "admin", "billing_cancelled", { state: view.state });
    return ok(view);
  }, { access: "admin", rate: { limit: 10, windowSec: 300, name: "admin-billing-cancel" } });

  r.get("/api/admin/payments/provider", async (c) => { await requireOwner(c); return ok(await getProviderView(c.svc, c.tenant)); }, { access: "admin" });
  r.put("/api/admin/payments/provider", async (c) => {
    await requireOwner(c);
    const raw = await c.body(z.any(), 4 * 1024);
    const view = await saveProvider(c.svc, c.tenant, raw);
    // never log the secrets themselves, only which fields were touched
    await audit(c.svc, c.tenant.id, await actorOf(c), "admin", "payment_provider_saved", { provider: view.provider, secretKey: raw?.secretKey === undefined ? "kept" : raw.secretKey === "" ? "removed" : "set", webhookSecret: raw?.webhookSecret === undefined ? "kept" : raw.webhookSecret === "" ? "removed" : "set" });
    return ok(view);
  }, { access: "admin", maxBody: 4 * 1024, rate: { limit: 30, windowSec: 60, name: "admin-payment-provider" } });

  /* ------------------------------ stock ------------------------------ */
  r.patch("/api/admin/products/:id/stock", async (c) => {
    const actor = await actorOf(c);
    const b = await bodyZ(c, z.object({ variantId: z.string().trim().min(1).max(200), stock: z.number().int().min(0).max(1_000_000).optional(), delta: z.number().int().min(-1_000_000).max(1_000_000).optional(), reason: z.string().trim().max(120).optional() })
      .refine((v) => (v.stock === undefined) !== (v.delta === undefined), "Send exactly one of stock or delta"), 2048);
    return ok(await adjustStock(c.svc, c.tenant, c.params.id, b.variantId, { set: b.stock, delta: b.delta }, b.reason || "admin_adjust", actor));
  }, { access: "admin", rate: { limit: 120, windowSec: 60, name: "admin-stock" } });

  r.get("/api/admin/stock/low", async (c) => {
    const t = clampInt(c.query("threshold"), 0, 100_000, lowStockThreshold(c.tenant));
    return ok({ items: await lowStock(c.svc, c.tenant, t), threshold: t });
  }, { access: "admin" });

  r.get("/api/admin/stock/adjustments", async (c) => {
    const limit = clampInt(c.query("limit"), 1, 200, 50), offset = clampInt(c.query("offset"), 0, 1_000_000, 0);
    return ok(await stockLog(c.svc, c.tenant, { limit, offset, productId: c.query("productId") || undefined }));
  }, { access: "admin" });

  /* ------------------------------ products ------------------------------ */
  r.patch("/api/admin/products/:id/sponsored", async (c) => {
    const b = await bodyZ(c, z.object({ sponsored: z.boolean() }), 512);
    const snap = await getCatalog(c.svc, c.tenant);
    const p = snap.live ? snap.index.get(c.params.id) : undefined;
    if (!p) throw notFound("product_not_found", "No such product");
    await setSponsored(c.svc, c.tenant.id, p.id, b.sponsored);
    return ok({ id: p.id, sponsored: b.sponsored });
  }, { access: "admin", rate: { limit: 120, windowSec: 60, name: "admin-sponsored" } });

  // product rows live in the owner's sheet/file: no source currently supports catalogEdit
  const readOnly = async (c: Ctx): Promise<Response> => {
    await c.requireAdmin();
    const snap = await getCatalog(c.svc, c.tenant);
    if (snap.capabilities.catalogEdit) throw new HttpError(501, "not_implemented", "Product editing isn't implemented for this source yet");
    throw conflict("read_only_source", `Products are read from your ${snap.sourceLabel}. Edit your sheet or file instead and the store refreshes automatically.`);
  };
  r.post("/api/admin/products", readOnly, { access: "admin" });
  r.put("/api/admin/products/:id", readOnly, { access: "admin" });
  r.del("/api/admin/products/:id", readOnly, { access: "admin" });

  /* ------------------------------ subscribers / messages ------------------------------ */
  r.get("/api/admin/subscribers", async (c) => {
    const limit = clampInt(c.query("limit"), 1, 1000, 200), offset = clampInt(c.query("offset"), 0, 1_000_000, 0);
    const rows = await c.svc.db.all<{ email: string; created_at: string }>("SELECT email, created_at FROM newsletter_subscribers WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?", c.tenant.id, limit, offset);
    const total = await c.svc.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM newsletter_subscribers WHERE tenant_id = ?", c.tenant.id);
    return ok({ items: rows.map((x) => ({ email: x.email, createdAt: x.created_at })), emails: rows.map((x) => x.email), total: total?.n ?? rows.length });
  }, { access: "admin" });

  r.get("/api/admin/contact-messages", async (c) => {
    const limit = clampInt(c.query("limit"), 1, 200, 50), offset = clampInt(c.query("offset"), 0, 1_000_000, 0);
    const rows = await c.svc.db.all<any>("SELECT id, name, email, phone, subject, message, order_number, status, created_at FROM contact_messages WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?", c.tenant.id, limit, offset);
    const total = await c.svc.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM contact_messages WHERE tenant_id = ?", c.tenant.id);
    return ok({ items: rows.map((x) => ({ id: x.id, name: x.name, email: x.email, phone: x.phone ?? undefined, subject: x.subject ?? undefined, message: x.message, orderNumber: x.order_number ?? undefined, status: x.status, createdAt: x.created_at })), total: total?.n ?? rows.length });
  }, { access: "admin" });

  r.patch("/api/admin/contact-messages/:id", async (c) => {
    const b = await bodyZ(c, z.object({ status: z.enum(["new", "read", "done"]) }), 512);
    const res = await c.svc.db.run("UPDATE contact_messages SET status = ? WHERE tenant_id = ? AND id = ?", b.status, c.tenant.id, c.params.id);
    if (res.changes !== 1) throw notFound("message_not_found", "No such message");
    return ok({ ok: true });
  }, { access: "admin" });

  /* ------------------------------ SSE ------------------------------ */
  r.get("/api/events", async (c) => {
    if (connectionCount(c.tenant.id) >= MAX_SSE_PER_TENANT) throw tooMany(30);
    const enc = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(ctl) {
        const send = (s: string) => { try { ctl.enqueue(enc.encode(s)); } catch { cleanup(); } };
        const unsub = subscribe(c.tenant.id, (e) => send(`data: ${JSON.stringify(e)}\n\n`));
        const timer = setInterval(() => send(`: keepalive ${Date.now()}\n\n`), 25_000);
        (timer as unknown as { unref?: () => void }).unref?.();
        cleanup = () => { clearInterval(timer); unsub(); try { ctl.close(); } catch { /* already closed */ } };
        c.req.signal?.addEventListener("abort", cleanup);
        send("retry: 5000\n: connected\n\n");
      },
      cancel() { cleanup(); },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } });
  }, { access: "admin", rate: { limit: 60, windowSec: 60, name: "sse" } });
}
