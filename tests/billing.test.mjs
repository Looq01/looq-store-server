// Hosted-plan billing tests: trial with card, one subscription per shop under concurrency, idempotent retries, signature checks,
// webhook de-duplication, out-of-order snapshots, self-healing after missed webhooks, cancel, and the "shop paused" guard.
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
const rz = { plans: [], creates: [], gets: 0, cancels: [], subs: new Map(), seq: 0, failGet: 0 };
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
  let m = path.match(/^\/v1\/subscriptions\/([^/]+)$/);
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

await t("pay-first: start is idempotent and creates ONE subscription under parallel clicks", async () => {
  const token = globalThis.__payfirst, before = rz.creates.length;
  const [a, b] = await Promise.all([pub("/api/platform/checkout/start", { token }), pub("/api/platform/checkout/start", { token })]);
  const ok = [a, b].filter((r) => r.status === 200);
  assert.ok(ok.length >= 1, `${a.status} ${b.status}`);
  assert.ok([a, b].every((r) => r.status === 200 || r.json?.error?.code === "billing_in_progress"));
  assert.equal(rz.creates.length - before, 1, "exactly one subscription created");
  const again = await pub("/api/platform/checkout/start", { token });
  assert.equal(again.json.subscriptionId, ok[0].json.subscriptionId, "same unpaid subscription handed back");
  assert.equal(rz.creates.at(-1).notes.shop, "payfirst"); assert.equal(rz.creates.at(-1).start_at, undefined);
  globalThis.__payfirstSub = again.json.subscriptionId;
});

await t("pay-first: a forged payment creates nothing; a real one creates the shop once and signs the owner in", async () => {
  const token = globalThis.__payfirst, sub = globalThis.__payfirstSub;
  const bad = await pub("/api/platform/checkout/verify", { token, razorpay_payment_id: "pay_FAKE000001", razorpay_subscription_id: sub, razorpay_signature: "0".repeat(64) });
  assert.equal(bad.status, 400); assert.equal(await tenantBySlug(svc, "payfirst"), null);
  rz.subs.get(sub).status = "active"; rz.subs.get(sub).current_end = now() + 30 * 86400; rz.subs.get(sub).paid_count = 1;
  const body = { token, razorpay_payment_id: "pay_REAL000001", razorpay_subscription_id: sub, razorpay_signature: sign("pay_REAL000001", sub) };
  const [v1, v2] = await Promise.all([pub("/api/platform/checkout/verify", body), pub("/api/platform/checkout/verify", body)]);
  assert.ok([v1, v2].some((v) => v.json?.state === "ready"), `${v1.text} ${v2.text}`);
  const ready = [v1, v2].find((v) => v.json?.state === "ready");
  assert.match(ready.json.redirect, /\/api\/auth\/handoff\?token=/);
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM tenants WHERE slug = 'payfirst'")).n, 1, "one shop");
  const t1 = await tenantBySlug(svc, "payfirst");
  assert.equal((await db.first("SELECT role, email_verified FROM users WHERE tenant_id = ?", t1.id)).role, "admin");
  assert.equal((await db.first("SELECT status FROM billing_subscriptions WHERE tenant_id = ?", t1.id)).status, "active");
  assert.equal(await paused("payfirst"), false, "paid shop is open");
  const again = await pub("/api/platform/checkout/verify", body);
  assert.equal(again.json.state, "ready"); assert.equal((await db.first("SELECT COUNT(*) AS n FROM tenants WHERE slug = 'payfirst'")).n, 1);
  assert.equal((await pub("/api/platform/checkout/info", { token })).json.state, "ready");
});

await t("pay-first: browser closed after paying -> the webhook creates the shop on its own", async () => {
  const raw = `signup-hooked-${Date.now()}`;
  await db.run("INSERT INTO platform_signups (token_hash, slug, store_name, name, email, password_hash, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)",
    sha(raw), "hooked", "Hooked", "Owner", "owner@hooked.test", await hashPassword("pw-123456789"), new Date().toISOString(), now() + 3600);
  const res = await handle(new Request(`http://localhost/api/platform/verify?token=${raw}`, { headers: { "x-forwarded-for": "10.9.0.2" }, redirect: "manual" }), svc);
  const token = res.headers.get("location").split("#")[1];
  const s = await pub("/api/platform/checkout/start", { token });
  rz.subs.get(s.json.subscriptionId).status = "active";
  const h = await hook(subEvent(s.json.subscriptionId, "subscription.activated"), `evt_signup_${Date.now()}`);
  assert.equal(h.status, 200, h.text); assert.equal(h.json.signup, "provisioned");
  assert.ok(await tenantBySlug(svc, "hooked"), "shop created by the webhook");
  assert.equal((await pub("/api/platform/checkout/info", { token })).json.state, "ready");
  const dup = await hook(subEvent(s.json.subscriptionId, "subscription.charged"), `evt_signup2_${Date.now()}`);
  assert.equal(dup.status, 200); assert.equal((await db.first("SELECT COUNT(*) AS n FROM tenants WHERE slug = 'hooked'")).n, 1);
});

await t("pay-first: an unpaid subscription never creates a shop (webhook or verify)", async () => {
  const raw = `signup-unpaid-${Date.now()}`;
  await db.run("INSERT INTO platform_signups (token_hash, slug, store_name, name, email, password_hash, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)",
    sha(raw), "unpaid", "Unpaid", "Owner", "owner@unpaid.test", await hashPassword("pw-123456789"), new Date().toISOString(), now() + 3600);
  const res = await handle(new Request(`http://localhost/api/platform/verify?token=${raw}`, { headers: { "x-forwarded-for": "10.9.0.3" }, redirect: "manual" }), svc);
  const token = res.headers.get("location").split("#")[1];
  const s = await pub("/api/platform/checkout/start", { token });
  const h = await hook(subEvent(s.json.subscriptionId, "subscription.pending"), `evt_unpaid_${Date.now()}`);
  assert.equal(h.json.signup, "not_paid"); assert.equal(await tenantBySlug(svc, "unpaid"), null);
  rz.subs.get(s.json.subscriptionId).status = "halted";
  const v = await pub("/api/platform/checkout/verify", { token, razorpay_payment_id: "pay_HALT000001", razorpay_subscription_id: s.json.subscriptionId, razorpay_signature: sign("pay_HALT000001", s.json.subscriptionId) });
  assert.equal(v.status, 402); assert.equal(await tenantBySlug(svc, "unpaid"), null);
});

say(`billing: ${passed} passed`);
if (process.exitCode) say("billing tests FAILED");
