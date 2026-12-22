// Commerce module tests (cart, pricing, checkout, orders, payments, stock, storefront config, ads, misc, SSE), in-process.
// Run: npx tsc -p tsconfig.json && node tests/commerce.test.mjs      (set LOOQ_DIST=<dir> to test a different build output)
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = process.env.LOOQ_DIST ? resolve(process.env.LOOQ_DIST) : resolve(root, "dist");
const dist = (p) => import(pathToFileURL(resolve(distDir, p)).href);
const { handle } = await dist("app.js");
const { NodeSqlite } = await dist("storage/sqlite.js");
const { MemoryKv } = await dist("storage/kv.js");
const { createTenant, tenantBySlug, clearTenantCache } = await dist("tenancy/tenants.js");
const { onEvent } = await dist("services.js");
const { assertAiMayPay } = await dist("commerce/payments.js");
const { devOutbox, clearDevOutbox } = await dist("mail/index.js");
const { resetCatalog } = await dist("catalog/service.js");

const db = new NodeSqlite(":memory:");
db.migrate(resolve(root, "migrations"));
const pending = [];
const svc = {
  env: { NODE_ENV: "development", TRUST_PROXY: "true", ADMIN_KEY: "test-admin-key-123", SESSION_SECRET: "s".repeat(48), PUBLIC_API_URL: "http://api.test", MAILER: "console", ALLOW_TENANT_HEADER: "true", DEFAULT_TENANT: "demo" },
  db, kv: new MemoryKv(), waitUntil: (p) => { pending.push(p.catch(() => {})); },
};
const flush = async () => { for (let i = 0; i < 4 && pending.length; i++) await Promise.all(pending.splice(0)); };

// capture logs: assert later that no card number / secret ever reaches them
const logged = [];
const realLog = console.log, realErr = console.error, realWarn = console.warn;
console.log = (...a) => { logged.push(a.join(" ")); };
console.error = (...a) => { logged.push(a.join(" ")); };
console.warn = () => {};
const say = (s) => realLog(s);

const events = [];
onEvent(async (_s, e) => { events.push(e); });

// stub the Razorpay API
const realFetch = globalThis.fetch;
let rzpSeq = 0;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url === "https://api.razorpay.com/v1/orders") {
    const b = JSON.parse(init.body);
    return new Response(JSON.stringify({ id: `order_TEST${++rzpSeq}`, amount: b.amount, currency: b.currency }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input, init);
};

let ipN = 0;
async function call(method, path, { body, headers = {}, jar, tenant = "demo", admin = false, raw } = {}) {
  const h = { "x-forwarded-for": `10.7.${Math.floor(ipN / 250)}.${ipN++ % 250}`, "x-tenant": tenant, ...headers };
  if (admin) h["x-admin-key"] = svc.env.ADMIN_KEY;
  if (body !== undefined && raw === undefined) h["content-type"] = "application/json";
  if (jar && Object.keys(jar).length) h.cookie = Object.entries(jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
  const res = await handle(new Request(`http://localhost${path}`, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), redirect: "manual" }), svc);
  await flush();
  const text = await res.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch { /* not json */ }
  if (jar) for (const sc of res.headers.getSetCookie?.() ?? []) { const [kv] = sc.split(";"); const i = kv.indexOf("="); const k = kv.slice(0, i), v = decodeURIComponent(kv.slice(i + 1)); if (/Max-Age=0/i.test(sc)) delete jar[k]; else jar[k] = v; }
  return { status: res.status, json: j, text, headers: res.headers };
}
let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; say(`  ok  ${name}`); }
  catch (e) { say(`FAIL  ${name}\n${e.stack}`); process.exitCode = 1; }
}

const ADDR = { fullName: "Asha Verma", phone: "+91 98765 43210", email: "Asha.Verma@Example.com", line1: "12 MG Road, Flat 4B", city: "Bengaluru", state: "Karnataka", pincode: "560001", country: "IN" };
const GOOD_CARD = { number: "4242 4242 4242 4242", name: "Asha Verma", expiry: "12/39", cvc: "123" };
const PII = ["98765", "example.com", "MG Road"];

/* ---- pick products from the demo catalogue ---- */
const page = (await call("GET", "/api/products?limit=60")).json;
const roomy = (p, n) => p.variants[0].stock > n;
const cheap = page.items.find((p) => p.price < 1000 && roomy(p, 80));
const pricey = page.items.find((p) => p.price > 3000 && roomy(p, 20));
const stockP = page.items.find((p) => p.id !== cheap?.id && p.id !== pricey?.id && p.price < 1900 && roomy(p, 30));
const oversellP = page.items.find((p) => ![cheap?.id, pricey?.id, stockP?.id].includes(p.id) && p.price < 1900 && roomy(p, 10));
assert.ok(cheap && pricey && stockP && oversellP, "demo products");
const V = (p) => p.variants[0];
const stockOf = async (p) => Number((await call("GET", `/api/products/${p.id}`)).json.variants[0].stock);

async function addToCart(jar, p, qty = 1, v = V(p), extra = {}) {
  return call("POST", "/api/cart/items", { body: { productId: p.id, variantId: v.id, qty, ...extra }, jar });
}
async function checkout(jar, over = {}, headers = {}) {
  return call("POST", "/api/checkout", { body: { address: ADDR, delivery: "standard", paymentMethod: "cod", ...over }, jar, headers });
}
const adminStock = (p, v, body) => call("PATCH", `/api/admin/products/${p.id}/stock`, { admin: true, body: { variantId: v.id, ...body } });
const shipping = (subtotal, express = false) => (subtotal >= 1999 ? 0 : 99) + (express ? 99 : 0);
const patchStatus = (id, status) => call("PATCH", `/api/admin/orders/${id}/status`, { admin: true, body: { status } });
const demoCount = async () => (await db.first("SELECT COUNT(*) AS n FROM orders WHERE tenant_id = (SELECT id FROM tenants WHERE slug='demo')")).n;

let orderA, tokenA;
try {
  await t("migrations applied: commerce tables exist", async () => {
    for (const tbl of ["orders", "order_items", "order_events", "order_counters", "stock_adjustments", "newsletter_subscribers", "contact_messages", "carts", "ad_stats"]) {
      assert.ok(await db.first("SELECT name FROM sqlite_master WHERE type='table' AND name = ?", tbl), tbl);
    }
  });

  /* ============================== cart & pricing ============================== */
  await t("cart: server prices, client price fields ignored, shipping rules, header/cookie cart id", async () => {
    const jar = {};
    const r = await addToCart(jar, cheap, 2, V(cheap), { price: 1, unitPrice: 1, total: 1 });
    assert.equal(r.status, 200, r.text);
    const sub = V(cheap).price * 2;
    assert.equal(r.json.lines[0].unitPrice, V(cheap).price);
    assert.equal(r.json.subtotal, sub);
    assert.equal(r.json.shipping, shipping(sub));
    assert.equal(r.json.total, sub + shipping(sub));
    assert.ok(r.json.id.startsWith("cart_") && jar.ls_cart === r.json.id);
    assert.equal((await call("GET", "/api/cart", { jar })).json.itemCount, 2);
    assert.equal((await call("GET", "/api/cart", { headers: { "x-cart-id": r.json.id } })).json.itemCount, 2);
    assert.equal((await addToCart({}, pricey, 1)).json.shipping, 0, "free shipping above the threshold");
    assert.equal((await call("PATCH", "/api/cart/items", { body: { variantId: V(cheap).id, qty: 1 }, jar })).json.itemCount, 1);
    assert.equal((await call("DELETE", `/api/cart/items/${encodeURIComponent(V(cheap).id)}`, { jar })).json.itemCount, 0);
    await addToCart(jar, cheap, 1);
    assert.equal((await call("DELETE", "/api/cart", { jar })).json.itemCount, 0);
    assert.equal((await addToCart({}, { id: "nope" }, 1, { id: "x" })).status, 404);
    assert.equal((await call("POST", "/api/cart/items", { body: { productId: cheap.id, variantId: V(cheap).id, qty: 0 } })).status, 422);
  });

  await t("checkout ignores tampered prices; empty cart refused", async () => {
    const jar = {};
    await addToCart(jar, cheap, 1, V(cheap), { price: 0.01 });
    const r = await checkout(jar, { total: 1, subtotal: 1, shipping: 0, lines: [{ unitPrice: 1 }] });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.order.subtotal, V(cheap).price);
    assert.equal(r.json.order.total, V(cheap).price + shipping(V(cheap).price));
    assert.equal(r.json.order.lines[0].unitPrice, V(cheap).price);
    const again = await checkout(jar);
    assert.equal(again.status, 409); assert.equal(again.json.error.code, "cart_empty");
    // address validation errors come back per field
    const j2 = {}; await addToCart(j2, cheap, 1);
    const bad = await checkout(j2, { address: { ...ADDR, pincode: "12", phone: "abc", fullName: "" } });
    assert.equal(bad.status, 422);
    assert.ok(bad.json.error.details.fieldErrors.address.length >= 1);
    assert.equal((await checkout(j2, { paymentMethod: "bitcoin" })).status, 422);
  });

  /* ============================== orders / PII / lookup ============================== */
  await t("checkout COD: PublicOrder + token, numbered, no PII in the public payload", async () => {
    const jar = {};
    await addToCart(jar, cheap, 1);
    const r = await checkout(jar, { delivery: "express" });
    assert.equal(r.status, 201, r.text);
    orderA = r.json.order; tokenA = r.json.token;
    assert.match(orderA.number, /^LQ-\d{4,}$/);
    assert.equal(orderA.status, "pending"); assert.equal(orderA.paymentStatus, "unpaid"); assert.equal(orderA.paymentMethod, "cod");
    assert.equal(orderA.shipping, shipping(V(cheap).price, true));
    assert.ok(tokenA && tokenA.length > 20);
    assert.deepEqual(Object.keys(orderA.address).sort(), ["city", "country", "fullName", "pincode", "state"]);
    for (const s of PII) assert.ok(!r.text.includes(s), `leaked ${s}`);
    assert.equal((await call("GET", "/api/cart", { jar })).json.itemCount, 0, "cart emptied");
  });

  await t("order access: token OK, missing/wrong/unknown = identical 404", async () => {
    const ok = await call("GET", `/api/orders/${orderA.id}`, { headers: { "x-order-token": tokenA } });
    assert.equal(ok.status, 200); assert.equal(ok.json.id, orderA.id);
    assert.equal((await call("GET", `/api/orders/${orderA.id}?token=${encodeURIComponent(tokenA)}`)).status, 200);
    const none = await call("GET", `/api/orders/${orderA.id}`);
    const bad = await call("GET", `/api/orders/${orderA.id}`, { headers: { "x-order-token": tokenA.slice(0, -2) + "xx" } });
    const ghost = await call("GET", "/api/orders/ord_doesnotexist", { headers: { "x-order-token": tokenA } });
    for (const r of [none, bad, ghost]) { assert.equal(r.status, 404); assert.equal(r.json.error.code, "order_not_found"); }
    assert.equal(none.text, bad.text); assert.equal(bad.text, ghost.text);
    for (const s of PII) assert.ok(!ok.text.includes(s));
  });

  await t("order lookup by number + email/phone; generic 404; per-order brute-force limit", async () => {
    const byEmail = await call("POST", "/api/orders/lookup", { body: { orderNumber: orderA.number, contact: "  asha.verma@EXAMPLE.com " } });
    assert.equal(byEmail.status, 200, byEmail.text);
    assert.equal(byEmail.json.order.id, orderA.id); assert.equal(byEmail.json.token, tokenA);
    const byPhone = await call("POST", "/api/orders/lookup", { body: { orderNumber: orderA.number.replace("LQ-", "#"), contact: "9876543210" } });
    assert.equal(byPhone.status, 200); assert.equal(byPhone.json.order.id, orderA.id);
    const wrong = await call("POST", "/api/orders/lookup", { body: { orderNumber: orderA.number, contact: "someone@else.com" } });
    const ghost = await call("POST", "/api/orders/lookup", { body: { orderNumber: "LQ-999999", contact: "asha.verma@example.com" } });
    assert.equal(wrong.status, 404); assert.equal(ghost.status, 404);
    assert.equal(wrong.text, ghost.text);
    for (const s of PII) assert.ok(!byEmail.text.includes(s) && !byPhone.text.includes(s));
    let last;
    for (let i = 0; i < 12; i++) last = await call("POST", "/api/orders/lookup", { body: { orderNumber: "LQ-777777", contact: `guess${i}@x.com` } });
    assert.equal(last.status, 429);
  });

  await t("admin endpoints require admin; admin sees full PII; paginated", async () => {
    assert.equal((await call("GET", "/api/admin/orders")).status, 401);
    const l = await call("GET", "/api/admin/orders?limit=2&page=1", { admin: true });
    assert.equal(l.status, 200);
    assert.ok(l.json.total >= 2 && l.json.items.length <= 2 && l.json.limit === 2);
    const full = await call("GET", `/api/admin/orders/${orderA.id}`, { admin: true });
    assert.equal(full.json.address.phone, ADDR.phone);
    assert.equal(full.json.address.email, "asha.verma@example.com");
    assert.equal((await call("GET", `/api/admin/orders/${orderA.number}`, { admin: true })).json.id, orderA.id);
    assert.equal((await call("GET", "/api/admin/orders?status=bogus", { admin: true })).status, 422);
    assert.equal((await call("GET", `/api/admin/orders?q=${orderA.number}`, { admin: true })).json.items.length, 1);
    assert.equal((await call("GET", "/api/admin/ping", { admin: true })).json.ok, true);
    const st = await call("GET", "/api/admin/stats", { admin: true });
    assert.ok(st.json.orders >= 2 && st.json.revenue > 0 && st.json.currency === "INR" && Array.isArray(st.json.byDay));
  });

  /* ============================== idempotency ============================== */
  await t("idempotency: same key replays the same order (one row, stock once); different payload refused", async () => {
    const before = await demoCount();
    const jar = {};
    await addToCart(jar, stockP, 1);
    const k = { "idempotency-key": "idem-key-0001" };
    const a = await checkout(jar, {}, k);
    assert.equal(a.status, 201, a.text);
    const b = await checkout(jar, {}, k);
    assert.equal(b.status, 200); assert.equal(b.json.order.id, a.json.order.id); assert.equal(b.json.token, a.json.token);
    assert.equal(b.headers.get("idempotent-replay"), "true");
    for (const p of await Promise.all([checkout(jar, {}, k), checkout(jar, {}, k)])) assert.equal(p.json.order.id, a.json.order.id);
    const diff = await checkout(jar, { address: { ...ADDR, city: "Mysuru" } }, k);
    assert.equal(diff.status, 422); assert.equal(diff.json.error.code, "idempotency_key_reused");
    assert.equal(await demoCount(), before + 1);
    const moves = await db.all("SELECT delta FROM stock_adjustments WHERE order_id = ?", a.json.order.id);
    assert.equal(moves.length, 1); assert.equal(moves[0].delta, -1);
    assert.equal((await checkout({}, {}, { "idempotency-key": "bad key!" })).status, 422);
  });

  await t("idempotency: two parallel first-time submits with one key create one order", async () => {
    const before = await demoCount();
    const j1 = {}, j2 = {};
    await addToCart(j1, cheap, 1);
    const cartId = j1.ls_cart; j2.ls_cart = cartId;                       // same cart in two tabs
    const k = { "idempotency-key": "idem-parallel-0002" };
    const rs = await Promise.all([checkout(j1, {}, k), checkout(j2, {}, k)]);
    assert.ok(rs.every((r) => r.status < 300), JSON.stringify(rs.map((r) => r.text)));
    const ids = new Set(rs.filter((r) => r.status < 300).map((r) => r.json.order.id));
    assert.equal(ids.size, 1);
    assert.equal(await demoCount(), before + 1);
  });

  /* ============================== stock ============================== */
  await t("stock: oversell refused (cart + checkout), concurrent checkouts can't both win, ledger survives rebuild", async () => {
    const p = oversellP, v = V(p);
    assert.equal((await adminStock(p, v, { stock: 3 })).json.stock, 3);
    const j1 = {}, j2 = {};
    assert.equal((await addToCart(j1, p, 4)).status, 409);
    assert.equal((await addToCart(j1, p, 2)).status, 200);
    assert.equal((await addToCart(j2, p, 2)).status, 200);
    const [r1, r2] = await Promise.all([checkout(j1), checkout(j2)]);
    assert.deepEqual([r1.status, r2.status].sort(), [201, 409], `${r1.text} / ${r2.text}`);
    const loser = r1.status === 409 ? r1 : r2;
    assert.equal(loser.json.error.code, "out_of_stock");
    assert.equal(loser.json.error.details.lines[0].maxQty, 1);
    assert.equal(await stockOf(p), 1);
    const tenant = await tenantBySlug(svc, "demo");
    resetCatalog(tenant.id);
    assert.equal(await stockOf(p), 1, "after rebuilding the catalogue from the source + ledger");
    // a sale is a NEGATIVE delta
    const sale = await db.first("SELECT delta FROM stock_adjustments WHERE tenant_id = ? AND product_id = ? AND reason = 'sale'", tenant.id, p.id);
    assert.equal(sale.delta, -2);
  });

  await t("stock: admin set/delta, negative refused, low-stock list, stock.low emitted, ledger readable", async () => {
    const p = oversellP, v = V(p);
    assert.equal((await adminStock(p, v, { delta: 10 })).json.stock, 11);
    assert.equal((await adminStock(p, v, { delta: -50 })).status, 409);
    assert.equal((await adminStock(p, v, { stock: 1, delta: 1 })).status, 422);
    events.length = 0;
    assert.equal((await adminStock(p, v, { stock: 2 })).json.stock, 2);
    await flush();
    assert.ok(events.some((e) => e.type === "stock.low" && e.productId === p.id), "stock.low");
    const low = await call("GET", "/api/admin/stock/low?threshold=5", { admin: true });
    assert.ok(low.json.items.some((x) => x.productId === p.id && x.variantId === v.id && x.stock === 2));
    const log = await call("GET", `/api/admin/stock/adjustments?productId=${encodeURIComponent(p.id)}`, { admin: true });
    assert.ok(log.json.total >= 3 && log.json.items.every((x) => typeof x.delta === "number"));
    assert.equal((await call("PATCH", `/api/admin/products/${p.id}/stock`, { body: { variantId: v.id, delta: 1 } })).status, 401);
    assert.equal((await adminStock({ id: "nope" }, { id: "x" }, { delta: 1 })).status, 404);
  });

  /* ============================== status flow ============================== */
  await t("status transitions validated; COD paid on delivery; refund; events logged; cancel restocks", async () => {
    const p = stockP;
    const jar = {};
    await addToCart(jar, p, 2);
    const o = (await checkout(jar)).json.order;
    assert.equal((await patchStatus(o.id, "delivered")).status, 409);
    assert.equal((await patchStatus(o.id, "delivered")).json.error.code, "invalid_transition");
    assert.equal((await call("PATCH", `/api/admin/orders/${o.id}/status`, { admin: true, body: { status: "bogus" } })).status, 422);
    events.length = 0;
    assert.equal((await patchStatus(o.id, "processing")).json.status, "processing");
    await flush();
    assert.ok(events.some((e) => e.type === "order.status_changed" && e.from === "pending" && e.to === "processing"));
    assert.equal((await patchStatus(o.id, "shipped")).json.status, "shipped");
    const del = await patchStatus(o.id, "delivered");
    assert.equal(del.json.status, "delivered"); assert.equal(del.json.paymentStatus, "paid");
    assert.equal((await patchStatus(o.id, "cancelled")).status, 409);
    assert.equal((await patchStatus(o.id, "refunded")).json.paymentStatus, "refunded");
    assert.equal((await patchStatus(o.id, "processing")).status, 409, "terminal");
    const ev = await call("GET", `/api/admin/orders/${o.id}/events`, { admin: true });
    assert.deepEqual(ev.json.items.filter((e) => e.kind === "status_changed").map((e) => e.to), ["processing", "shipped", "delivered", "refunded"]);
    // cancelling puts the stock back
    const j2 = {};
    await addToCart(j2, p, 3);
    const before = await stockOf(p);
    const o2 = (await checkout(j2)).json.order;
    assert.equal(await stockOf(p), before - 3);
    assert.equal((await patchStatus(o2.id, "cancelled")).json.status, "cancelled");
    assert.equal(await stockOf(p), before);
    assert.equal((await patchStatus(o2.id, "cancelled")).json.status, "cancelled", "repeat is a no-op");
    assert.equal(await stockOf(p), before, "no double restock");
  });

  /* ============================== payments ============================== */
  await t("mock card: success => paid + payment.received; declined => 402, nothing taken; PAN never stored/logged", async () => {
    const before = await stockOf(cheap);
    const jar = {};
    await addToCart(jar, cheap, 1);
    events.length = 0;
    const bad = await checkout(jar, { paymentMethod: "mock", card: { ...GOOD_CARD, number: "4000000000000002" } });
    assert.equal(bad.status, 402); assert.equal(bad.json.error.code, "payment_failed");
    assert.ok(!bad.text.includes("4000000000000002"));
    assert.equal((await call("GET", "/api/cart", { jar })).json.itemCount, 1, "cart kept after a decline");
    assert.equal(await stockOf(cheap), before, "no stock taken");
    assert.equal((await checkout(jar, { paymentMethod: "mock" })).status, 422, "card required");
    assert.equal((await checkout(jar, { paymentMethod: "mock", card: { ...GOOD_CARD, number: "1234" } })).status, 422);
    assert.equal((await checkout(jar, { paymentMethod: "mock", card: { ...GOOD_CARD, expiry: "01/20" } })).status, 402, "expired");
    const good = await checkout(jar, { paymentMethod: "card", card: GOOD_CARD });  // "card" is accepted as an alias of "mock"
    assert.equal(good.status, 201, good.text);
    assert.equal(good.json.order.paymentStatus, "paid"); assert.equal(good.json.order.status, "paid"); assert.equal(good.json.order.paymentMethod, "mock");
    await flush();
    assert.ok(events.some((e) => e.type === "payment.received" && e.orderId === good.json.order.id));
    assert.equal(events.filter((e) => e.type === "payment.received").length, 1);
    const dump = JSON.stringify([await db.all("SELECT * FROM orders"), await db.all("SELECT * FROM order_events"), await db.all("SELECT * FROM order_items")]);
    assert.ok(!dump.includes("4242424242424242") && !dump.includes("4242 4242 4242 4242"), "PAN in DB");
    assert.ok(dump.includes("4242"), "last4 is recorded in the event note");
    assert.ok(!logged.join("\n").includes("4242"), "PAN in logs");
    assert.ok(!good.text.includes("4242 4242") && !good.text.includes("4242424242424242"));
  });

  await t("COD never emits payment.received (only order.created)", async () => {
    events.length = 0;
    const jar = {}; await addToCart(jar, cheap, 1);
    assert.equal((await checkout(jar)).status, 201);
    await flush();
    assert.ok(!events.some((e) => e.type === "payment.received"));
    assert.ok(events.some((e) => e.type === "order.created"));
  });

  await t("AI actor can't check out/pay (header and body); helper only true for hosted-Medusa opt-in", async () => {
    const jar = {}; await addToCart(jar, cheap, 1);
    const h = await checkout(jar, {}, { "x-actor": "ai" });
    assert.equal(h.status, 403); assert.equal(h.json.error.code, "ai_cannot_pay");
    const b = await checkout(jar, { actor: "ai", paymentMethod: "mock", card: GOOD_CARD });
    assert.equal(b.status, 403); assert.equal(b.json.error.code, "ai_cannot_pay");
    assert.equal((await call("GET", "/api/cart", { jar })).json.itemCount, 1, "nothing was ordered");
    assert.equal((await checkout(jar, { actor: "user" })).status, 201);
    const mk = (cfg) => ({ id: "t", slug: "t", name: "t", createdAt: "", config: { source: { kind: "demo" }, ...cfg } });
    assert.equal(assertAiMayPay(mk({})), false);
    assert.equal(assertAiMayPay(mk({ aiCanCompletePayment: true })), false);
    assert.equal(assertAiMayPay(mk({ aiCanCompletePayment: true, hostedMedusa: true })), false, "source must be Medusa");
    assert.equal(assertAiMayPay(mk({ aiCanCompletePayment: true, hostedMedusa: true, source: { kind: "medusa" } })), true);
    assert.equal(assertAiMayPay(mk({ aiCanCompletePayment: false, hostedMedusa: true, source: { kind: "medusa" } })), false);
  });

  await t("razorpay: 'not configured' without env; with env: order, signed verify, webhook (forged 401, amount check, idempotent)", async () => {
    const jar = {}; await addToCart(jar, cheap, 1);
    const nc = await checkout(jar, { paymentMethod: "razorpay" });
    assert.equal(nc.status, 503); assert.equal(nc.json.error.code, "payment_not_configured");
    assert.equal((await call("POST", "/webhooks/razorpay", { body: { event: "payment.captured" } })).status, 503);

    svc.env.RAZORPAY_KEY_ID = "rzp_test_key"; svc.env.RAZORPAY_KEY_SECRET = "rzp_secret_value"; svc.env.RAZORPAY_WEBHOOK_SECRET = "whsec_test";
    try {
      const r = await checkout(jar, { paymentMethod: "razorpay" });
      assert.equal(r.status, 201, r.text);
      assert.equal(r.json.order.paymentStatus, "unpaid");
      assert.equal(r.json.payment.provider, "razorpay"); assert.equal(r.json.payment.amount, Math.round(r.json.order.total * 100));
      assert.ok(!r.text.includes("rzp_secret_value"));
      const oid = r.json.order.id, rzpOrder = r.json.payment.razorpayOrderId, tok = r.json.token;
      events.length = 0;
      const verifyBody = { orderId: oid, razorpay_order_id: rzpOrder, razorpay_payment_id: "pay_1", razorpay_signature: "deadbeef".repeat(8) };
      assert.equal((await call("POST", "/api/payments/razorpay/verify", { headers: { "x-order-token": tok }, body: verifyBody })).status, 400);
      assert.equal((await call("POST", "/api/payments/razorpay/verify", { body: verifyBody })).status, 404, "needs the order token");
      const payload = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_77", order_id: rzpOrder, amount: Math.round(r.json.order.total * 100), currency: "INR" } } } });
      assert.equal((await call("POST", "/webhooks/razorpay", { raw: payload, headers: { "x-razorpay-signature": "00".repeat(32), "content-type": "application/json" } })).status, 401);
      assert.equal((await call("POST", "/webhooks/razorpay", { raw: payload })).status, 401, "missing signature");
      const status = async () => (await call("GET", `/api/orders/${oid}`, { headers: { "x-order-token": tok } })).json.paymentStatus;
      assert.equal(await status(), "unpaid");
      const wrongAmt = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_78", order_id: rzpOrder, amount: 100, currency: "INR" } } } });
      const w = await call("POST", "/webhooks/razorpay", { raw: wrongAmt, headers: { "x-razorpay-signature": createHmac("sha256", "whsec_test").update(wrongAmt).digest("hex") } });
      assert.equal(w.json.ignored, "amount_mismatch");
      assert.equal(await status(), "unpaid");
      const sig = createHmac("sha256", "whsec_test").update(payload).digest("hex");
      const okw = await call("POST", "/webhooks/razorpay", { raw: payload, headers: { "x-razorpay-signature": sig, "content-type": "application/json" }, tenant: "no-such-tenant" });
      assert.equal(okw.status, 200, okw.text);
      assert.equal((await call("POST", "/webhooks/razorpay", { raw: payload, headers: { "x-razorpay-signature": sig } })).status, 200);
      await flush();
      const o = (await call("GET", `/api/orders/${oid}`, { headers: { "x-order-token": tok } })).json;
      assert.equal(o.paymentStatus, "paid"); assert.equal(o.status, "paid");
      assert.equal(events.filter((e) => e.type === "payment.received" && e.orderId === oid).length, 1, "emitted once");
      const vsig = createHmac("sha256", "rzp_secret_value").update(`${rzpOrder}|pay_77`).digest("hex");
      const okv = await call("POST", "/api/payments/razorpay/verify", { headers: { "x-order-token": tok }, body: { ...verifyBody, razorpay_payment_id: "pay_77", razorpay_signature: vsig } });
      assert.equal(okv.status, 200); assert.equal(okv.json.order.paymentStatus, "paid");
      await flush();
      assert.equal(events.filter((e) => e.type === "payment.received" && e.orderId === oid).length, 1);
    } finally { delete svc.env.RAZORPAY_KEY_ID; delete svc.env.RAZORPAY_KEY_SECRET; delete svc.env.RAZORPAY_WEBHOOK_SECRET; }
  });

  /* ============================== storefront config ============================== */
  await t("storefront: defaults merged; accent contrast enforced; whiteLabel not writable; theme curated", async () => {
    const g = (await call("GET", "/api/storefront")).json;
    assert.equal(g.whiteLabel, false); assert.deepEqual(g.theme, { background: "white", fontPair: "inter", corners: "soft" });
    assert.equal(g.faviconUrl, ""); assert.deepEqual(g.pages, {}); assert.equal(g.accent, "#d6001c");
    assert.equal((await call("PUT", "/api/admin/storefront", { body: { accent: "#d6001c" } })).status, 401);
    const light = await call("PUT", "/api/admin/storefront", { admin: true, body: { accent: "#ffee00" } });
    assert.equal(light.status, 422); assert.equal(light.json.error.code, "accent_low_contrast");
    assert.ok(light.json.error.details.suggestion && light.json.error.details.ratio < 4.5);
    assert.equal((await call("GET", "/api/storefront")).json.accent, "#d6001c", "rejected change not applied");
    assert.equal((await call("PUT", "/api/admin/storefront", { admin: true, body: { accent: "red" } })).status, 422);
    const fixed = await call("PUT", "/api/admin/storefront", { admin: true, body: { accent: light.json.error.details.suggestion } });
    assert.equal(fixed.status, 200, fixed.text);
    const wl = await call("PUT", "/api/admin/storefront", { admin: true, body: { whiteLabel: true, storeName: "Aurora Mart", tagline: "<b>Hi</b><script>alert(1)</script> there", theme: { background: "warm" } } });
    assert.equal(wl.status, 200); assert.equal(wl.json.whiteLabel, false);
    assert.equal((await call("GET", "/api/storefront")).json.whiteLabel, false);
    assert.equal((await call("GET", "/api/admin/storefront", { admin: true })).json.whiteLabel, false);
    assert.equal(wl.json.tagline, "Hi there"); assert.equal(wl.json.theme.background, "warm"); assert.equal(wl.json.theme.fontPair, "inter", "merge keeps untouched keys");
    assert.equal((await call("PUT", "/api/admin/storefront", { admin: true, body: { theme: { fontPair: "comic-sans" } } })).status, 422);
    assert.equal((await call("PUT", "/api/admin/storefront", { admin: true, body: { theme: { corners: "zigzag" } } })).status, 422);
    assert.equal((await call("PUT", "/api/admin/storefront", { admin: true, body: { theme: { background: "night", corners: "round", fontPair: "elegant" } } })).json.theme.corners, "round");
    const stored = (await db.first("SELECT value_json FROM docs WHERE key = 'storefront:config'")).value_json;
    assert.ok(!stored.includes("whiteLabel"), "never persisted");
    // only the platform (tenant config) can flip it
    const tn = await tenantBySlug(svc, "demo");
    await db.run("UPDATE tenants SET config_json = ? WHERE id = ?", JSON.stringify({ ...tn.config, whiteLabel: true }), tn.id); clearTenantCache();
    assert.equal((await call("GET", "/api/storefront")).json.whiteLabel, true);
    await db.run("UPDATE tenants SET config_json = ? WHERE id = ?", JSON.stringify(tn.config), tn.id); clearTenantCache();
    assert.equal((await call("GET", "/api/storefront")).json.whiteLabel, false);
  });

  await t("storefront: pages (20k cap, HTML stripped, unsafe links neutralised), placeholders, URL rules, home sections", async () => {
    assert.equal((await call("PUT", "/api/admin/storefront", { admin: true, body: { pages: { terms: "x".repeat(20_001) } } })).status, 422);
    assert.equal((await call("PUT", "/api/admin/storefront", { admin: true, body: { pages: { terms: "y".repeat(20_000) } } })).status, 200);
    const md = "# About {{store_name}}\n<script>alert(1)</script><img src=x onerror=alert(1)>Hello <b>world</b>\n[click](javascript:alert(1)) [ok](https://example.com)\nEmail {{contact_email}}";
    const put = await call("PUT", "/api/admin/storefront", { admin: true, body: { pages: { about: md, terms: "" }, contact: { email: "help@aurora.test" } } });
    assert.equal(put.status, 200, put.text);
    assert.ok(!/<\s*(script|img|b)\b/i.test(put.json.pages.about) && !/javascript:/i.test(put.json.pages.about), put.json.pages.about);
    assert.ok(put.json.pages.about.includes("[ok](https://example.com)"));
    assert.equal(put.json.pages.terms, undefined, "empty string removes the custom page");
    const pg = (await call("GET", "/api/storefront/pages/about")).json;
    assert.equal(pg.custom, true); assert.ok(pg.markdown.includes("# About Aurora Mart") && pg.markdown.includes("help@aurora.test"));
    assert.ok(pg.raw.includes("{{store_name}}") && pg.values.store_name === "Aurora Mart");
    const def = (await call("GET", "/api/storefront/pages/privacy")).json;
    assert.equal(def.custom, false); assert.ok(def.markdown.includes("Aurora Mart") && !def.markdown.includes("{{store_name}}"));
    assert.equal((await call("GET", "/api/storefront/pages/nope")).status, 404);
    assert.equal((await call("GET", "/api/storefront/pages")).json.items.length, 7);
    const bads = [{ logoUrl: "http://insecure.test/a.png" }, { logoUrl: "javascript:alert(1)" }, { faviconUrl: "data:text/html;base64,PHNjcmlwdD4=" }, { hero: { imageUrl: "data:image/png;base64,AAAA" } }, { social: { x: "ftp://x.test" } },
      { footer: { legalLinks: [{ label: "x", href: "javascript:alert(1)" }] } }, { home: { sections: [{ id: "a", type: "banner", props: { media: { url: "javascript:alert(1)" } } }] } },
      { home: { sections: [{ id: "a", type: "evil", props: {} }] } }, { home: { sections: [{ id: "a", type: "text", style: { bg: "red;background:url(x)" }, props: {} }] } },
      { faviconUrl: `data:image/svg+xml;base64,${Buffer.from("<svg onload=alert(1)></svg>").toString("base64")}` }];
    for (const bad of bads) assert.equal((await call("PUT", "/api/admin/storefront", { admin: true, body: bad })).status, 422, JSON.stringify(bad).slice(0, 80));
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const good = await call("PUT", "/api/admin/storefront", { admin: true, body: { logoUrl: "https://cdn.example.com/logo.png", faviconUrl: png, home: { sections: [{ id: "hero", type: "text", enabled: true, title: "<i>Welcome</i>", style: { bg: "#fff" }, props: { body: "Hi <script>x</script>there", align: "center" } }] } } });
    assert.equal(good.status, 200, good.text);
    assert.equal(good.json.home.sections[0].title, "Welcome"); assert.equal(good.json.home.sections[0].props.body, "Hi there");
    assert.equal(good.json.faviconUrl, png);
  });

  await t("storefront import: samples/storefront.csv, bad accent rejected, whiteLabel ignored", async () => {
    const csv = readFileSync(resolve(root, "samples/storefront.csv"));
    const r = await call("POST", "/api/admin/storefront/import?filename=storefront.csv", { admin: true, raw: csv, headers: { "content-type": "application/octet-stream" } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.config.storeName, "Aurora Mart"); assert.equal(r.json.config.hero.title, "Up to 60% off across 75 categories");
    assert.equal(r.json.config.footer.legalLinks.length, 3); assert.equal(r.json.config.footer.columns[0].links[1].label, "Careers");
    assert.equal(r.json.config.whiteLabel, false);
    assert.equal((await call("POST", "/api/admin/storefront/import?filename=x.csv", { admin: true, raw: "key,value\naccent,#ffff00\n" })).status, 422);
    const wl = await call("POST", "/api/admin/storefront/import?filename=x.csv", { admin: true, raw: "key,value\nwhiteLabel,true\ntagline,Hello\n" });
    assert.equal(wl.status, 200); assert.equal(wl.json.config.whiteLabel, false); assert.deepEqual(wl.json.ignored, ["whiteLabel"]);
    assert.equal((await call("POST", "/api/admin/storefront/import?filename=x.txt", { admin: true, raw: "a" })).status, 422);
  });

  /* ============================== tenant isolation ============================== */
  await t("tenant isolation: orders, tokens, carts, config, stock, subscribers, ads never cross tenants", async () => {
    await createTenant(svc, "other", "Other Shop", { source: { kind: "demo" } });
    const lk = await call("POST", "/api/orders/lookup", { tenant: "other", body: { orderNumber: orderA.number, contact: "asha.verma@example.com" } });
    assert.equal(lk.status, 404, "same number+contact in another tenant");
    assert.equal((await call("GET", `/api/orders/${orderA.id}`, { tenant: "other", headers: { "x-order-token": tokenA } })).status, 404, "token is tenant-bound");
    assert.equal((await call("GET", `/api/admin/orders/${orderA.id}`, { tenant: "other", admin: true })).status, 404);
    assert.equal((await call("GET", "/api/admin/orders", { tenant: "other", admin: true })).json.total, 0);
    const jar = {}; await addToCart(jar, cheap, 2);
    assert.equal((await call("GET", "/api/cart", { tenant: "other", jar })).json.itemCount, 0, "a cart id from another tenant is unknown");
    const o = await call("POST", "/api/checkout", { tenant: "other", jar, body: { address: ADDR, paymentMethod: "cod" } });
    assert.equal(o.status, 409, "cart belongs to demo");
    const jo = {};
    assert.equal((await call("POST", "/api/cart/items", { tenant: "other", jar: jo, body: { productId: cheap.id, variantId: V(cheap).id, qty: 1 } })).status, 200);
    const oo = await call("POST", "/api/checkout", { tenant: "other", jar: jo, body: { address: ADDR, paymentMethod: "cod" } });
    assert.equal(oo.status, 201, oo.text); assert.equal(oo.json.order.number, "LQ-1001", "own order sequence");
    assert.equal((await call("GET", "/api/storefront", { tenant: "other" })).json.storeName, "Other Shop");
    assert.equal((await call("GET", "/api/storefront")).json.storeName, "Aurora Mart");
    assert.equal((await db.first("SELECT COUNT(*) AS n FROM stock_adjustments WHERE tenant_id = (SELECT id FROM tenants WHERE slug='other')")).n, 1);
    assert.equal((await call("POST", "/api/newsletter", { tenant: "other", body: { email: "only@other.test" } })).status, 200);
    assert.equal((await call("GET", "/api/admin/subscribers", { admin: true })).json.emails.includes("only@other.test"), false);
    assert.equal((await call("GET", "/api/admin/ads/creatives", { tenant: "other", admin: true })).json.items.length, 0);
  });

  /* ============================== accounts ============================== */
  await t("signed-in orders link to the account; /api/account/orders is per user; customers aren't admins", async () => {
    const PW = "correct-horse-battery";
    const reg = async (email) => {
      clearDevOutbox();
      assert.equal((await call("POST", "/api/auth/register", { body: { name: "U One", email, password: PW } })).status, 201);
      const m = devOutbox().find((x) => x.to === email);
      const tok = decodeURIComponent(m.text.match(/token=([^\s&]+)/)[1]);
      assert.equal((await call("POST", "/api/auth/verify", { body: { token: tok } })).status, 200);
      const jar = {}; const l = await call("POST", "/api/auth/login", { body: { email, password: PW }, jar }); assert.equal(l.status, 200, l.text);
      return jar;
    };
    const u1 = await reg("one@acct.test"), u2 = await reg("two@acct.test");
    assert.equal((await call("GET", "/api/account/orders")).status, 401);
    await addToCart(u1, cheap, 1);
    const o = await checkout(u1); assert.equal(o.status, 201, o.text);
    const mine = await call("GET", "/api/account/orders", { jar: u1 });
    assert.equal(mine.json.items.length, 1); assert.equal(mine.json.items[0].id, o.json.order.id);
    assert.deepEqual(Object.keys(mine.json.items[0].address).sort(), ["city", "country", "fullName", "pincode", "state"]);
    assert.equal((await call("GET", "/api/account/orders", { jar: u2 })).json.items.length, 0);
    assert.equal((await call("GET", `/api/orders/${o.json.order.id}`, { jar: u1 })).status, 200);
    assert.equal((await call("GET", `/api/orders/${o.json.order.id}`, { jar: u2 })).status, 404);
    assert.equal((await call("GET", "/api/admin/orders", { jar: u1 })).status, 403);
  });

  /* ============================== misc ============================== */
  await t("newsletter: dedupe + validate + honeypot; contact: stored, sanitised, acknowledged by mail, rate limited", async () => {
    const sub = (email, extra = {}) => call("POST", "/api/newsletter", { body: { email, ...extra } });
    assert.equal((await sub("Fan@Example.com")).status, 200);
    assert.deepEqual((await sub("fan@example.com")).json, { ok: true });
    assert.equal((await sub("not-an-email")).status, 422);
    assert.equal((await sub("bot@example.com", { website: "http://spam" })).status, 200);
    const list = (await call("GET", "/api/admin/subscribers", { admin: true })).json;
    assert.equal(list.emails.filter((e) => e === "fan@example.com").length, 1);
    assert.ok(!list.emails.includes("bot@example.com"));
    assert.equal((await call("GET", "/api/admin/subscribers")).status, 401);

    clearDevOutbox();
    const body = { name: "Ravi <b>K</b>", email: "Ravi@Example.com", message: "Where is my order? <script>alert(1)</script>Thanks", orderNumber: orderA.number };
    const c1 = await call("POST", "/api/contact", { body });
    assert.equal(c1.status, 200, c1.text);
    const row = await db.first("SELECT * FROM contact_messages WHERE email = 'ravi@example.com'");
    assert.ok(row && row.name === "Ravi K" && !row.message.includes("<script>") && row.message.includes("Where is my order"));
    await flush();
    const ack = devOutbox().find((m) => m.to === "ravi@example.com");
    assert.ok(ack && /received your message/i.test(ack.text), "acknowledgement mailed");
    assert.equal((await call("POST", "/api/contact", { body: { name: "A", email: "bad", message: "hello there" } })).status, 422);
    assert.equal((await call("POST", "/api/contact", { body: { name: "A", email: "a@b.co", message: "hi" } })).status, 422);
    assert.equal((await call("POST", "/api/contact", { body: { name: "A", email: "a@b.co", message: "x".repeat(4001) } })).status, 422);
    assert.equal((await call("GET", "/api/admin/contact-messages")).status, 401);
    assert.ok((await call("GET", "/api/admin/contact-messages", { admin: true })).json.items.some((m) => m.email === "ravi@example.com"));
    let last;
    for (let i = 0; i < 7; i++) last = await handle(new Request("http://localhost/api/contact", { method: "POST", headers: { "x-forwarded-for": "203.0.113.9", "content-type": "application/json", "x-tenant": "demo" }, body: JSON.stringify({ name: "Z", email: `z${i}@spam.test`, message: "hello hello" }) }), svc);
    assert.equal(last.status, 429);
  });

  await t("ads: config, validated creatives, direct rotation, event counting, safe click redirect, ads.txt, sponsored flag", async () => {
    const cfg0 = (await call("GET", "/api/ads/config")).json;
    assert.ok(Array.isArray(cfg0.placements) && cfg0.adsTxt === undefined);
    assert.equal((await call("GET", "/api/admin/ads")).status, 401);
    const put = await call("PUT", "/api/admin/ads", { admin: true, body: { adsTxt: "google.com, pub-1, DIRECT, f08c47fec0942fa0\n", google: { enabled: true, adsenseClientId: "ca-pub-1234567890123456" }, placements: [{ id: "home.afterHero", enabled: true, provider: "direct", desktop: "leaderboard", mobile: "mobile_banner" }] } });
    assert.equal(put.status, 200, put.text);
    assert.equal((await call("PUT", "/api/admin/ads", { admin: true, body: { google: { adsenseClientId: "bad id" } } })).status, 422);
    assert.equal((await call("PUT", "/api/admin/ads", { admin: true, body: { placements: [{ id: "checkout.top", enabled: true, provider: "direct", desktop: "leaderboard", mobile: "leaderboard" }] } })).status, 422, "no checkout placement exists");
    assert.equal((await call("PUT", "/api/admin/ads", { admin: true, body: { cspAllowlist: ["http://insecure.test"] } })).status, 422);
    const txt = await call("GET", "/ads.txt");
    assert.equal(txt.status, 200); assert.ok(txt.headers.get("content-type").startsWith("text/plain")); assert.ok(txt.text.includes("f08c47fec0942fa0"));

    const mk = (over = {}) => ({ name: "Spring", sponsor: "Acme", placements: ["home.afterHero"], mediaUrl: "https://cdn.example.com/a.jpg", alt: "Acme", link: "https://acme.example.com/spring?x=1", weight: 3, ...over });
    for (const link of ["javascript:alert(1)", "//evil.test/x", "data:text/html,hi", "ftp://x.test/a", "https://user:pw@evil.test/"]) assert.equal((await call("POST", "/api/admin/ads/creatives", { admin: true, body: mk({ link }) })).status, 422, link);
    assert.equal((await call("POST", "/api/admin/ads/creatives", { admin: true, body: mk({ mediaUrl: "http://x.test/a.jpg" }) })).status, 422);
    const cr = await call("POST", "/api/admin/ads/creatives", { admin: true, body: mk() });
    assert.equal(cr.status, 201, cr.text);
    const id = cr.json.id;
    const rel = await call("POST", "/api/admin/ads/creatives", { admin: true, body: mk({ name: "Rel", link: "/c/phones", active: false }) });
    assert.equal(rel.status, 201);
    const dir = await call("GET", "/api/ads/direct?placement=home.afterHero&device=desktop");
    assert.equal(dir.json.ad.id, id); assert.equal(dir.json.ad.clickUrl, `/api/ads/${id}/click`); assert.equal(dir.json.ad.link, undefined);
    assert.equal((await call("GET", "/api/ads/direct?placement=cart.bottom")).json.ad, null);
    assert.equal((await call("GET", "/api/ads/direct?placement=bogus")).status, 422);
    assert.equal((await call("POST", "/api/ads/event", { body: { kind: "impression", adId: id, placement: "home.afterHero" } })).status, 204);
    assert.equal((await call("POST", "/api/ads/event", { body: { kind: "impression", adId: "ad_made_up", placement: "home.afterHero" } })).status, 204);
    const click = await call("GET", `/api/ads/${id}/click`);
    assert.equal(click.status, 302); assert.equal(click.headers.get("location"), "https://acme.example.com/spring?x=1");
    assert.equal((await call("GET", "/api/ads/ad_made_up/click")).status, 404);
    const stats = (await call("GET", "/api/admin/ads/stats", { admin: true })).json;
    const s = stats.creatives.find((x) => x.id === id);
    assert.equal(s.impressions, 1); assert.equal(s.clicks, 1); assert.equal(s.ctr, 1);
    assert.ok(!stats.creatives.some((x) => x.id === "ad_made_up"));
    const relClick = await call("GET", `/api/ads/${rel.json.id}/click`);
    assert.equal(relClick.status, 302); assert.ok(/^https?:\/\/[^/]+\/c\/phones$/.test(relClick.headers.get("location")), relClick.headers.get("location"));
    assert.equal((await call("PUT", `/api/admin/ads/creatives/${id}`, { admin: true, body: mk({ name: "Spring 2" }) })).json.name, "Spring 2");
    assert.equal((await call("DELETE", `/api/admin/ads/creatives/${id}`, { admin: true })).status, 204);
    assert.equal((await call("GET", `/api/ads/${id}/click`)).status, 404);

    const pid = pricey.id;
    assert.equal((await call("PATCH", `/api/admin/products/${pid}/sponsored`, { body: { sponsored: true } })).status, 401);
    assert.equal((await call("PATCH", "/api/admin/products/nope/sponsored", { admin: true, body: { sponsored: true } })).status, 404);
    assert.equal((await call("PATCH", `/api/admin/products/${pid}/sponsored`, { admin: true, body: { sponsored: true } })).json.sponsored, true);
    assert.ok((await call("GET", "/api/ads/sponsored?limit=6")).json.items.some((p) => p.id === pid && p.sponsored));
    assert.equal((await call("PATCH", `/api/admin/products/${pid}/sponsored`, { admin: true, body: { sponsored: false } })).json.sponsored, false);
    assert.equal((await call("GET", "/api/ads/sponsored")).json.items.length, 0);
  });

  await t("admin product writes are read-only (409) and need admin", async () => {
    assert.equal((await call("POST", "/api/admin/products", { body: {} })).status, 401);
    const r = await call("POST", "/api/admin/products", { admin: true, body: { title: "x" } });
    assert.equal(r.status, 409); assert.equal(r.json.error.code, "read_only_source");
    assert.equal((await call("DELETE", "/api/admin/products/abc", { admin: true })).status, 409);
  });

  /* ============================== SSE ============================== */
  await t("SSE /api/events: admin only, tenant filtered, pushes order.created, comment on connect", async () => {
    assert.equal((await call("GET", "/api/events")).status, 401);
    const open = async (tenant) => {
      const res = await handle(new Request("http://localhost/api/events", { headers: { "x-admin-key": svc.env.ADMIN_KEY, "x-tenant": tenant, "x-forwarded-for": `10.9.9.${ipN++ % 250}` } }), svc);
      assert.equal(res.status, 200); assert.match(res.headers.get("content-type"), /text\/event-stream/);
      const reader = res.body.getReader(); const dec = new TextDecoder();
      let buf = "";
      const readUntil = async (re, ms = 1500) => {
        const end = Date.now() + ms;
        while (!re.test(buf) && Date.now() < end) {
          const r = await Promise.race([reader.read(), new Promise((x) => setTimeout(() => x(null), 100))]);
          if (r && r.value) buf += dec.decode(r.value);
          if (r?.done) break;
        }
        return re.test(buf);
      };
      return { readUntil, get buf() { return buf; }, close: () => reader.cancel() };
    };
    const a = await open("demo"), b = await open("other");
    assert.ok(await a.readUntil(/: connected/));
    const jar = {}; await addToCart(jar, cheap, 1);
    const o = await checkout(jar); assert.equal(o.status, 201);
    assert.ok(await a.readUntil(/"type":"order\.created"/), a.buf);
    assert.ok(a.buf.includes(o.json.order.id));
    assert.ok(!(await b.readUntil(/order\.created/, 400)), "other tenant must not receive it");
    await a.close(); await b.close();
  });

  await t("no secrets or card data in logs", async () => {
    const all = logged.join("\n");
    for (const s of ["rzp_secret_value", "whsec_test", "4242 4242", "4242424242424242", svc.env.SESSION_SECRET, svc.env.ADMIN_KEY]) assert.ok(!all.includes(s), `log contains ${s}`);
  });
} finally {
  console.log = realLog; console.error = realErr; console.warn = realWarn;
  say(`\n${passed} passed${process.exitCode ? ", with failures" : ""}`);
  setImmediate(() => process.exit(process.exitCode ?? 0));
}
