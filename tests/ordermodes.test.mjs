// Order modes tests: chat orders (WhatsApp/Telegram/UPI/link), config validation, owner's own payment provider (Razorpay/Stripe), webhooks. In-process, gateways mocked.
// Run: npx tsc -p tsconfig.json && node tests/ordermodes.test.mjs      (set LOOQ_DIST=<dir> to test a different build output)
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = process.env.LOOQ_DIST ? resolve(process.env.LOOQ_DIST) : resolve(root, "dist");
const dist = (p) => import(pathToFileURL(resolve(distDir, p)).href);
const { handle } = await dist("app.js");
const { NodeSqlite } = await dist("storage/sqlite.js");
const { MemoryKv } = await dist("storage/kv.js");
const { createTenant, tenantBySlug } = await dist("tenancy/tenants.js");
const { onEvent } = await dist("services.js");
const { resetCatalog } = await dist("catalog/service.js");

const db = new NodeSqlite(":memory:");
db.migrate(resolve(root, "migrations"));
const pending = [];
const svc = {
  env: { NODE_ENV: "development", TRUST_PROXY: "true", ADMIN_KEY: "test-admin-key-123", SESSION_SECRET: "s".repeat(48), PUBLIC_API_URL: "http://api.test", MAILER: "console", ALLOW_TENANT_HEADER: "true", DEFAULT_TENANT: "demo" },
  db, kv: new MemoryKv(), waitUntil: (p) => { pending.push(p.catch(() => {})); },
};
const flush = async () => { for (let i = 0; i < 4 && pending.length; i++) await Promise.all(pending.splice(0)); };

const logged = [];
const realLog = console.log, realErr = console.error, realWarn = console.warn;
console.log = (...a) => { logged.push(a.join(" ")); };
console.error = (...a) => { logged.push(a.join(" ")); };
console.warn = () => {};
const say = (s) => realLog(s);

const events = [];
onEvent(async (_s, e) => { events.push(e); });
const evCount = (type, orderId) => events.filter((e) => e.type === type && e.orderId === orderId).length;

/* ---- gateway mocks: nothing real is ever called ---- */
const realFetch = globalThis.fetch;
const gw = { calls: [], rzpSeq: 0, stripeSeq: 0, fail: false };
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url === "https://api.razorpay.com/v1/orders") {
    gw.calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (gw.fail) return new Response("{}", { status: 500 });
    const b = JSON.parse(init.body);
    return new Response(JSON.stringify({ id: `order_OWN${++gw.rzpSeq}`, amount: b.amount, currency: b.currency }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.stripe.com/v1/checkout/sessions") {
    gw.calls.push({ url, headers: init.headers, form: new URLSearchParams(init.body) });
    if (gw.fail) return new Response("{}", { status: 500 });
    const id = `cs_test_OWN${++gw.stripeSeq}`;
    return new Response(JSON.stringify({ id, url: `https://checkout.stripe.com/c/pay/${id}` }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (/razorpay|stripe/.test(url)) throw new Error(`unexpected gateway call ${url}`);
  return realFetch(input, init);
};

let ipN = 0;
async function call(method, path, { body, headers = {}, tenant = "demo", admin = false, raw } = {}) {
  const h = { "x-forwarded-for": `10.9.${Math.floor(ipN / 250)}.${ipN++ % 250}`, "x-tenant": tenant, ...headers };
  if (admin) h["x-admin-key"] = svc.env.ADMIN_KEY;
  if (body !== undefined && raw === undefined) h["content-type"] = "application/json";
  const res = await handle(new Request(`http://localhost${path}`, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), redirect: "manual" }), svc);
  await flush();
  const text = await res.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, json: j, text, headers: res.headers };
}
let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; say(`  ok  ${name}`); }
  catch (e) { say(`FAIL  ${name}\n${e.stack}`); process.exitCode = 1; }
}

const putCfg = (orderModes, tenant = "demo") => call("PUT", "/api/admin/storefront", { admin: true, tenant, body: { orderModes } });
const getModes = async (tenant = "demo") => (await call("GET", "/api/storefront", { tenant })).json.orderModes;
const adminOrder = (id, tenant = "demo") => call("GET", `/api/admin/orders/${id}`, { admin: true, tenant });
const patchStatus = (id, status, tenant = "demo") => call("PATCH", `/api/admin/orders/${id}/status`, { admin: true, tenant, body: { status } });
const byRef = async (ref, tenant = "demo") => (await call("GET", `/api/admin/orders?q=${ref}`, { admin: true, tenant })).json.items;
const GOOD = { whatsapp: { enabled: true, number: "919876543210" }, telegram: { enabled: true, username: "my_shop_bot" } };
const S = { rzpSecret: "RzpSecretValue1234567890", rzpHook: "rzp-hook-secret-9876", stripeSecret: "sk_test_AbCdEfGhIjKlMnOpQrSt", stripeHook: "whsec_AbCdEfGhIjKlMnOpQrSt1234" };

/* ---- products from the demo catalogue ---- */
const page = (await call("GET", "/api/products?limit=60")).json;
const roomy = (p, n) => p.variants[0].stock > n;
const cheap = page.items.find((p) => p.price < 1000 && roomy(p, 50));
const pricey = page.items.find((p) => p.price > 3000 && roomy(p, 10));
assert.ok(cheap && pricey, "demo products");
const V = (p) => p.variants[0];
const stockOf = async (p) => Number((await call("GET", `/api/products/${p.id}`)).json.variants[0].stock);
const shipping = (subtotal) => (subtotal >= 1999 ? 0 : 99);
let refN = 0;
const newRef = () => `LQ-T${String(++refN).padStart(5, "0")}`;
const CUSTOMER = { name: "Asha Verma", phone: "+91 98765 43210", address: "12 MG Road, Bengaluru 560001", note: "Call before delivery" };
const line = (p, qty = 1) => ({ productId: p.id, variantId: V(p).id, qty });
const chatBody = (over = {}) => ({ ref: newRef(), channel: "whatsapp", items: [line(cheap, 2)], customer: CUSTOMER, ...over });
const ownBody = (over = {}) => ({ ref: newRef(), items: [line(cheap, 1)], customer: CUSTOMER, ...over });
const rzpEvent = (order, gwOrderId, { amount, event = "payment.captured", payId = "pay_OWN1" } = {}) => JSON.stringify({ event, payload: { payment: { entity: { id: payId, order_id: gwOrderId, amount: amount ?? Math.round(order.total * 100), currency: "INR", notes: { order: order.id } } } } });
const rzpSig = (raw, secret = S.rzpHook) => createHmac("sha256", secret).update(raw).digest("hex");
const stripeEvent = (order, sessionId, { amount, paymentStatus = "paid", type = "checkout.session.completed" } = {}) => JSON.stringify({ id: "evt_1", type, data: { object: { id: sessionId, client_reference_id: order.id, payment_status: paymentStatus, amount_total: amount ?? Math.round(order.total * 100), currency: "inr", payment_intent: "pi_OWN1" } } });
const stripeSig = (raw, { secret = S.stripeHook, t = Math.floor(Date.now() / 1000), extra = [] } = {}) => `t=${t},${[...extra, `v1=${createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}`].join(",")}`;
let stripeCase;

try {
  const demo = await tenantBySlug(svc, "demo");
  resetCatalog(demo.id);
  const demoId = demo.id;

  /* ============================== config validation ============================== */
  await t("defaults: hosted only, chat/ownPayment off, nothing secret", async () => {
    const m = await getModes();
    assert.equal(m.hosted.enabled, true); assert.equal(m.chat.enabled, false); assert.equal(m.ownPayment.enabled, false);
    assert.equal(m.ownPayment.secretConfigured, false);
  });

  await t("config PUT: WhatsApp number / Telegram username rules", async () => {
    for (const number of ["+919876543210", "98765 43210", "1234567", "1234567890123456", "abc12345678"]) assert.equal((await putCfg({ chat: { whatsapp: { number } } })).status, 422, `number ${number}`);
    for (const username of ["@my_shop_bot", "abcd", "has space1", "x".repeat(33), "bad-dash1"]) assert.equal((await putCfg({ chat: { telegram: { username } } })).status, 422, `username ${username}`);
    const ok = await putCfg({ chat: { enabled: true, ...GOOD } });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.orderModes.chat.whatsapp.number, "919876543210");
    assert.equal(ok.json.orderModes.chat.enabled, true);
  });

  await t("config PUT: chat needs a valid channel; at least one mode stays enabled", async () => {
    await putCfg({ chat: { enabled: false } });
    const noNumber = await putCfg({ chat: { enabled: true, whatsapp: { enabled: true, number: "" }, telegram: { enabled: false, username: "" } } });
    assert.equal(noNumber.status, 422); assert.match(noNumber.json.error.message, /number|channel/i);
    assert.equal((await putCfg({ chat: { enabled: true, whatsapp: { enabled: false }, telegram: { enabled: false } } })).status, 422);
    assert.equal((await putCfg({ chat: { enabled: true, whatsapp: { enabled: false }, telegram: { enabled: true, username: "" } } })).status, 422);
    assert.equal((await putCfg({ hosted: { enabled: false } })).status, 422, "hosted off with nothing else on");
    assert.equal((await putCfg({ chat: { enabled: true, ...GOOD }, hosted: { enabled: false } })).status, 200, "chat only is fine");
    assert.equal((await putCfg({ chat: { enabled: false } })).status, 422, "turning the last mode off is refused");
    assert.equal((await putCfg({ hosted: { enabled: true } })).status, 200);
  });

  await t("config PUT: templates - length, control chars, only documented placeholders", async () => {
    const bad = await putCfg({ chat: { template: "Hi {{store_name}} {{owner_secret}} {{ cart_total }}" } });
    assert.equal(bad.status, 422); assert.match(JSON.stringify(bad.json.error), /owner_secret/); assert.match(JSON.stringify(bad.json.error), /cart_total/);
    assert.equal((await putCfg({ chat: { confirmation: "Thanks {{nope}}" } })).status, 422);
    assert.equal((await putCfg({ chat: { template: "x".repeat(2001) } })).status, 422);
    assert.equal((await putCfg({ chat: { template: "" } })).status, 422, "template can't be empty");
    assert.equal((await putCfg({ chat: { template: "{{store_name}}".padEnd(2000, "x") } })).status, 200);
    const ctl = await putCfg({ chat: { template: "Hi\u0007\u0000 {{ store_name }}\r\nOrder {{order_ref}}\tok", confirmation: "Done\u001b[31m {{store_name}}" } });
    assert.equal(ctl.status, 200, ctl.text);
    assert.equal(ctl.json.orderModes.chat.template, "Hi {{ store_name }}\nOrder {{order_ref}}\tok");
    assert.equal(ctl.json.orderModes.chat.confirmation, "Done[31m {{store_name}}");
    for (const p of ["store_name", "order_ref", "items", "total", "customer_name", "customer_phone", "customer_address", "note", "order_link"]) assert.equal((await putCfg({ chat: { template: `{{${p}}}` } })).status, 200, p);
  });

  await t("config PUT: UPI id, payment link, publishable key rules; secrets are refused", async () => {
    for (const upiId of ["shop", "shop@", "@bank", "shop@ban1k", "a@b", "sh op@okbank", "shop@@okbank"]) assert.equal((await putCfg({ ownPayment: { upiId } })).status, 422, upiId);
    for (const paymentLink of ["http://pay.example.com/x", "javascript:alert(1)", "//pay.example.com", "ftp://x.y/z", "https://user:pw@pay.example.com/x", "https://nodot/x"]) assert.equal((await putCfg({ ownPayment: { paymentLink } })).status, 422, paymentLink);
    for (const publishableKey of ["sk_live_abcdefghijklmnop", "sk_test_abcdefghijklmnop", "rk_live_abcdefghijklmnop", "rzp_live_secret", "rzp_test_mysecretvalue12", "whsec_abcdefghijkl", "bad key!", "x".repeat(201)]) {
      assert.equal((await putCfg({ ownPayment: { publishableKey } })).status, 422, publishableKey);
    }
    assert.equal((await putCfg({ ownPayment: { provider: "razorpay", publishableKey: "pk_test_abcdefghijklmnop" } })).status, 422, "stripe key for razorpay");
    assert.equal((await putCfg({ ownPayment: { provider: "stripe", publishableKey: "rzp_test_ABCDEF123456" } })).status, 422, "razorpay key for stripe");
    assert.equal((await putCfg({ ownPayment: { provider: "razorpay", publishableKey: "RzpSecretValue1234567890" } })).status, 422, "bare 24-char secret has no rzp_ prefix");
    assert.equal((await putCfg({ ownPayment: { enabled: true, provider: "upi", upiId: "" } })).status, 422, "upi needs an id");
    assert.equal((await putCfg({ ownPayment: { enabled: true, provider: "link", paymentLink: "" } })).status, 422, "link needs a link");
    assert.equal((await putCfg({ ownPayment: { enabled: true, provider: "none" } })).status, 422);
    const m = await getModes();
    assert.equal(m.ownPayment.enabled, false); assert.equal(m.ownPayment.upiId, "", "rejected writes leave no trace");
    assert.equal((await putCfg({ ownPayment: { provider: "upi", upiId: "shop.name-1@okbank", paymentLink: "https://pay.example.com/p/abc" } })).status, 200);
  });

  await t("config PUT: ownPayment.secretConfigured is server-controlled", async () => {
    const r = await putCfg({ ownPayment: { secretConfigured: true } });
    assert.equal(r.status, 200); assert.equal(r.json.orderModes.ownPayment.secretConfigured, false);
    assert.equal((await getModes()).ownPayment.secretConfigured, false);
    const stored = await db.first("SELECT value_json FROM docs WHERE tenant_id = ? AND key = 'storefront:config'", demoId);
    assert.ok(!/secretConfigured/.test(stored.value_json), "never persisted from the config PUT");
  });

  await t("Medusa / hosted-Medusa stores are forced to hosted only", async () => {
    await createTenant(svc, "med", "Medusa Shop", { source: { kind: "medusa", medusa: { baseUrl: "https://m.example.com", publishableKey: "pk_x" } } });
    const g = await call("GET", "/api/storefront", { tenant: "med" });
    assert.equal(g.json.orderModes.hosted.enabled, true); assert.equal(g.json.orderModes.chat.enabled, false); assert.equal(g.json.orderModes.ownPayment.enabled, false);
    const r = await putCfg({ chat: { enabled: true, ...GOOD } }, "med");
    assert.equal(r.status, 422); assert.equal(r.json.error.code, "order_modes_hosted_only");
    assert.equal((await call("POST", "/api/orders/chat", { tenant: "med", body: chatBody() })).status, 409);
    await createTenant(svc, "hmed", "Hosted Medusa", { source: { kind: "gsheet" }, hostedMedusa: true });
    assert.equal((await putCfg({ ownPayment: { enabled: true, provider: "upi", upiId: "a.b@okbank" } }, "hmed")).status, 422);
  });

  /* ============================== chat orders ============================== */
  await t("POST /api/orders/chat: disabled mode refused, tampered prices ignored, order visible to the owner", async () => {
    await putCfg({ chat: { enabled: false } });
    const off = await call("POST", "/api/orders/chat", { body: chatBody() });
    assert.equal(off.status, 409); assert.equal(off.json.error.code, "order_mode_disabled");
    assert.equal((await putCfg({ chat: { enabled: true, whatsapp: { enabled: true, number: "919876543210" }, telegram: { enabled: false, username: "" } } })).status, 200);
    assert.equal((await call("POST", "/api/orders/chat", { body: chatBody({ channel: "telegram" }) })).status, 409, "telegram channel is off");

    const before = await stockOf(cheap);
    const body = chatBody({ total: 1, subtotal: 1, items: [{ ...line(cheap, 2), price: 0.01, unitPrice: 0.01, lineTotal: 0.02 }] });
    const created0 = events.filter((e) => e.type === "order.created").length;
    const r = await call("POST", "/api/orders/chat", { body });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.ref, body.ref); assert.match(r.json.orderNumber, /^LQ-\d+$/); assert.ok(r.json.token.length > 20);
    const sub = V(cheap).price * 2;
    assert.equal(r.json.total, sub + shipping(sub), "client total ignored");
    const list = await call("GET", "/api/admin/orders?limit=100", { admin: true });
    const row = list.json.items.find((o) => o.number === r.json.orderNumber);
    assert.ok(row, "listed in the owner's admin orders");
    assert.equal(row.paymentMethod, "chat"); assert.equal(row.status, "pending"); assert.equal(row.paymentStatus, "unpaid");
    assert.equal(row.total, sub + shipping(sub)); assert.equal(row.lines[0].unitPrice, V(cheap).price); assert.equal(row.lines[0].lineTotal, sub);
    assert.equal(row.address.fullName, "Asha Verma");
    assert.equal((await byRef(body.ref)).length, 1, "findable by the ref in the shopper's message");
    assert.equal(await stockOf(cheap), before, "stock is not reserved for chat orders");
    assert.equal(events.filter((e) => e.type === "order.created").length, created0 + 1);
    assert.equal(evCount("order.created", row.id), 1);
    const pub = await call("GET", `/api/orders/${row.id}`, { headers: { "x-order-token": r.json.token } });
    assert.equal(pub.status, 200); assert.ok(!pub.text.includes("98765") && !pub.text.includes("MG Road"), "PII stays out of the public view");
    assert.equal((await call("GET", `/api/orders/${row.id}`, { headers: { "x-order-token": "nope" } })).status, 404);
  });

  await t("chat order: unknown item, missing option, oversell and bad input are rejected; text is sanitised", async () => {
    const bad = async (over, status) => { const r = await call("POST", "/api/orders/chat", { body: chatBody(over) }); assert.equal(r.status, status, `${JSON.stringify(over).slice(0, 80)} -> ${r.text}`); return r; };
    await bad({ items: [{ productId: "no-such", variantId: "x", qty: 1 }] }, 409);
    await bad({ items: [] }, 422);
    await bad({ items: [line(cheap, 0)] }, 422);
    await bad({ items: [line(cheap, 100)] }, 422);
    await bad({ items: [{ qty: 1 }] }, 422);
    await bad({ items: [{ productId: cheap.id, variantId: "bogus", qty: 1 }] }, 422);
    await bad({ ref: "x" }, 422);
    await bad({ ref: "bad ref!!" }, 422);
    await bad({ channel: "sms" }, 422);
    await bad({ customer: { phone: "abc" } }, 422);
    await bad({ customer: { note: "n".repeat(501) } }, 422);
    const limited = page.items.find((p) => p.variants[0].stock > 0 && p.variants[0].stock < 99);
    if (limited) await bad({ items: [line(limited, V(limited).stock + 1)] }, 409);
    const single = page.items.find((p) => p.variants.length === 1 && p.variants[0].stock > 10 && p.price < 1900);
    const multi = page.items.find((p) => p.variants.length > 1 && p.variants[0].stock > 10);
    assert.ok(single, "a single-variant demo product");
    if (multi) await bad({ items: [{ handle: multi.handle, qty: 1 }] }, 422); // option required when the product has several
    const r = await call("POST", "/api/orders/chat", { body: chatBody({ items: [{ handle: single.handle, qty: 1 }, { handle: single.handle, qty: 2 }], customer: { name: "<b>Bob</b><script>alert(1)</script>\u0007", address: "<img src=x onerror=alert(1)>Street 5", note: "hi" } }) });
    assert.equal(r.status, 201, r.text);
    const o = (await adminOrder((await byRef(r.json.ref))[0].id)).json;
    assert.equal(o.lines.length, 1); assert.equal(o.lines[0].qty, 3, "same variant merged");
    assert.ok(!/<|script/i.test(JSON.stringify([o.address, o.note])), JSON.stringify(o.address));
    assert.equal(o.address.fullName, "Bob");
  });

  await t("chat order: idempotent on ref; a guessed ref without the same body gets nothing", async () => {
    const body = chatBody();
    const a = await call("POST", "/api/orders/chat", { body });
    const n = (await db.first("SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ?", demoId)).n;
    const b = await call("POST", "/api/orders/chat", { body });
    assert.equal(a.status, 201); assert.equal(b.status, 200);
    assert.equal(b.json.orderNumber, a.json.orderNumber); assert.equal(b.json.token, a.json.token);
    assert.equal((await db.first("SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ?", demoId)).n, n, "no second order");
    const squat = await call("POST", "/api/orders/chat", { body: { ...body, items: [line(pricey, 1)] } });
    assert.equal(squat.status, 409); assert.equal(squat.json.error.code, "ref_conflict"); assert.ok(!squat.text.includes(a.json.token));
    const pb = chatBody();
    const rs = await Promise.all([1, 2, 3].map(() => call("POST", "/api/orders/chat", { body: pb })));
    assert.equal(new Set(rs.map((r) => r.json.orderNumber)).size, 1, "parallel duplicates collapse");
    assert.equal((await db.first("SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND idempotency_key = ?", demoId, `chat:${pb.ref}`)).n, 1);
    assert.equal((await db.first("SELECT idempotency_key FROM orders WHERE tenant_id = ? AND number = ?", demoId, a.json.orderNumber)).idempotency_key, `chat:${body.ref}`, "own namespace, can't collide with checkout Idempotency-Keys");
  });

  await t("chat order: rate limit 10/min per IP, body size capped", async () => {
    const h = { "x-forwarded-for": "203.0.113.77" };
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await call("POST", "/api/orders/chat", { body: chatBody(), headers: h })).status);
    assert.equal(codes.filter((c) => c === 201).length, 10, codes.join());
    assert.deepEqual(codes.slice(10), [429, 429]);
    const huge = await call("POST", "/api/orders/chat", { raw: JSON.stringify({ ...chatBody(), pad: "x".repeat(9000) }), headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.78" } });
    assert.equal(huge.status, 413);
  });

  await t("owner manages chat orders: paid emits payment.received once, steps may be skipped; hosted orders keep the strict flow", async () => {
    const mk = async () => { const x = (await call("POST", "/api/orders/chat", { body: chatBody() })).json; return (await byRef(x.ref))[0]; };
    const o = await mk();
    assert.equal(evCount("payment.received", o.id), 0, "never inferred at creation");
    const paid = await patchStatus(o.id, "paid");
    assert.equal(paid.status, 200, paid.text); assert.equal(paid.json.status, "paid"); assert.equal(paid.json.paymentStatus, "paid");
    assert.equal(evCount("payment.received", o.id), 1);
    assert.equal((await patchStatus(o.id, "paid")).status, 200); assert.equal(evCount("payment.received", o.id), 1, "repeat is a no-op");
    for (const s of ["processing", "shipped", "delivered"]) assert.equal((await patchStatus(o.id, s)).json.status, s);
    const s1 = await mk(); assert.equal((await patchStatus(s1.id, "shipped")).json.status, "shipped"); assert.equal((await patchStatus(s1.id, "delivered")).json.status, "delivered");
    assert.equal(evCount("payment.received", s1.id), 0, "delivered doesn't imply payment");
    const s2 = await mk(); assert.equal((await patchStatus(s2.id, "cancelled")).json.status, "cancelled"); assert.equal((await patchStatus(s2.id, "paid")).status, 409);
    const add = await call("POST", "/api/cart/items", { body: line(cheap, 1) });
    const co = await call("POST", "/api/checkout", { headers: { "x-cart-id": add.json.id }, body: { paymentMethod: "cod", address: { fullName: "A B", phone: "9876543210", line1: "1 Road", city: "X", state: "Y", pincode: "560001", country: "IN" } } });
    assert.equal(co.status, 201, co.text);
    assert.equal((await patchStatus(co.json.order.id, "shipped")).status, 409, "hosted COD order: pending -> shipped is still refused");
    assert.equal((await patchStatus(co.json.order.id, "processing")).status, 200);
  });

  await t("UPI / payment-link channels need the matching own-payment mode", async () => {
    await putCfg({ ownPayment: { enabled: false } });
    assert.equal((await call("POST", "/api/orders/chat", { body: chatBody({ channel: "upi" }) })).status, 409);
    assert.equal((await putCfg({ ownPayment: { enabled: true, provider: "upi", upiId: "shop@okbank" } })).status, 200);
    const u = await call("POST", "/api/orders/chat", { body: chatBody({ channel: "upi" }) });
    assert.equal(u.status, 201, u.text);
    const o = (await byRef(u.json.ref))[0];
    assert.equal(o.paymentMethod, "upi"); assert.equal(o.status, "pending"); assert.ok(u.json.total > 0 && u.json.currency);
    assert.equal((await call("POST", "/api/orders/chat", { body: chatBody({ channel: "link" }) })).status, 409, "provider is upi, not link");
    assert.equal((await putCfg({ ownPayment: { provider: "link", paymentLink: "https://pay.example.com/p/abc" } })).status, 200);
    const l = await call("POST", "/api/orders/chat", { body: chatBody({ channel: "link" }) });
    assert.equal(l.status, 201); assert.equal((await byRef(l.json.ref))[0].paymentMethod, "link");
    assert.equal((await call("POST", "/api/orders/chat", { body: chatBody({ channel: "upi" }) })).status, 409);
    await putCfg({ ownPayment: { enabled: false, provider: "none" } });
  });

  /* ============================== owner's payment provider ============================== */
  await t("provider endpoints: admin only, secrets write-only + encrypted, GET never returns them", async () => {
    assert.equal((await call("GET", "/api/admin/payments/provider")).status, 401);
    assert.equal((await call("PUT", "/api/admin/payments/provider", { body: { provider: "razorpay" } })).status, 401);
    const put = await call("PUT", "/api/admin/payments/provider", { admin: true, body: { provider: "razorpay", publishableKey: "rzp_test_ABCDEF123456", secretKey: S.rzpSecret, webhookSecret: S.rzpHook } });
    assert.equal(put.status, 200, put.text);
    assert.deepEqual(put.json, { provider: "razorpay", publishableKey: "rzp_test_ABCDEF123456", secretConfigured: true });
    const get = await call("GET", "/api/admin/payments/provider", { admin: true });
    assert.deepEqual(get.json, { provider: "razorpay", publishableKey: "rzp_test_ABCDEF123456", secretConfigured: true });
    const pubCfg = await call("GET", "/api/storefront");
    assert.equal(pubCfg.json.orderModes.ownPayment.secretConfigured, true);
    for (const body of [put.text, get.text, pubCfg.text, (await call("GET", "/api/admin/storefront", { admin: true })).text]) for (const s of [S.rzpSecret, S.rzpHook]) assert.ok(!body.includes(s), "a secret leaked into a response");
    const doc = await db.first("SELECT value_json FROM docs WHERE tenant_id = ? AND key = 'payments:own'", demoId);
    assert.ok(doc && !doc.value_json.includes(S.rzpSecret) && !doc.value_json.includes(S.rzpHook), "encrypted at rest");
    assert.match(JSON.parse(doc.value_json).secretEnc, /^v1\./);
    const bad = (body) => call("PUT", "/api/admin/payments/provider", { admin: true, body });
    assert.equal((await bad({ provider: "razorpay", secretKey: "rzp_test_ABCDEF123456" })).status, 422, "key id pasted as the secret");
    assert.equal((await bad({ provider: "stripe", secretKey: "pk_test_AbCdEfGhIjKlMnOp" })).status, 422);
    assert.equal((await bad({ provider: "stripe", webhookSecret: "notwhsec" })).status, 422);
    assert.equal((await bad({ provider: "upi", secretKey: "whatever1234567" })).status, 422, "no secrets for upi/link");
    assert.equal((await bad({ provider: "razorpay", secretConfigured: true })).status, 422, "secretConfigured is not writable");
    assert.equal((await bad({ provider: "paypal" })).status, 422);
    assert.equal((await bad({ provider: "razorpay", publishableKey: "sk_live_abcdefghijklmnop" })).status, 422);
    assert.equal((await call("GET", "/api/admin/payments/provider", { admin: true })).json.secretConfigured, true, "failed writes change nothing");
    assert.equal((await bad({ provider: "razorpay", webhookSecret: "another-hook-secret-1" })).json.secretConfigured, true, "omitted secretKey is kept");
    await bad({ provider: "razorpay", webhookSecret: S.rzpHook });
  });

  await t("own-payment Razorpay checkout proof: owner's-secret signature marks paid once; forged or foreign proofs don't", async () => {
    assert.equal((await putCfg({ ownPayment: { enabled: true, provider: "razorpay", publishableKey: "rzp_test_ABCDEF123456" } })).status, 200);
    const body = ownBody();
    const r = await call("POST", "/api/orders/own-payment", { body });
    assert.equal(r.status, 201, r.text);
    const oid = r.json.razorpayOrderId, pay = "pay_PROOF00001";
    const proof = (over = {}) => ({ ref: body.ref, razorpay_order_id: oid, razorpay_payment_id: pay, razorpay_signature: createHmac("sha256", S.rzpSecret).update(`${oid}|${pay}`).digest("hex"), ...over });
    const forged = await call("POST", "/api/orders/own-payment/verify", { body: proof({ razorpay_signature: "b".repeat(64) }) });
    assert.equal(forged.status, 400); assert.equal(forged.json.error.code, "invalid_signature");
    assert.equal((await byRef(body.ref))[0].paymentStatus, "unpaid", "a bad signature never marks paid");
    assert.equal((await call("POST", "/api/orders/own-payment/verify", { body: proof({ razorpay_order_id: "order_SOMEOTHER1" }) })).status, 404, "proof must match this order's gateway order");
    assert.equal((await call("POST", "/api/orders/own-payment/verify", { body: { ref: body.ref } })).status, 422, "missing fields");
    const okR = await call("POST", "/api/orders/own-payment/verify", { body: proof() });
    assert.equal(okR.status, 200, okR.text); assert.equal(okR.json.paid, true);
    const id = (await byRef(body.ref))[0].id;
    assert.equal((await byRef(body.ref))[0].paymentStatus, "paid");
    assert.equal((await call("POST", "/api/orders/own-payment/verify", { body: proof() })).status, 200, "replay is harmless");
    assert.equal(evCount("payment.received", id), 1, "paid exactly once");
  });

  await t("own-payment Razorpay: recomputed total, owner's keys via basic auth, replay is idempotent, gateway failure stores nothing", async () => {
    assert.equal((await putCfg({ ownPayment: { enabled: true, provider: "razorpay", publishableKey: "rzp_test_ABCDEF123456" } })).status, 200);
    gw.calls.length = 0;
    const body = ownBody({ items: [line(pricey, 1)], amount: 1, total: 1 });
    const r = await call("POST", "/api/orders/own-payment", { body });
    assert.equal(r.status, 201, r.text);
    const total = V(pricey).price + shipping(V(pricey).price);
    assert.equal(r.json.total, total);
    assert.equal(r.json.provider, "razorpay"); assert.equal(r.json.keyId, "rzp_test_ABCDEF123456"); assert.match(r.json.razorpayOrderId, /^order_OWN/); assert.equal(r.json.amount, Math.round(total * 100));
    assert.equal(gw.calls.length, 1);
    assert.equal(gw.calls[0].headers.authorization, `Basic ${Buffer.from(`rzp_test_ABCDEF123456:${S.rzpSecret}`).toString("base64")}`);
    assert.equal(gw.calls[0].body.amount, Math.round(total * 100), "gateway amount comes from the catalogue, not the client");
    assert.equal(gw.calls[0].body.currency, "INR");
    assert.ok(!JSON.stringify(r.json).includes(S.rzpSecret));
    const row = (await byRef(body.ref))[0];
    assert.equal(row.paymentMethod, "own_razorpay"); assert.equal(row.status, "pending"); assert.equal(row.paymentStatus, "unpaid");
    const again = await call("POST", "/api/orders/own-payment", { body });
    assert.equal(again.status, 200); assert.equal(again.json.razorpayOrderId, r.json.razorpayOrderId); assert.equal(again.json.keyId, r.json.keyId); assert.equal(gw.calls.length, 1, "no second gateway order");
    gw.fail = true;
    const fb = ownBody();
    assert.equal((await call("POST", "/api/orders/own-payment", { body: fb })).status, 503);
    assert.equal((await byRef(fb.ref)).length, 0, "gateway down: nothing stored");
    gw.fail = false;
    assert.equal((await call("POST", "/api/orders/own-payment", { body: fb })).status, 201, "retry with the same ref works");
    assert.equal((await call("POST", "/api/orders/own-payment", { body: ownBody({ items: [] }) })).status, 422);
    assert.equal((await call("POST", "/api/orders/own-payment", { body: ownBody({ items: [{ productId: "zzz", variantId: "z", qty: 1 }] }) })).status, 409);
  });

  await t("own-payment: missing keys => 503 not configured; mode off => 409", async () => {
    await call("PUT", "/api/admin/payments/provider", { admin: true, body: { provider: "razorpay", secretKey: "" } });
    assert.equal((await call("GET", "/api/admin/payments/provider", { admin: true })).json.secretConfigured, false);
    const r = await call("POST", "/api/orders/own-payment", { body: ownBody() });
    assert.equal(r.status, 503); assert.match(r.json.error.message, /not configured/i);
    await call("PUT", "/api/admin/payments/provider", { admin: true, body: { provider: "razorpay", secretKey: S.rzpSecret } });
    await putCfg({ ownPayment: { enabled: false } });
    assert.equal((await call("POST", "/api/orders/own-payment", { body: ownBody() })).status, 409);
    await putCfg({ ownPayment: { enabled: true } });
  });

  /* ============================== webhooks ============================== */
  await t("Razorpay webhook: signature accepted / rejected, idempotent, amount + order checks", async () => {
    const body = ownBody();
    const r = await call("POST", "/api/orders/own-payment", { body });
    assert.equal(r.status, 201, r.text);
    const row = (await byRef(body.ref))[0];
    const url = `/webhooks/tenant-payments/${demoId}/razorpay`;
    const raw = rzpEvent(row, r.json.razorpayOrderId);
    const post = (rawBody, sig, path = url) => call("POST", path, { raw: rawBody, headers: { "content-type": "application/json", ...(sig === null ? {} : { "x-razorpay-signature": sig }) }, tenant: "no-such-tenant" });
    assert.equal((await post(raw, null)).status, 401, "missing signature");
    assert.equal((await post(raw, "0".repeat(64))).status, 401, "wrong signature");
    assert.equal((await post(raw, rzpSig(raw, "not-the-secret"))).status, 401, "signed with another secret");
    assert.equal((await post(raw.replace("pay_OWN1", "pay_OWN9"), rzpSig(raw))).status, 401, "tampered body");
    assert.equal((await adminOrder(row.id)).json.paymentStatus, "unpaid");
    const lowRaw = rzpEvent(row, r.json.razorpayOrderId, { amount: 100 });
    const low = await post(lowRaw, rzpSig(lowRaw)); assert.equal(low.status, 200); assert.equal(low.json.ignored, "amount_mismatch");
    const wrongOrd = rzpEvent(row, "order_SOMEONEELSE"); assert.equal((await post(wrongOrd, rzpSig(wrongOrd))).json.ignored, "unknown_order");
    assert.equal((await adminOrder(row.id)).json.paymentStatus, "unpaid");
    const ok = await post(raw, rzpSig(raw));
    assert.equal(ok.status, 200, ok.text);
    const paid = (await adminOrder(row.id)).json;
    assert.equal(paid.paymentStatus, "paid"); assert.equal(paid.status, "paid"); assert.equal(paid.paymentRef, "pay_OWN1");
    assert.equal(evCount("payment.received", row.id), 1);
    const dup = await post(raw, rzpSig(raw)); assert.equal(dup.status, 200); assert.equal(dup.json.duplicate, true);
    const dup2 = rzpEvent(row, r.json.razorpayOrderId, { event: "order.paid" }); assert.equal((await post(dup2, rzpSig(dup2))).status, 200);
    assert.equal(evCount("payment.received", row.id), 1, "exactly one payment.received");
    const junk = JSON.stringify({ event: "refund.created", payload: {} }); assert.equal((await post(junk, rzpSig(junk))).json.ignored, "event");
    assert.equal((await post("not json", rzpSig("not json"))).status, 400);
    assert.equal((await post(raw, rzpSig(raw), `/webhooks/tenant-payments/${demoId}/paypal`)).status, 404);
    assert.equal((await post(raw, rzpSig(raw), "/webhooks/tenant-payments/ten_nope/razorpay")).status, 404);
    const failRaw = rzpEvent(row, r.json.razorpayOrderId, { event: "payment.failed" });
    assert.equal((await post(failRaw, rzpSig(failRaw))).status, 200); assert.equal((await adminOrder(row.id)).json.paymentStatus, "paid", "a late failure doesn't un-pay");
  });

  await t("webhook without a configured webhook secret => 503", async () => {
    await createTenant(svc, "fresh", "Fresh Shop", { source: { kind: "demo" } });
    const fresh = await tenantBySlug(svc, "fresh");
    const raw = JSON.stringify({ event: "payment.captured", payload: {} });
    const r = await call("POST", `/webhooks/tenant-payments/${fresh.id}/razorpay`, { raw, headers: { "x-razorpay-signature": rzpSig(raw) } });
    assert.equal(r.status, 503); assert.match(r.json.error.message, /not configured/i);
    assert.equal((await call("POST", `/webhooks/tenant-payments/${fresh.id}/stripe`, { raw, headers: { "stripe-signature": stripeSig(raw) } })).status, 503);
  });

  await t("tenant isolation: another tenant's URL/secret can't touch this tenant's orders; chat refs and tokens are per tenant", async () => {
    await createTenant(svc, "other", "Other Shop", { source: { kind: "demo" } });
    const other = await tenantBySlug(svc, "other");
    assert.equal((await putCfg({ chat: { enabled: true, ...GOOD }, ownPayment: { enabled: true, provider: "razorpay", publishableKey: "rzp_test_OTHER1234567" } }, "other")).status, 200);
    assert.equal((await call("PUT", "/api/admin/payments/provider", { admin: true, tenant: "other", body: { provider: "razorpay", secretKey: "OtherSecretValue1234567", webhookSecret: S.rzpHook } })).status, 200);
    const body = ownBody();
    const mine = await call("POST", "/api/orders/own-payment", { body });
    const row = (await byRef(body.ref))[0];
    const raw = rzpEvent(row, mine.json.razorpayOrderId, { payId: "pay_CROSS" });
    const cross = await call("POST", `/webhooks/tenant-payments/${other.id}/razorpay`, { raw, headers: { "x-razorpay-signature": rzpSig(raw) } });
    assert.equal(cross.status, 200); assert.equal(cross.json.ignored, "unknown_order", "validly signed for `other`, but the order belongs to demo");
    assert.equal((await adminOrder(row.id)).json.paymentStatus, "unpaid", "demo order untouched");
    assert.equal((await adminOrder(row.id, "other")).status, 404);
    await call("PUT", "/api/admin/payments/provider", { admin: true, tenant: "other", body: { provider: "razorpay", webhookSecret: "a-totally-different-secret" } });
    assert.equal((await call("POST", `/webhooks/tenant-payments/${other.id}/razorpay`, { raw, headers: { "x-razorpay-signature": rzpSig(raw) } })).status, 401);
    const ref = newRef();
    const a = await call("POST", "/api/orders/chat", { body: chatBody({ ref }) });
    const b = await call("POST", "/api/orders/chat", { tenant: "other", body: chatBody({ ref }) });
    assert.equal(a.status, 201); assert.equal(b.status, 201); assert.notEqual(a.json.token, b.json.token);
    assert.equal((await byRef(ref)).length, 1); assert.equal((await byRef(ref, "other")).length, 1);
    const demoOrder = (await byRef(ref))[0];
    assert.equal((await call("GET", `/api/orders/${demoOrder.id}`, { tenant: "other", headers: { "x-order-token": a.json.token } })).status, 404, "token is tenant-bound");
    assert.equal((await call("GET", "/api/admin/payments/provider", { admin: true, tenant: "fresh" })).json.secretConfigured, false, "provider settings are per tenant");
  });

  await t("Stripe: switching provider drops old secrets; Checkout Session created with the owner's key and recomputed amount", async () => {
    const sw = await call("PUT", "/api/admin/payments/provider", { admin: true, body: { provider: "stripe", publishableKey: "pk_test_AbCdEfGhIjKlMnOpQrSt" } });
    assert.equal(sw.status, 200, sw.text); assert.equal(sw.json.secretConfigured, false, "razorpay secrets don't carry over");
    assert.equal((await call("POST", "/api/orders/own-payment", { body: ownBody() })).status, 503);
    const ok = await call("PUT", "/api/admin/payments/provider", { admin: true, body: { provider: "stripe", secretKey: S.stripeSecret, webhookSecret: S.stripeHook } });
    assert.deepEqual(ok.json, { provider: "stripe", publishableKey: "pk_test_AbCdEfGhIjKlMnOpQrSt", secretConfigured: true });
    assert.ok(!ok.text.includes(S.stripeSecret) && !ok.text.includes(S.stripeHook));
    gw.calls.length = 0;
    const body = ownBody({ items: [line(pricey, 2)], successUrl: "https://evil.example.org/phish" });
    const r = await call("POST", "/api/orders/own-payment", { body, headers: { origin: "http://localhost:3000" } });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.provider, "stripe"); assert.match(r.json.url, /^https:\/\/checkout\.stripe\.com\//); assert.match(r.json.sessionId, /^cs_test_OWN/);
    const sub = V(pricey).price * 2, total = sub + shipping(sub);
    assert.equal(r.json.total, total);
    const c = gw.calls[0];
    assert.equal(c.headers.authorization, `Bearer ${S.stripeSecret}`);
    assert.equal(c.headers["content-type"], "application/x-www-form-urlencoded");
    assert.equal(c.form.get("mode"), "payment");
    assert.equal(c.form.get("line_items[0][price_data][unit_amount]"), String(Math.round(total * 100)));
    assert.equal(c.form.get("line_items[0][price_data][currency]"), "inr");
    assert.ok(!/evil\.example/.test(c.form.get("success_url")), "foreign success url refused");
    assert.ok(c.form.get("client_reference_id")); assert.equal(c.form.get("metadata[tenant]"), demoId);
    const again = await call("POST", "/api/orders/own-payment", { body });
    assert.equal(again.status, 200); assert.equal(again.json.url, r.json.url); assert.equal(gw.calls.length, 1);
    const row = (await byRef(body.ref))[0];
    assert.equal(row.paymentMethod, "own_stripe");
    stripeCase = { row, sessionId: r.json.sessionId };
  });

  await t("Stripe webhook: signature, 5-minute tolerance (replay), idempotency, amount", async () => {
    const { row, sessionId } = stripeCase;
    const url = `/webhooks/tenant-payments/${demoId}/stripe`;
    const post = (raw, sig) => call("POST", url, { raw, headers: { "content-type": "application/json", ...(sig === null ? {} : { "stripe-signature": sig }) }, tenant: "no-such-tenant" });
    const raw = stripeEvent(row, sessionId);
    const now = () => Math.floor(Date.now() / 1000);
    assert.equal((await post(raw, null)).status, 401);
    assert.equal((await post(raw, "garbage")).status, 401);
    assert.equal((await post(raw, `t=${now()}`)).status, 401, "no v1");
    assert.equal((await post(raw, stripeSig(raw, { secret: "whsec_wrongwrongwrong1234" }))).status, 401);
    assert.equal((await post(raw + " ", stripeSig(raw))).status, 401, "body changed after signing");
    assert.equal((await post(raw, stripeSig(raw, { t: now() - 301 }))).status, 401, "older than 5 minutes (replayed capture)");
    assert.equal((await post(raw, stripeSig(raw, { t: now() + 400 }))).status, 401, "timestamp from the future");
    assert.equal((await adminOrder(row.id)).json.paymentStatus, "unpaid");
    const unpaid = stripeEvent(row, sessionId, { paymentStatus: "unpaid" }); assert.equal((await post(unpaid, stripeSig(unpaid))).json.ignored, "event");
    const lowRaw = stripeEvent(row, sessionId, { amount: 50 }); assert.equal((await post(lowRaw, stripeSig(lowRaw))).json.ignored, "amount_mismatch");
    assert.equal((await adminOrder(row.id)).json.paymentStatus, "unpaid");
    const good = await post(raw, stripeSig(raw, { t: now() - 290, extra: ["v1=" + "ab".repeat(32)] }));
    assert.equal(good.status, 200, good.text);
    const paid = (await adminOrder(row.id)).json;
    assert.equal(paid.paymentStatus, "paid"); assert.equal(paid.status, "paid");
    assert.equal(evCount("payment.received", row.id), 1);
    const dup = await post(raw, stripeSig(raw)); assert.equal(dup.status, 200); assert.equal(dup.json.duplicate, true);
    assert.equal(evCount("payment.received", row.id), 1, "exactly one payment.received");
    assert.equal((await call("POST", url, { raw, headers: { "x-razorpay-signature": rzpSig(raw, S.stripeHook) } })).status, 401, "wrong provider's header doesn't authenticate");
  });

  /* ============================== hygiene ============================== */
  await t("gateway secrets never appear in logs", async () => {
    const all = logged.join("\n");
    for (const s of [S.rzpSecret, S.rzpHook, S.stripeSecret, S.stripeHook, svc.env.SESSION_SECRET, svc.env.ADMIN_KEY]) assert.ok(!all.includes(s), `log contains a secret: ${s.slice(0, 6)}...`);
  });
} finally {
  console.log = realLog; console.error = realErr; console.warn = realWarn;
  globalThis.fetch = realFetch;
  say(`\n${passed} passed${process.exitCode ? ", with failures" : ""}`);
  setImmediate(() => process.exit(process.exitCode ?? 0));
}
