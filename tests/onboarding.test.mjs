// Onboarding chat tests (looqstore.com "Create my shop" helper): e-mail code -> pay-first checkout, and the question-answering chat.
// Razorpay and Workers AI are mocked: nothing real is called.
// Run: npx tsc -p tsconfig.json && node tests/onboarding.test.mjs
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = process.env.LOOQ_DIST ? resolve(process.env.LOOQ_DIST) : resolve(root, "dist");
const dist = (p) => import(pathToFileURL(resolve(distDir, p)).href);
const { handle } = await dist("app.js");
const { NodeSqlite } = await dist("storage/sqlite.js");
const { MemoryKv } = await dist("storage/kv.js");
const { createTenant, tenantBySlug } = await dist("tenancy/tenants.js");
const { createUser } = await dist("auth/users.js");
const { devOutbox, clearDevOutbox } = await dist("mail/index.js");
const { provisionSignup } = await dist("billing/signupCheckout.js");
const { sanitizeReply } = await dist("onboarding/chat.js");

const db = new NodeSqlite(":memory:");
db.migrate(resolve(root, "migrations"));
const pending = [];
const svc = {
  env: {
    NODE_ENV: "development", TRUST_PROXY: "true", ADMIN_KEY: "test-admin-key-123", SESSION_SECRET: "s".repeat(48), PUBLIC_API_URL: "http://api.test",
    MAILER: "console", ALLOW_TENANT_HEADER: "true", DEFAULT_TENANT: "demo", PLATFORM_SIGNUP: "true", BASE_DOMAIN: "looqstore.com",
    BILLING_ENABLED: "true", BILLING_RAZORPAY_KEY_ID: "rzp_test_ONB123", BILLING_RAZORPAY_KEY_SECRET: "onbsecret1234567890", BILLING_RAZORPAY_WEBHOOK_SECRET: "hook-secret-123456",
  },
  db, kv: new MemoryKv(), waitUntil: (p) => { pending.push(p.catch(() => {})); },
};
const flush = async () => { for (let i = 0; i < 4 && pending.length; i++) await Promise.all(pending.splice(0)); };
const realLog = console.log;
console.log = () => {}; console.error = () => {}; console.warn = () => {};
const say = (s) => realLog(s);

// any Razorpay call (e.g. the first sync after a shop is created) fails quietly: nothing real is contacted
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.startsWith("https://api.razorpay.com/")) return new Response("{}", { status: 500 });
  return realFetch(input, init);
};

let ipN = 0;
const freshIp = () => `10.9.${Math.floor(ipN / 250)}.${ipN++ % 250}`;
async function call(method, path, { body, ip = freshIp(), headers = {} } = {}) {
  const h = { "x-forwarded-for": ip, ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await handle(new Request(`http://localhost${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" }), svc);
  await flush();
  const text = await res.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, json: j, text, headers: res.headers };
}
const start = (b, ip) => call("POST", "/api/platform/onboard/start", { body: b, ip });
const verify = (b, ip) => call("POST", "/api/platform/onboard/verify", { body: b, ip });
const chat = (messages, o = {}) => call("POST", "/api/platform/onboard/chat", { body: { messages, ...(o.page ? { page: o.page } : {}) }, ip: o.ip, headers: o.country ? { "cf-ipcountry": o.country } : {} });
const user = (content) => ({ role: "user", content });

let n = 0;
const fresh = (over = {}) => { n++; return { storeName: `Mira Studio ${n}`, subdomain: `mira-${n}-shop`, name: "Mira", email: `mira${n}@example.com`, ...over }; };
/** The newest code mailed to this address (the console mailer keeps the last mails in development). */
const mailedCode = (email) => { const m = devOutbox().find((x) => x.to === email); assert.ok(m, `a mail to ${email}`); return m.subject.match(/code: (\d{6})/)[1]; };
const otpKeys = () => [...svc.kv.m.keys()].filter((k) => k.startsWith("ob:otp:"));
const wrongCode = (code) => (code === "000000" ? "000001" : "000000");

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; say(`  ok  ${name}`); }
  catch (e) { say(`FAIL  ${name}\n${e.stack}`); process.exitCode = 1; }
}

await createTenant(svc, "demo", "Demo", { source: { kind: "demo" } });
await createTenant(svc, "taken-shop", "Taken Shop", { source: { kind: "demo" } });

await t("start -> verify: code is mailed, only a hash is stored, checkout link and a verified password-less sign-up row come back", async () => {
  clearDevOutbox();
  const b = fresh({ email: "mayank@gmail.com" });
  const s = await start(b);
  assert.equal(s.status, 202, s.text);
  assert.equal(s.headers.get("cache-control"), "no-store");
  assert.deepEqual(s.json, { ok: true, email: "m***@gmail.com", resendAfter: 60 });
  const code = mailedCode(b.email);
  const mail = devOutbox().find((x) => x.to === b.email);
  assert.match(mail.subject, /^Your looq store code: \d{6}$/);
  assert.match(mail.text, /expires in 10 minutes/); assert.match(mail.text, /ignore/i);
  const keys = otpKeys(); assert.equal(keys.length, 1);
  const stored = await svc.kv.get(keys[0]);
  assert.ok(!stored.includes(code), "the plain code is never stored"); assert.ok(!stored.includes(b.email), "nor the e-mail");
  assert.equal(JSON.parse(stored).attempts, 0);
  assert.equal(await db.first("SELECT 1 AS x FROM platform_signups WHERE email = ?", b.email), null, "nothing is created before the code is entered");

  const v = await verify({ email: b.email, code });
  assert.equal(v.status, 200, v.text);
  assert.match(v.json.checkoutUrl, /^https:\/\/looqstore\.com\/checkout#[A-Za-z0-9_-]{30,}$/);
  assert.equal(v.json.address, `${b.subdomain}.looqstore.com`);
  assert.equal(otpKeys().length, 0, "the code is single use");
  const row = await db.first("SELECT * FROM platform_signups WHERE email = ?", b.email);
  assert.equal(row.verified, 1); assert.equal(row.password_hash, ""); assert.equal(row.slug, b.subdomain); assert.equal(row.store_name, b.storeName); assert.equal(row.tenant_id, null);
  assert.ok(row.expires_at > Math.floor(Date.now() / 1000) + 6 * 86400, "the address is held for the checkout window");
  assert.equal((await verify({ email: b.email, code })).status, 410, "replaying the code fails");

  // the link opens the real checkout page data, and the address is held for this person
  const token = v.json.checkoutUrl.split("#")[1];
  const info = await call("POST", "/api/platform/checkout/info", { body: { token } });
  assert.equal(info.status, 200, info.text); assert.equal(info.json.state, "pay"); assert.equal(info.json.email, b.email); assert.equal(info.json.storeName, b.storeName);
  const other = await start(fresh({ subdomain: b.subdomain }));
  assert.equal(other.status, 409); assert.equal(other.json.error.code, "subdomain_taken");

  // after payment the owner exists without a usable password: verified, can't sign in with a guess, can reset it
  const owner = await provisionSignup(svc, { ...row, rzp_subscription_id: null });
  assert.ok(owner, "shop provisioned");
  const u = await db.first("SELECT * FROM users WHERE tenant_id = ? AND email = ?", owner.tenant.id, b.email);
  assert.equal(u.role, "admin"); assert.equal(u.email_verified, 1); assert.ok(!u.password_hash, "no password");
  const login = await call("POST", "/api/auth/login", { body: { email: b.email, password: "anything-at-all-123" }, headers: { "x-tenant": b.subdomain } });
  assert.equal(login.status, 401);
});

await t("wrong codes: attemptsLeft counts down and the 5th wrong try burns the code", async () => {
  const b = fresh(); await start(b);
  const code = mailedCode(b.email);
  for (const left of [4, 3, 2, 1]) {
    const r = await verify({ email: b.email, code: wrongCode(code) });
    assert.equal(r.status, 400); assert.equal(r.json.error.code, "invalid_code"); assert.equal(r.json.error.details.attemptsLeft, left);
  }
  const last = await verify({ email: b.email, code: wrongCode(code) });
  assert.equal(last.status, 410); assert.equal(last.json.error.code, "code_expired");
  assert.equal((await verify({ email: b.email, code })).status, 410, "even the right code is dead now");
  assert.equal(await db.first("SELECT 1 AS x FROM platform_signups WHERE email = ?", b.email), null);
});

await t("expired code and a code that was never requested both answer 410", async () => {
  const b = fresh(); await start(b);
  const code = mailedCode(b.email);
  const all = otpKeys();
  const mine = all[all.length - 1];
  const e = JSON.parse(await svc.kv.get(mine)); e.exp = Math.floor(Date.now() / 1000) - 1;
  await svc.kv.put(mine, JSON.stringify(e), 600);
  const r = await verify({ email: b.email, code });
  assert.equal(r.status, 410); assert.equal(r.json.error.code, "code_expired");
  assert.equal((await verify({ email: "nobody@example.com", code: "123456" })).status, 410);
  assert.equal((await verify({ email: b.email, code: "12ab" })).status, 422, "malformed code");
});

await t("address checks: taken shop, held address, reserved/short names, and the address re-checked when the code is entered", async () => {
  const a = await start(fresh({ subdomain: "taken-shop" }));
  assert.equal(a.status, 409); assert.equal(a.json.error.code, "subdomain_taken"); assert.ok(a.json.error.details.suggestion);
  assert.notEqual(a.json.error.details.suggestion, "taken-shop");
  assert.equal((await start(fresh({ subdomain: "ab" }))).status, 409);
  // two people pick the same free address; the first to enter their code gets it
  const x = fresh({ subdomain: "race-shop" }), y = fresh({ subdomain: "race-shop" });
  assert.equal((await start(x)).status, 202); assert.equal((await start(y)).status, 202);
  assert.equal((await verify({ email: x.email, code: mailedCode(x.email) })).status, 200);
  const late = await verify({ email: y.email, code: mailedCode(y.email) });
  assert.equal(late.status, 409); assert.equal(late.json.error.code, "subdomain_taken"); assert.ok(late.json.error.details.suggestion);
  // validation
  assert.equal((await start({ ...fresh(), email: "not-an-email" })).status, 422);
  assert.equal((await start({ ...fresh(), storeName: "x" })).status, 422);
  assert.equal((await start({ ...fresh(), name: "" })).status, 422);
});

await t("rate limits: 60 s resend cooldown, 3 per e-mail per hour, 10 per IP per hour, 20 verifies per IP", async () => {
  const b = fresh(); const ip = freshIp();
  assert.equal((await start(b, ip)).status, 202);
  const again = await start(b, ip);
  assert.equal(again.status, 429); assert.ok(again.json.error.details.retryAfterSeconds > 0 && again.json.error.details.retryAfterSeconds <= 60);
  // lift the cooldown (as if 60 s passed); the hourly per-email counter still holds
  const lift = async () => { for (const k of otpKeys()) { const e = JSON.parse(await svc.kv.get(k)); e.sentAt -= 120; await svc.kv.put(k, JSON.stringify(e), 600); } };
  await lift(); assert.equal((await start(b, freshIp())).status, 202);
  await lift(); assert.equal((await start(b, freshIp())).status, 202);
  await lift(); const fourth = await start(b, freshIp());
  assert.equal(fourth.status, 429); assert.equal(fourth.json.error.code, "rate_limited");
  // per IP
  const ip2 = freshIp(); let last;
  for (let i = 0; i < 11; i++) last = await start(fresh(), ip2);
  assert.equal(last.status, 429, "11th start from one IP in an hour");
  // verify
  const ip3 = freshIp(); let v;
  for (let i = 0; i < 21; i++) v = await verify({ email: "x@example.com", code: "123456" }, ip3);
  assert.equal(v.status, 429);
});

await t("no enumeration: an e-mail that already owns a shop gets the very same answer and mail", async () => {
  const demo = await tenantBySlug(svc, "taken-shop");
  await createUser(svc, demo.id, { email: "owner@example.com", name: "Owner", passwordHash: "x", role: "admin", verified: true });
  clearDevOutbox();
  const known = await start(fresh({ email: "owner@example.com" }));
  const unknown = await start(fresh({ email: "owner2@example.com" }));
  assert.equal(known.status, unknown.status);
  assert.deepEqual(Object.keys(known.json).sort(), Object.keys(unknown.json).sort());
  assert.equal(known.json.resendAfter, unknown.json.resendAfter);
  assert.ok(devOutbox().find((x) => x.to === "owner@example.com" && /code/.test(x.subject)), "a code is mailed either way");
});

await t("the endpoints stay closed when sign-up, billing or the mailer is off", async () => {
  const saved = { ...svc.env };
  svc.env.PLATFORM_SIGNUP = "false"; assert.equal((await start(fresh())).status, 404); assert.equal((await verify({ email: "a@example.com", code: "123456" })).status, 404);
  svc.env.PLATFORM_SIGNUP = "true"; svc.env.BILLING_ENABLED = "false"; assert.equal((await start(fresh())).status, 503);
  svc.env.BILLING_ENABLED = "true"; svc.env.NODE_ENV = "production"; svc.env.MAILER = "console";
  assert.equal((await start(fresh())).status, 503);
  Object.assign(svc.env, saved);
});

/* ------------------------------ chat ------------------------------ */
await t("chat (keyword fallback): price question in the visitor's currency, signup, sources; stateless and rolling", async () => {
  const inr = await chat([user("how much does it cost?")], { country: "IN" });
  assert.equal(inr.status, 200, inr.text); assert.equal(inr.json.mode, "basic");
  assert.match(inr.json.reply, /₹199/); assert.match(inr.json.reply, /GST/); assert.match(inr.json.reply, /upfront/);
  assert.ok(inr.json.suggestions.length > 0 && inr.json.suggestions.length <= 3);
  assert.equal(inr.headers.get("cache-control"), "no-store");
  const us = await chat([user("what's the price?")], { country: "US" });
  assert.match(us.json.reply, /\$/); assert.doesNotMatch(us.json.reply, /₹199 a month \+ GST/);
  assert.match((await chat([user("is there a free trial?")])).json.reply, /no free trial/i);
  assert.match((await chat([user("how do I sign up?")])).json.reply, /Create my shop/);
  assert.match((await chat([user("can I use google sheets?")])).json.reply, /Google Sheet/);
  assert.match((await chat([user("is it open source? can I self host")])).json.reply, /github\.com\/Looq01/);
  assert.match((await chat([user("tell me a joke about cats")])).json.reply, /support@looqstore\.com/);
  // 40 messages in: older ones are dropped silently, never a 422
  const long = Array.from({ length: 40 }, (_, i) => (i % 2 ? { role: "assistant", content: "ok" } : user("hello")));
  long.push(user("how much does it cost?"));
  assert.equal((await chat(long)).status, 200);
  assert.equal((await chat([user("hi")].concat([{ role: "assistant", content: "x".repeat(1001) }]))).status, 422, "single message over 1000 chars");
  assert.equal((await call("POST", "/api/platform/onboard/chat", { body: { messages: [] } })).status, 422);
  // nothing is stored per conversation
  assert.ok(![...svc.kv.m.keys()].some((k) => /conversation|history|session/i.test(k)));
});

await t("chat refuses pasted passwords, cards and OTPs, and never echoes them", async () => {
  for (const text of ["my password is Hunter2Hunter2", "password: s3cretPass!", "4111 1111 1111 1111", "here is my card 4111-1111-1111-1111 exp 12/29", "my otp is 482913", "482913"]) {
    const r = await chat([user(text)]);
    assert.equal(r.status, 200); assert.match(r.json.reply, /don't share/i, text);
    assert.ok(!/Hunter2|s3cret|4111|482913/.test(r.json.reply), "never echoed");
  }
  const em = await chat([user("my email is mira@example.com and my store is Mira Studio")]);
  assert.match(em.json.reply, /Create my shop/); assert.ok(!em.json.reply.includes("mira@example.com"));
});

await t("chat with Workers AI: prompt is compact, history capped at 16, secrets redacted, output sanitised (no HTML, only our links)", async () => {
  const calls = [];
  svc.env.AI = { run: async (model, input) => { calls.push({ model, input }); return { response: "Sure! <script>alert(1)</script><b>looq</b> is great. Visit http://evil.com/x or www.evil.org, [click here](https://phish.io/login) or evil.net/a. Docs: https://looqstore.com/privacy and github.com/Looq01/looq-store and https://github.com/evil/repo. Mail bad@evil.com or support@looqstore.com. javascript:alert(2)" }; } };
  const msgs = Array.from({ length: 30 }, (_, i) => (i % 2 ? { role: "assistant", content: `a${i}` } : user(`question ${i} order 1234567890`)));
  msgs.push(user("tell me about looq"));
  const r = await chat(msgs, { page: "/pricing" });
  assert.equal(r.status, 200, r.text); assert.equal(r.json.mode, "ai");
  assert.equal(calls.length, 1); assert.equal(calls[0].model, "@cf/meta/llama-3.1-8b-instruct"); assert.ok(calls[0].input.max_tokens <= 300);
  const sent = calls[0].input.messages;
  assert.equal(sent[0].role, "system"); assert.ok(sent.length <= 17, "system + at most 16 messages");
  assert.ok(sent[0].content.length < 6000, `compact prompt (${sent[0].content.length} chars)`);
  assert.match(sent[0].content, /never ask for|Never ask for/i); assert.match(sent[0].content, /₹|\$|£|€/);
  assert.ok(sent.slice(1).every((m) => !/1234567890/.test(m.content)), "long numbers never reach the model");
  assert.equal(sent[sent.length - 1].content, "tell me about looq");
  const out = r.json.reply;
  assert.ok(!/[<>]/.test(out), out); assert.ok(!/evil|phish|alert\(|javascript/i.test(out), out);
  assert.match(out, /looqstore\.com\/privacy/); assert.match(out, /github\.com\/Looq01\/looq-store/); assert.match(out, /support@looqstore\.com/);
  assert.ok(r.json.suggestions.length <= 3);
  // sanitiser on its own
  assert.equal(sanitizeReply("go to https://looqstore.com.evil.com/x now"), "go to now");
  assert.equal(sanitizeReply("ftp://looqstore.com/x"), "");
  assert.ok(sanitizeReply("a ".repeat(2000)).length <= 702);
  // the model's answer is sanitised even if it says nothing useful: fall back to keywords
  svc.env.AI = { run: async () => ({ response: "<br><img src=x onerror=1>" }) };
  assert.equal((await chat([user("how much?")])).json.mode, "basic");
  svc.env.AI = { run: async () => { throw new Error("down"); } };
  assert.equal((await chat([user("how much?")])).json.mode, "basic", "model failure falls back");
});

await t("chat caps: global daily Workers AI cap falls back to keywords; per-IP daily cap answers 429", async () => {
  let ran = 0;
  svc.env.AI = { run: async () => { ran++; return { response: "hello from the model" }; } };
  const day = new Date().toISOString().slice(0, 10);
  const setCount = (k, n) => svc.db.run("INSERT INTO counters (k, n, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n, exp = excluded.exp", k, n, Math.floor(Date.now() / 1000) + 3600);
  await setCount(`ob:ai:${day}`, 400);
  const capped = await chat([user("how much?")]);
  assert.equal(capped.json.mode, "basic"); assert.equal(ran, 0, "no model call once the daily cap is used");
  await setCount(`ob:ai:${day}`, 5);
  assert.equal((await chat([user("how much?")])).json.mode, "ai"); assert.equal(ran, 1);
  const ip = freshIp();
  await setCount(`ob:chat:ip:${ip}:${day}`, 150);
  const over = await chat([user("hi")], { ip });
  assert.equal(over.status, 429); assert.ok(over.json.error.details.retryAfterSeconds > 0);
  // 20 a minute per IP
  const ip2 = freshIp(); let last;
  for (let i = 0; i < 21; i++) last = await chat([user("hi")], { ip: ip2 });
  assert.equal(last.status, 429);
  delete svc.env.AI;
});

say(`\n${passed} onboarding tests passed`);
