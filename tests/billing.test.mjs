// Hosted-plan billing tests: trial with card, one subscription per shop under concurrency, idempotent retries, signature checks,
// webhook de-duplication, out-of-order snapshots, self-healing after missed webhooks, cancel, and the "shop paused" guard.
// One-time Orders (the first payment, manual renewals): order success provisions the shop, bad signatures are refused, webhook
// replays are idempotent, optional auto-renew, renewal reminders for manual payers, and the 3-day grace period.
// Razorpay is mocked: nothing real is called.
// Run: npx tsc -p tsconfig.json && node tests/billing.test.mjs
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
const { assertShopOpen, syncSubscription } = await dist("billing/index.js");
const { renewToken, runBillingSweep, maybeSweep } = await dist("billing/orders.js");
const { devOutbox, clearDevOutbox } = await dist("mail/index.js");

const db = new NodeSqlite(":memory:");
db.migrate(resolve(root, "migrations"));
const pending = [];
const KEY_SECRET = "billingsecret1234567890";
const HOOK_SECRET = "hook-secret-123456";
const svc = {
  env: { NODE_ENV: "development", TRUST_PROXY: "true", ADMIN_KEY: "test-admin-key-123", SESSION_SECRET: "s".repeat(48), PUBLIC_API_URL: "http://api.test", MAILER: "console", ALLOW_TENANT_HEADER: "true", DEFAULT_TENANT: "demo" },
  db, kv: new MemoryKv(), waitUntil: (p) => { pending.push(p.catch(() => {})); },
};
const flush = async () => { for (let i = 0; i < 4 && pending.length; i++) await Promise.all(pending.splice(0)); };
const realLog = console.log;
console.log = () => {}; console.error = () => {}; console.warn = () => {};
const say = (s) => realLog(s);

/* ---- Razorpay mock ---- */
const rz = { plans: [], creates: [], gets: 0, cancels: [], subs: new Map(), seq: 0, failGet: 0, orders: new Map(), orderCreates: [], payments: new Map(), captures: [] };
const realFetch = globalThis.fetch;
const jsonRes = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (!url.startsWith("https://api.razorpay.com/")) return realFetch(input, init);
  assert.equal(init.headers.authorization, `Basic ${Buffer.from(`rzp_test_BILL123:${KEY_SECRET}`).toString("base64")}`, "billing keys are used");
  await new Promise((r) => setTimeout(r, 5)); // let parallel requests interleave like real network calls
  const path = new URL(url).pathname;
  if (path === "/v1/plans" && init.method === "POST") { const b = JSON.parse(init.body); rz.plans.push(b); return jsonRes({ id: `plan_T${rz.plans.length}` }); }
  if (path === "/v1/subscriptions" && init.method === "POST") {
    const b = JSON.parse(init.body); rz.creates.push(b);
    const id = `sub_T${++rz.seq}abcdef`;
    rz.subs.set(id, { id, status: "created", plan_id: b.plan_id, notes: b.notes, current_end: null, paid_count: 0 });
    return jsonRes(rz.subs.get(id));
  }
  if (path === "/v1/orders" && init.method === "POST") {
    const b = JSON.parse(init.body); rz.orderCreates.push(b);
    const id = `order_T${++rz.seq}abcdef`;
    rz.orders.set(id, { id, status: "created", amount: b.amount, amount_paid: 0, currency: b.currency, notes: b.notes ?? [] });
    return jsonRes(rz.orders.get(id));
  }
  let m = path.match(/^\/v1\/orders\/([^/]+)$/);
  if (m && init.method === "GET") return jsonRes(rz.orders.get(m[1]) ?? {}, rz.orders.has(m[1]) ? 200 : 404);
  m = path.match(/^\/v1\/orders\/([^/]+)\/payments$/);
  if (m && init.method === "GET") return jsonRes({ items: rz.payments.get(m[1]) ?? [] });
  m = path.match(/^\/v1\/payments\/([^/]+)\/capture$/);
  if (m && init.method === "POST") {
    rz.captures.push(m[1]);
    for (const [oid, list] of rz.payments) for (const p of list) if (p.id === m[1]) { p.status = "captured"; const o = rz.orders.get(oid); o.status = "paid"; o.amount_paid = o.amount; return jsonRes(p); }
    return jsonRes({}, 404);
  }
  m = path.match(/^\/v1\/subscriptions\/([^/]+)$/);
  if (m && init.method === "GET") { rz.gets++; if (rz.failGet > 0) { rz.failGet--; return jsonRes({}, 500); } return jsonRes(rz.subs.get(m[1]) ?? {}, rz.subs.has(m[1]) ? 200 : 404); }
  m = path.match(/^\/v1\/subscriptions\/([^/]+)\/cancel$/);
  if (m && init.method === "POST") { rz.cancels.push({ id: m[1], ...JSON.parse(init.body) }); const s = rz.subs.get(m[1]); s.status = "cancelled"; return jsonRes(s); }
  throw new Error(`unexpected razorpay call ${init.method} ${path}`);
};

let ipN = 0;
async function call(method, path, { body, headers = {}, tenant = "shop1", admin = true, raw } = {}) {
  const h = { "x-forwarded-for": `10.7.${Math.floor(ipN / 250)}.${ipN++ % 250}`, "x-tenant": tenant, ...headers };
  if (admin) h["x-admin-key"] = svc.env.ADMIN_KEY;
  if (body !== undefined && raw === undefined) h["content-type"] = "application/json";
  const res = await handle(new Request(`http://localhost${path}`, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), redirect: "manual" }), svc);
  await flush();
  const text = await res.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, json: j, text };
}
const status = async (tenant = "shop1") => (await call("GET", "/api/admin/billing", { tenant })).json;
const signOrder = (orderId, payId) => createHmac("sha256", KEY_SECRET).update(`${orderId}|${payId}`).digest("hex");
/** Mock: the customer paid this order (status "captured" = auto-capture; "authorized" = the account captures manually) */
const payOrder = (orderId, payId, status = "captured") => {
  const o = rz.orders.get(orderId);
  rz.payments.set(orderId, [...(rz.payments.get(orderId) ?? []), { id: payId, status, amount: o.amount, currency: o.currency, order_id: orderId }]);
  if (status === "captured") { o.status = "paid"; o.amount_paid = o.amount; } else o.status = "attempted";
};
const orderEvent = (orderId, event = "order.paid") => ({ event, payload: { order: { entity: { id: orderId } } } });
const sign = (payId, subId) => createHmac("sha256", KEY_SECRET).update(`${payId}|${subId}`).digest("hex");
const hook = (ev, id) => { const raw = JSON.stringify(ev); return call("POST", "/webhooks/billing/razorpay", { admin: false, raw, headers: { "content-type": "application/json", "x-razorpay-signature": createHmac("sha256", HOOK_SECRET).update(raw).digest("hex"), "x-razorpay-event-id": id } }); };
const subEvent = (subId, event = "subscription.charged") => ({ event, payload: { subscription: { entity: { id: subId } } } });
const now = () => Math.floor(Date.now() / 1000);
const paused = async (slug) => { try { await assertShopOpen(svc, await tenantBySlug(svc, slug)); return false; } catch (e) { assert.equal(e.status, 402); return true; } };

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; say(`  ok  ${name}`); }
  catch (e) { say(`FAIL  ${name}\n${e.stack}`); process.exitCode = 1; }
}

await createTenant(svc, "demo", "Demo", { source: { kind: "demo" } });
await createTenant(svc, "shop1", "Shop One", { source: { kind: "demo" } });
await createTenant(svc, "shop2", "Shop Two", { source: { kind: "demo" } });

await t("billing off (self-host): every shop is free and open", async () => {
  const s = await status();
  assert.equal(s.enabled, false); assert.equal(s.state, "free"); assert.equal(s.canSell, true);
  assert.equal(await paused("shop1"), false);
  assert.equal((await call("POST", "/api/admin/billing/subscribe")).status, 503);
});

Object.assign(svc.env, { BILLING_TRIAL_DAYS: "7", BILLING_ENABLED: "true", BILLING_RAZORPAY_KEY_ID: "rzp_test_BILL123", BILLING_RAZORPAY_KEY_SECRET: KEY_SECRET, BILLING_RAZORPAY_WEBHOOK_SECRET: HOOK_SECRET });
let subId;

await t("new shop needs a card before it can sell; demo is exempt", async () => {
  const s = await status();
  assert.equal(s.state, "needs_card"); assert.equal(s.canSell, false); assert.equal(s.priceMinor, 19900); assert.equal(s.trialDays, 7); assert.equal(s.trialAvailable, true);
  assert.equal(await paused("shop1"), true);
  assert.equal((await status("demo")).state, "free"); assert.equal(await paused("demo"), false);
});

await t("five parallel 'start trial' clicks create exactly one subscription; retries get the same one", async () => {
  const results = await Promise.all(Array.from({ length: 5 }, () => call("POST", "/api/admin/billing/subscribe", { body: {} })));
  const okRes = results.filter((r) => r.status === 200);
  assert.ok(okRes.length >= 1, "one wins");
  assert.ok(results.every((r) => r.status === 200 || (r.status === 409 && r.json.error.code === "billing_in_progress")), JSON.stringify(results.map((r) => r.status)));
  assert.equal(rz.creates.length, 1, "a single Razorpay subscription");
  assert.equal(rz.plans.length, 1); assert.equal(rz.plans[0].item.amount, 19900); assert.equal(rz.plans[0].period, "monthly");
  subId = okRes[0].json.subscriptionId;
  assert.equal(okRes[0].json.keyId, "rzp_test_BILL123"); assert.equal(okRes[0].json.trial, true);
  const startAt = rz.creates[0].start_at;
  assert.ok(Math.abs(startAt - (now() + 7 * 86400)) < 60, "billing starts after the 7-day trial");
  assert.equal(rz.creates[0].notes.tenant_id, (await tenantBySlug(svc, "shop1")).id);
  const again = await call("POST", "/api/admin/billing/subscribe", { body: {} });
  assert.equal(again.status, 200); assert.equal(again.json.subscriptionId, subId); assert.equal(rz.creates.length, 1, "idempotent retry");
  assert.equal((await status()).state, "needs_card", "nothing is active until the card is authorized");
});

await t("checkout proof: a forged signature activates nothing; the real one starts the trial", async () => {
  const bad = await call("POST", "/api/admin/billing/verify", { body: { razorpay_payment_id: "pay_TEST000001", razorpay_subscription_id: subId, razorpay_signature: "a".repeat(64) } });
  assert.equal(bad.status, 400); assert.equal(bad.json.error.code, "invalid_signature");
  const other = await call("POST", "/api/admin/billing/verify", { body: { razorpay_payment_id: "pay_TEST000001", razorpay_subscription_id: "sub_SOMEONEELSE1", razorpay_signature: sign("pay_TEST000001", "sub_SOMEONEELSE1") } });
  assert.equal(other.status, 404, "another shop's subscription can't be claimed");
  assert.equal((await call("POST", "/api/admin/billing/verify", { body: { razorpay_payment_id: "pay_TEST000001" } })).status, 422, "missing fields");
  assert.equal(await paused("shop1"), true);
  rz.subs.get(subId).status = "authenticated";
  const good = await call("POST", "/api/admin/billing/verify", { body: { razorpay_payment_id: "pay_TEST000001", razorpay_subscription_id: subId, razorpay_signature: sign("pay_TEST000001", subId) } });
  assert.equal(good.status, 200, good.text); assert.equal(good.json.state, "trial"); assert.equal(good.json.canSell, true);
  assert.equal(await paused("shop1"), false);
  assert.equal((await call("POST", "/api/admin/billing/subscribe", { body: {} })).json.error.code, "already_subscribed");
});

await t("webhooks: bad signature refused, replays harmless, state comes from Razorpay not the payload", async () => {
  const raw = JSON.stringify(subEvent(subId));
  const forged = await call("POST", "/webhooks/billing/razorpay", { admin: false, raw, headers: { "content-type": "application/json", "x-razorpay-signature": "0".repeat(64), "x-razorpay-event-id": "evt_x" } });
  assert.equal(forged.status, 401);
  Object.assign(rz.subs.get(subId), { status: "active", current_end: now() + 30 * 86400, paid_count: 1 });
  const gets = rz.gets;
  assert.equal((await hook(subEvent(subId), "evt_1")).status, 200);
  assert.equal(rz.gets, gets + 1);
  const s = await status();
  assert.equal(s.state, "active"); assert.equal(s.subscriptionStatus, "active");
  // a replayed event just re-syncs from Razorpay (idempotent), so a retry after a half-finished sync still lands
  const dup = await hook(subEvent(subId), "evt_1");
  assert.equal(dup.status, 200); assert.equal((await status()).state, "active", "a replay changes nothing");
  assert.equal((await hook(subEvent("sub_UNKNOWN123"), "evt_2")).json.ignored, "unknown_subscription");
});

await t("an older snapshot never overwrites a newer one (out-of-order sync)", async () => {
  const tid = (await tenantBySlug(svc, "shop1")).id;
  await db.run("UPDATE billing_subscriptions SET synced_at = ? WHERE tenant_id = ?", Date.now() + 60_000, tid); // a newer fetch already landed
  rz.subs.get(subId).status = "halted";
  await syncSubscription(svc, tid, subId);
  assert.equal((await db.first("SELECT status FROM billing_subscriptions WHERE tenant_id = ?", tid)).status, "active");
  rz.subs.get(subId).status = "active";
  await db.run("UPDATE billing_subscriptions SET synced_at = ? WHERE tenant_id = ?", Date.now() - 1000, tid);
});

await t("webhook arrives while Razorpay is down: answered 502 so it is retried, and the retry is processed", async () => {
  rz.subs.get(subId).status = "pending";
  rz.failGet = 1;
  assert.equal((await hook(subEvent(subId, "subscription.pending"), "evt_3")).status, 502);
  const r = await hook(subEvent(subId, "subscription.pending"), "evt_3");
  assert.equal(r.status, 200); assert.notEqual(r.json.duplicate, true);
  assert.equal((await status()).state, "past_due"); assert.equal(await paused("shop1"), false, "grace while Razorpay retries the charge");
});

await t("missed webhook: opening the billing page re-checks Razorpay", async () => {
  const tid = (await tenantBySlug(svc, "shop1")).id;
  Object.assign(rz.subs.get(subId), { status: "active", current_end: now() + 30 * 86400 });
  await db.run("UPDATE billing_subscriptions SET synced_at = 0 WHERE tenant_id = ?", tid);
  assert.equal((await status()).state, "active");
  const gets = rz.gets;
  await status();
  assert.equal(rz.gets, gets, "not re-checked on every load");
});

await t("cancel keeps access to the end of the paid period, then the shop pauses", async () => {
  const c = await call("POST", "/api/admin/billing/cancel", { body: {} });
  assert.equal(c.status, 200, c.text);
  assert.equal(rz.cancels.at(-1).cancel_at_cycle_end, 1);
  assert.equal(c.json.state, "ending"); assert.equal(c.json.canSell, true);
  const tid = (await tenantBySlug(svc, "shop1")).id;
  rz.subs.get(subId).current_end = now() - 10;
  await db.run("UPDATE billing_subscriptions SET trial_ends_at = ? WHERE tenant_id = ?", now() - 40 * 86400, tid); // the trial is long over too
  await syncSubscription(svc, tid, subId);
  const s = await status();
  assert.equal(s.state, "inactive"); assert.equal(s.canSell, false); assert.equal(await paused("shop1"), true);
});

await t("coming back: a new subscription, charged now (one trial per shop)", async () => {
  const r = await call("POST", "/api/admin/billing/subscribe", { body: {} });
  assert.equal(r.status, 200, r.text);
  assert.notEqual(r.json.subscriptionId, subId); assert.equal(r.json.trial, false);
  assert.equal(rz.creates.at(-1).start_at, undefined, "no second trial");
  const tid = (await tenantBySlug(svc, "shop1")).id;
  // webhooks for the OLD subscription can't touch the new one
  rz.subs.get(subId).status = "active";
  await hook(subEvent(subId), "evt_old");
  assert.equal((await db.first("SELECT status, rzp_subscription_id FROM billing_subscriptions WHERE tenant_id = ?", tid)).rzp_subscription_id, r.json.subscriptionId);
  assert.equal((await status()).state, "needs_card");
});

await t("Razorpay failing while starting: the claim is released and a retry works", async () => {
  const saveFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => { const url = typeof input === "string" ? input : input.url; if (url.endsWith("/v1/subscriptions") && init.method === "POST") return jsonRes({ error: { description: "boom" } }, 500); return saveFetch(input, init); };
  const r = await call("POST", "/api/admin/billing/subscribe", { tenant: "shop2", body: {} });
  globalThis.fetch = saveFetch;
  assert.equal(r.status, 502);
  assert.equal(await db.first("SELECT 1 AS x FROM billing_subscriptions WHERE tenant_id = ?", (await tenantBySlug(svc, "shop2")).id), null);
  const again = await call("POST", "/api/admin/billing/subscribe", { tenant: "shop2", body: {} });
  assert.equal(again.status, 200); assert.equal(again.json.trial, true);
});

await t("paid upfront (no trial): the first charge happens at checkout", async () => {
  delete svc.env.BILLING_TRIAL_DAYS;
  await createTenant(svc, "shop3", "Shop Three", { source: { kind: "demo" } });
  const s = await status("shop3");
  assert.equal(s.trialDays, 0); assert.equal(s.trialAvailable, false); assert.equal(s.state, "needs_card");
  const r = await call("POST", "/api/admin/billing/subscribe", { tenant: "shop3", body: {} });
  assert.equal(r.status, 200, r.text); assert.equal(r.json.trial, false);
  assert.equal(rz.creates.at(-1).start_at, undefined, "no start_at: Razorpay charges the first month now");
  rz.subs.get(r.json.subscriptionId).status = "active"; rz.subs.get(r.json.subscriptionId).current_end = now() + 30 * 86400;
  const v = await call("POST", "/api/admin/billing/verify", { tenant: "shop3", body: { razorpay_payment_id: "pay_UPFRONT0001", razorpay_subscription_id: r.json.subscriptionId, razorpay_signature: sign("pay_UPFRONT0001", r.json.subscriptionId) } });
  assert.equal(v.json.state, "active"); assert.equal(await paused("shop3"), false);
});

/* ---------------- pay-first sign-up: no shop, no subdomain until the first payment is confirmed ---------------- */
const { createHash } = await import("node:crypto");
const { hashPassword } = await dist("crypto/index.js");
const sha = (s) => createHash("sha256").update(s).digest("hex");
svc.env.PLATFORM_SIGNUP = "true";
const pub = (path, body) => call("POST", path, { admin: false, tenant: undefined, body });

await t("pay-first: the e-mail link goes to looqstore.com/checkout and creates NO shop", async () => {
  const raw = `signup-payfirst-${Date.now()}`;
  await db.run("INSERT INTO platform_signups (token_hash, slug, store_name, name, email, password_hash, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)",
    sha(raw), "payfirst", "Pay First", "Owner", "owner@payfirst.test", await hashPassword("pw-123456789"), new Date().toISOString(), now() + 3600);
  const res = await handle(new Request(`http://localhost/api/platform/verify?token=${raw}`, { headers: { "x-forwarded-for": "10.9.0.1" }, redirect: "manual" }), svc);
  assert.equal(res.status, 302);
  const where = res.headers.get("location");
  assert.match(where, /^https:\/\/looqstore\.com\/checkout#[A-Za-z0-9_-]{20,}$/);
  assert.equal(await tenantBySlug(svc, "payfirst"), null, "no shop before payment");
  globalThis.__payfirst = where.split("#")[1];
  const info = await pub("/api/platform/checkout/info", { token: globalThis.__payfirst });
  assert.equal(info.status, 200, info.text); assert.equal(info.json.state, "pay"); assert.equal(info.json.storeName, "Pay First");
  const check = await call("GET", "/api/platform/subdomain-check?name=payfirst", { admin: false, tenant: undefined });
  assert.equal(check.json.available, false, "the address stays reserved while they pay");
});

await t("pay-first: start is idempotent and creates ONE one-time order under parallel clicks", async () => {
  const token = globalThis.__payfirst, before = rz.orderCreates.length, subsBefore = rz.creates.length;
  const [a, b] = await Promise.all([pub("/api/platform/checkout/start", { token }), pub("/api/platform/checkout/start", { token })]);
  const ok = [a, b].filter((r) => r.status === 200);
  assert.ok(ok.length >= 1, `${a.status} ${b.status}`);
  assert.ok([a, b].every((r) => r.status === 200 || r.json?.error?.code === "billing_in_progress"));
  assert.equal(rz.orderCreates.length - before, 1, "exactly one order created");
  assert.equal(rz.creates.length, subsBefore, "NO recurring subscription is created for the first payment");
  const again = await pub("/api/platform/checkout/start", { token });
  assert.equal(again.json.orderId, ok[0].json.orderId, "same unpaid order handed back");
  assert.equal(again.json.amount, 19900); assert.equal(again.json.currency, "INR"); assert.equal(again.json.keyId, "rzp_test_BILL123");
  const o = rz.orderCreates.at(-1);
  assert.equal(o.amount, 19900); assert.equal(o.notes.kind, "signup"); assert.equal(o.notes.shop, "payfirst");
  globalThis.__payfirstOrder = again.json.orderId;
});

await t("pay-first: a forged signature creates nothing; an unpaid order creates nothing; a real payment creates the shop once", async () => {
  const token = globalThis.__payfirst, order = globalThis.__payfirstOrder;
  const bad = await pub("/api/platform/checkout/verify", { token, razorpay_payment_id: "pay_FAKE000001", razorpay_order_id: order, razorpay_signature: "0".repeat(64) });
  assert.equal(bad.status, 400); assert.equal(bad.json.error.code, "invalid_signature"); assert.equal(await tenantBySlug(svc, "payfirst"), null);
  const wrongOrder = await pub("/api/platform/checkout/verify", { token, razorpay_payment_id: "pay_FAKE000001", razorpay_order_id: "order_SOMEONEELSE1", razorpay_signature: signOrder("order_SOMEONEELSE1", "pay_FAKE000001") });
  assert.equal(wrongOrder.status, 404, "another order can't be claimed");
  assert.equal((await pub("/api/platform/checkout/verify", { token, razorpay_payment_id: "pay_FAKE000001", razorpay_signature: "0".repeat(64) })).status, 422, "order or subscription id required");
  // a valid signature but Razorpay says the order is not settled: no shop
  const early = await pub("/api/platform/checkout/verify", { token, razorpay_payment_id: "pay_EARLY00001", razorpay_order_id: order, razorpay_signature: signOrder(order, "pay_EARLY00001") });
  assert.equal(early.json.state, "processing"); assert.equal(await tenantBySlug(svc, "payfirst"), null);
  payOrder(order, "pay_REAL000001");
  const body = { token, razorpay_payment_id: "pay_REAL000001", razorpay_order_id: order, razorpay_signature: signOrder(order, "pay_REAL000001") };
  clearDevOutbox();
  const [v1, v2] = await Promise.all([pub("/api/platform/checkout/verify", body), pub("/api/platform/checkout/verify", body)]);
  assert.ok([v1, v2].some((v) => v.json?.state === "ready"), `${v1.text} ${v2.text}`);
  const ready = [v1, v2].find((v) => v.json?.state === "ready");
  assert.match(ready.json.redirect, /\/api\/auth\/handoff\?token=/);
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM tenants WHERE slug = 'payfirst'")).n, 1, "one shop");
  const t1 = await tenantBySlug(svc, "payfirst");
  assert.equal((await db.first("SELECT role, email_verified FROM users WHERE tenant_id = ?", t1.id)).role, "admin");
  const b1 = await db.first("SELECT * FROM billing_subscriptions WHERE tenant_id = ?", t1.id);
  assert.equal(b1.status, "active"); assert.equal(b1.renewal_mode, "manual"); assert.equal(b1.rzp_subscription_id, null);
  const month = b1.paid_until - now();
  assert.ok(month > 27 * 86400 && month < 32 * 86400, `paid for one month (${month / 86400} days)`);
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM billing_payments WHERE tenant_id = ?", t1.id)).n, 1);
  assert.equal(await paused("payfirst"), false, "paid shop is open");
  const s = await status("payfirst");
  assert.equal(s.state, "active"); assert.equal(s.renewalMode, "manual"); assert.equal(s.canSell, true);
  const mails = devOutbox().filter((m) => m.to === "owner@payfirst.test");
  assert.equal(mails.length, 1, "exactly one 'payment received' mail"); assert.match(mails[0].subject, /Payment received: Pay First is live/);
  assert.match(mails[0].text, /\/api\/platform\/renew\?t=[^&\s]+&mode=auto/, "the mail nudges to set up automatic renewal");
  const again = await pub("/api/platform/checkout/verify", body);
  assert.equal(again.json.state, "ready"); assert.equal((await db.first("SELECT COUNT(*) AS n FROM tenants WHERE slug = 'payfirst'")).n, 1);
  assert.equal((await pub("/api/platform/checkout/info", { token })).json.state, "ready");
  const info = await pub("/api/platform/checkout/info", { token });
  assert.match(info.json.autoRenewUrl, /mode=auto/, "post-payment step: set up automatic renewal");
  globalThis.__payfirstTenant = t1.id;
});

await t("pay-first: the first payment is a plain one-time order (no mandate, nothing for UPI AutoPay to fail on)", async () => {
  // the order carries no recurring/subscription fields: nothing for a UPI mandate to fail on
  const o = rz.orderCreates.at(-1);
  assert.deepEqual(Object.keys(o).sort(), ["amount", "currency", "notes", "receipt"]);
});

await t("pay-first: browser closed after paying -> the order.paid webhook creates the shop; replays change nothing", async () => {
  const raw = `signup-hooked-${Date.now()}`;
  await db.run("INSERT INTO platform_signups (token_hash, slug, store_name, name, email, password_hash, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)",
    sha(raw), "hooked", "Hooked", "Owner", "owner@hooked.test", await hashPassword("pw-123456789"), new Date().toISOString(), now() + 3600);
  const res = await handle(new Request(`http://localhost/api/platform/verify?token=${raw}`, { headers: { "x-forwarded-for": "10.9.0.2" }, redirect: "manual" }), svc);
  const token = res.headers.get("location").split("#")[1];
  const s = await pub("/api/platform/checkout/start", { token });
  const early = await hook(orderEvent(s.json.orderId), `evt_early_${Date.now()}`);
  assert.equal(early.json.signup, "not_paid"); assert.equal(await tenantBySlug(svc, "hooked"), null, "an unpaid order never creates a shop");
  payOrder(s.json.orderId, "pay_HOOKED00001", "authorized"); // an account on manual capture: we capture it
  const h = await hook(orderEvent(s.json.orderId), `evt_signup_${Date.now()}`);
  assert.equal(h.status, 200, h.text); assert.equal(h.json.signup, "provisioned");
  assert.deepEqual(rz.captures, ["pay_HOOKED00001"]);
  assert.ok(await tenantBySlug(svc, "hooked"), "shop created by the webhook");
  assert.equal((await pub("/api/platform/checkout/info", { token })).json.state, "ready");
  const dup = await hook({ event: "payment.captured", payload: { payment: { entity: { id: "pay_HOOKED00001", order_id: s.json.orderId } } } }, `evt_signup2_${Date.now()}`);
  assert.equal(dup.status, 200);
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM tenants WHERE slug = 'hooked'")).n, 1);
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM billing_payments WHERE payment_id = 'pay_HOOKED00001'")).n, 1, "webhook replay: one payment record");
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM billing_meta WHERE key = 'mail:paid:pay_HOOKED00001'")).n, 1);
});

await t("pay-first: a sign-up still holding a legacy subscription is cancelled when it pays by order, so it can never double charge", async () => {
  const raw = `signup-legacy-${Date.now()}`;
  await db.run("INSERT INTO platform_signups (token_hash, slug, store_name, name, email, password_hash, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)",
    sha(raw), "legacyup", "Legacy Up", "Owner", "owner@legacy.test", await hashPassword("pw-123456789"), new Date().toISOString(), now() + 3600);
  const res = await handle(new Request(`http://localhost/api/platform/verify?token=${raw}`, { headers: { "x-forwarded-for": "10.9.0.4" }, redirect: "manual" }), svc);
  const token = res.headers.get("location").split("#")[1];
  rz.subs.set("sub_LEGACY00001", { id: "sub_LEGACY00001", status: "created", notes: {}, current_end: null, paid_count: 0 });
  await db.run("UPDATE platform_signups SET rzp_subscription_id = 'sub_LEGACY00001' WHERE token_hash = ?", sha(raw));
  const s = await pub("/api/platform/checkout/start", { token });
  assert.equal(s.status, 200, s.text); assert.match(s.json.orderId, /^order_/);
  assert.equal(rz.cancels.at(-1).id, "sub_LEGACY00001");
});

await t("pay-first: an unpaid order never creates a shop (webhook or verify)", async () => {
  const raw = `signup-unpaid-${Date.now()}`;
  await db.run("INSERT INTO platform_signups (token_hash, slug, store_name, name, email, password_hash, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)",
    sha(raw), "unpaid", "Unpaid", "Owner", "owner@unpaid.test", await hashPassword("pw-123456789"), new Date().toISOString(), now() + 3600);
  const res = await handle(new Request(`http://localhost/api/platform/verify?token=${raw}`, { headers: { "x-forwarded-for": "10.9.0.3" }, redirect: "manual" }), svc);
  const token = res.headers.get("location").split("#")[1];
  const s = await pub("/api/platform/checkout/start", { token });
  const h = await hook(orderEvent(s.json.orderId), `evt_unpaid_${Date.now()}`);
  assert.equal(h.json.signup, "not_paid"); assert.equal(await tenantBySlug(svc, "unpaid"), null);
});

/* ---------------- manual payers: pay-again link, reminders, grace, optional auto-renew ---------------- */
const tidOf = () => globalThis.__payfirstTenant;
const setPaidUntil = (sec) => db.run("UPDATE billing_subscriptions SET paid_until = ?, current_end = ? WHERE tenant_id = ?", sec, sec, tidOf());
const mailsTo = (to) => devOutbox().filter((m) => m.to === to);

await t("pay-again link: a fresh one-time order; forged proof refused; a real payment extends from the paid end, once", async () => {
  const token = await renewToken(svc, tidOf());
  assert.equal((await pub("/api/platform/renew/info", { token: token.slice(0, -2) + "00" })).status, 404, "a tampered link is refused");
  const info = await pub("/api/platform/renew/info", { token });
  assert.equal(info.status, 200, info.text); assert.equal(info.json.shop, "Pay First"); assert.equal(info.json.autoRenew, false);
  const page = await call("GET", "/api/platform/renew?t=x", { admin: false, tenant: undefined });
  assert.equal(page.status, 200); assert.match(page.text, /checkout\.razorpay\.com/); assert.match(page.text, /show_default_blocks/);
  const end0 = (await db.first("SELECT paid_until FROM billing_subscriptions WHERE tenant_id = ?", tidOf())).paid_until;
  const st = await pub("/api/platform/renew/start", { token, mode: "pay" });
  assert.equal(st.status, 200, st.text); assert.match(st.json.orderId, /^order_/);
  assert.equal(rz.orderCreates.at(-1).notes.kind, "renewal"); assert.equal(rz.orderCreates.at(-1).notes.tenant_id, tidOf());
  const bad = await pub("/api/platform/renew/verify", { token, razorpay_payment_id: "pay_RENEW000001", razorpay_order_id: st.json.orderId, razorpay_signature: "f".repeat(64) });
  assert.equal(bad.status, 400); assert.equal((await db.first("SELECT paid_until FROM billing_subscriptions WHERE tenant_id = ?", tidOf())).paid_until, end0, "nothing changed");
  payOrder(st.json.orderId, "pay_RENEW000001");
  const body = { token, razorpay_payment_id: "pay_RENEW000001", razorpay_order_id: st.json.orderId, razorpay_signature: signOrder(st.json.orderId, "pay_RENEW000001") };
  const v = await pub("/api/platform/renew/verify", body);
  assert.equal(v.status, 200, v.text); assert.equal(v.json.state, "paid");
  const end1 = (await db.first("SELECT paid_until FROM billing_subscriptions WHERE tenant_id = ?", tidOf())).paid_until;
  assert.ok(end1 - end0 > 27 * 86400 && end1 - end0 < 32 * 86400, "one more month, counted from the paid end (no days lost)");
  await pub("/api/platform/renew/verify", body); // browser retry
  await hook(orderEvent(st.json.orderId), `evt_renew_${Date.now()}`); // webhook for the same payment
  assert.equal((await db.first("SELECT paid_until FROM billing_subscriptions WHERE tenant_id = ?", tidOf())).paid_until, end1, "replays never extend twice");
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM billing_payments WHERE tenant_id = ?", tidOf())).n, 2);
  // a payment of another shop's order can't be applied to this one
  const other = await createTenant(svc, "elsewhere", "Elsewhere", { source: { kind: "demo" } });
  const ot = await renewToken(svc, other.id);
  const os = await pub("/api/platform/renew/start", { token: ot, mode: "pay" });
  payOrder(os.json.orderId, "pay_OTHER0000001");
  const steal = await pub("/api/platform/renew/verify", { token, razorpay_payment_id: "pay_OTHER0000001", razorpay_order_id: os.json.orderId, razorpay_signature: signOrder(os.json.orderId, "pay_OTHER0000001") });
  assert.equal(steal.status, 409);
});

await t("manual payer: reminder 3 days before the end (once), 'payment due' at expiry, shop open for the 3 grace days, then 'paused'", async () => {
  const email = "owner@payfirst.test";
  await setPaidUntil(now() + 20 * 86400);
  clearDevOutbox();
  assert.equal((await runBillingSweep(svc)).sent, 0, "too early for a reminder");
  await setPaidUntil(now() + 2 * 86400 + 60);
  assert.equal((await runBillingSweep(svc)).sent, 1);
  let m = mailsTo(email); assert.equal(m.length, 1);
  assert.match(m[0].subject, /renews in 3 days|renews in 2 days/); assert.match(m[0].text, /\/api\/platform\/renew\?t=[^&\s]+&mode=pay/);
  assert.equal((await runBillingSweep(svc)).sent, 0, "the same reminder is never sent twice"); assert.equal(mailsTo(email).length, 1);
  // the paid month ended an hour ago: due notice, shop still open (grace)
  await setPaidUntil(now() - 3600);
  assert.equal((await runBillingSweep(svc)).sent, 1);
  m = mailsTo(email); assert.match(m[0].subject, /^Payment due for Pay First$/);
  assert.equal(await paused("payfirst"), false, "grace period: still selling");
  assert.equal((await status("payfirst")).state, "past_due");
  assert.equal((await runBillingSweep(svc)).sent, 0);
  // 2 days 23 h after the end: still inside the grace; 3 days 1 h: paused
  await setPaidUntil(now() - (3 * 86400 - 3600));
  assert.equal(await paused("payfirst"), false, "day 3 of grace: open");
  await setPaidUntil(now() - (3 * 86400 + 3600));
  assert.equal(await paused("payfirst"), true, "grace over: the shop pauses");
  assert.equal((await status("payfirst")).state, "inactive");
  assert.equal((await runBillingSweep(svc)).sent, 1);
  m = mailsTo(email); assert.match(m[0].subject, /is paused/);
  assert.equal((await runBillingSweep(svc)).sent, 0);
  // paying again reopens it at once
  const st = await pub("/api/platform/renew/start", { token: await renewToken(svc, tidOf()), mode: "pay" });
  payOrder(st.json.orderId, "pay_REOPEN00001");
  const v = await pub("/api/platform/renew/verify", { token: await renewToken(svc, tidOf()), razorpay_payment_id: "pay_REOPEN00001", razorpay_order_id: st.json.orderId, razorpay_signature: signOrder(st.json.orderId, "pay_REOPEN00001") });
  assert.equal(v.json.state, "paid"); assert.equal(await paused("payfirst"), false);
  const end = (await db.first("SELECT paid_until FROM billing_subscriptions WHERE tenant_id = ?", tidOf())).paid_until;
  assert.ok(end > now() + 27 * 86400, "a lapsed shop is counted from today, not from the old end");
});

await t("optional auto-renew: a mandate that starts when the paid month ends; once live there are no more manual reminders", async () => {
  const token = await renewToken(svc, tidOf());
  const end = (await db.first("SELECT paid_until FROM billing_subscriptions WHERE tenant_id = ?", tidOf())).paid_until;
  const st = await pub("/api/platform/renew/start", { token, mode: "auto" });
  assert.equal(st.status, 200, st.text); assert.match(st.json.subscriptionId, /^sub_/);
  const made = rz.creates.at(-1);
  assert.equal(made.start_at, end, "first automatic charge happens when the paid month ends, nothing is charged now");
  assert.equal(made.notes.kind, "autorenew"); assert.equal(made.notes.tenant_id, tidOf());
  assert.equal((await pub("/api/platform/renew/start", { token, mode: "auto" })).json.subscriptionId, st.json.subscriptionId, "idempotent");
  const subId2 = st.json.subscriptionId;
  const bad = await pub("/api/platform/renew/verify", { token, razorpay_payment_id: "pay_MANDATE0001", razorpay_subscription_id: subId2, razorpay_signature: "a".repeat(64) });
  assert.equal(bad.status, 400);
  assert.equal((await db.first("SELECT renewal_mode FROM billing_subscriptions WHERE tenant_id = ?", tidOf())).renewal_mode, "manual");
  rz.subs.get(subId2).status = "authenticated";
  const v = await pub("/api/platform/renew/verify", { token, razorpay_payment_id: "pay_MANDATE0001", razorpay_subscription_id: subId2, razorpay_signature: sign("pay_MANDATE0001", subId2) });
  assert.equal(v.status, 200, v.text); assert.equal(v.json.state, "autorenew");
  const row = await db.first("SELECT renewal_mode, rzp_subscription_id, paid_until FROM billing_subscriptions WHERE tenant_id = ?", tidOf());
  assert.equal(row.renewal_mode, "auto"); assert.equal(row.rzp_subscription_id, subId2); assert.equal(row.paid_until, end, "the paid month is kept");
  assert.equal(await paused("payfirst"), false);
  await setPaidUntil(now() + 2 * 86400);
  clearDevOutbox();
  assert.equal((await runBillingSweep(svc)).sent, 0, "auto payers get no manual reminders");
  assert.equal((await pub("/api/platform/renew/start", { token, mode: "pay" })).json.error.code, "auto_renew_on");
  // the mandate's first charge lands: Razorpay's snapshot wins
  Object.assign(rz.subs.get(subId2), { status: "active", current_end: now() + 30 * 86400, paid_count: 1 });
  await hook(subEvent(subId2, "subscription.charged"), `evt_auto_${Date.now()}`);
  assert.equal((await status("payfirst")).state, "active");
  // the mandate stops (halted): back to manual, reminders resume
  rz.subs.get(subId2).status = "halted"; rz.subs.get(subId2).current_end = now() + 2 * 86400;
  await syncSubscription(svc, tidOf(), subId2);
  assert.equal((await db.first("SELECT renewal_mode FROM billing_subscriptions WHERE tenant_id = ?", tidOf())).renewal_mode, "manual");
});

await t("migration keeps existing subscription shops on auto-renew (the live card subscriber keeps renewing)", async () => {
  const r = await db.first("SELECT renewal_mode, paid_until FROM billing_subscriptions WHERE tenant_id = ?", (await tenantBySlug(svc, "shop3")).id);
  assert.equal(r.renewal_mode, "auto"); assert.equal(r.paid_until, null);
  assert.equal((await status("shop3")).state, "active");
});

await t("lapsed shop: the admin offers the one-time pay-again link (never a mandate); auto-renew is a separate optional link", async () => {
  await setPaidUntil(now() - 5 * 86400); // paid month ended 5 days ago, grace over: the shop is paused
  assert.equal(await paused("payfirst"), true);
  const subsBefore = rz.creates.length;
  const b = await status("payfirst");
  assert.equal(b.canSell, false); assert.equal(b.renewalMode, "manual"); assert.ok(b.paidUntil);
  assert.match(b.payUrl, /\/api\/platform\/renew\?t=[^&]+&mode=pay$/, "a pay-again link");
  assert.match(b.autoRenewUrl, /\/api\/platform\/renew\?t=[^&]+&mode=auto$/, "set up auto-renew is its own optional link");
  assert.notEqual(b.payUrl, b.autoRenewUrl);
  // following the pay link starts a one-time Order and nothing recurring
  const token = new URL(b.payUrl).searchParams.get("t");
  const st = await pub("/api/platform/renew/start", { token, mode: "pay" });
  assert.equal(st.status, 200, st.text); assert.match(st.json.orderId, /^order_/); assert.equal(st.json.subscriptionId, undefined);
  assert.equal(rz.creates.length, subsBefore, "no Razorpay Subscription was created");
  // paying it reopens the shop at once
  payOrder(st.json.orderId, "pay_LAPSED000001");
  const v = await pub("/api/platform/renew/verify", { token, razorpay_payment_id: "pay_LAPSED000001", razorpay_order_id: st.json.orderId, razorpay_signature: signOrder(st.json.orderId, "pay_LAPSED000001") });
  assert.equal(v.json.state, "paid"); assert.equal(await paused("payfirst"), false);
  assert.equal(rz.creates.length, subsBefore, "still no mandate");
});

await t("a shop on a live automatic renewal (the card subscriber) is given no payment links: Razorpay charges it", async () => {
  const cancelsBefore = rz.cancels.length, createsBefore = rz.creates.length;
  const b = await status("shop3");
  assert.equal(b.renewalMode, "auto"); assert.equal(b.state, "active");
  assert.equal(b.payUrl, null); assert.equal(b.autoRenewUrl, null);
  assert.equal(rz.cancels.length, cancelsBefore); assert.equal(rz.creates.length, createsBefore, "viewing billing never touches the live subscription");
});

await t("a shop that doesn't need a plan is offered no links", async () => {
  const free = await call("GET", "/api/admin/billing", { tenant: "demo" });
  assert.equal(free.json.enabled, false); assert.equal(free.json.payUrl, undefined);
});

await t("sweep is idempotent across the cron and the traffic-driven path: one e-mail however many run at once", async () => {
  const email = "owner@payfirst.test";
  await setPaidUntil(now() + 2 * 86400 + 600); // inside the 3-day reminder window
  await db.run("UPDATE billing_subscriptions SET renewal_mode = 'manual' WHERE tenant_id = ?", tidOf());
  clearDevOutbox();
  const reset = () => db.run("UPDATE billing_meta SET value = '0' WHERE key = 'sweep:last'");
  await reset();
  // cron tick + a burst of traffic (each public request tries a background sweep) + a plain direct sweep, all at the same moment
  const hits = Array.from({ length: 4 }, () => call("GET", "/api/platform/pricing", { admin: false, tenant: undefined }));
  await Promise.all([maybeSweep(svc, { everySec: 15 * 60, wait: true }), runBillingSweep(svc), runBillingSweep(svc), ...hits]);
  await flush();
  assert.equal(mailsTo(email).length, 1, "exactly one reminder reached the owner");
  // the throttle: right after a sweep the cron does not repeat it, and even a forced run sends nothing new
  assert.equal(await maybeSweep(svc, { everySec: 15 * 60, wait: true }), null, "a sweep just ran: skipped");
  await reset();
  assert.equal((await maybeSweep(svc, { everySec: 15 * 60, wait: true })).sent, 0, "ran again, nothing left to send");
  assert.equal(mailsTo(email).length, 1);
  // the e-mail lock is per paid period: next period gets its own
  await setPaidUntil(now() + 86400 * 1.5);
  await reset();
  assert.equal((await maybeSweep(svc, { everySec: 15 * 60, wait: true })).sent, 1, "a new paid period is reminded again");
});

say(`billing: ${passed} passed`);
if (process.exitCode) say("billing tests FAILED");
