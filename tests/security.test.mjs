// Security regression tests. Run: npx tsc -p tsconfig.json && node tests/security.test.mjs
// One test per fixed finding (see docs/SECURITY.md). In-process: no network, no server.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createHmac } from "node:crypto";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const load = (p) => import(new URL(`../dist/${p}`, import.meta.url));
const { handle } = await load("app.js");
const { NodeSqlite } = await load("storage/sqlite.js");
const { MemoryKv } = await load("storage/kv.js");
const { isPrivateHost, assertPublicHttpsUrl } = await load("sources/types.js");
const { neutralizeFormula, toCsv, safeRow } = await load("catalog/csv.js");
const { sanitizeMarkdown, isDangerousScheme } = await load("commerce/util.js");
const { secretKey } = await load("auth/guard.js");
const { linkOrigin } = await load("auth/users.js");
const { clientIp, setPeerIp } = await load("http/peer.js");
const { originAllowed } = await load("http/cors.js");
const { configProblems } = await load("env.js");
const { adminKeyUsable } = await load("http/router.js");

const db = new NodeSqlite(":memory:");
db.migrate(resolve(root, "migrations"));
const kv = new MemoryKv();
const pending = [];
const DEV = { NODE_ENV: "development", TRUST_PROXY: "true", ADMIN_KEY: "test-admin-key-123", SESSION_SECRET: "s".repeat(48), STOREFRONT_URL: "http://{slug}.shop.test", ADMIN_URL: "http://{slug}.admin.test", PUBLIC_API_URL: "http://api.test", MAILER: "console", ALLOW_TENANT_HEADER: "true", DEFAULT_TENANT: "demo", PLATFORM_SIGNUP: "true" };
const mk = (env = {}) => ({ env: { ...DEV, ...env }, db, kv, waitUntil: (p) => { pending.push(p); } });
const svc = mk();
const flush = () => Promise.all(pending.splice(0));
const realLog = console.log; console.log = () => {};
console.error = () => {};

let ipN = 0;
async function call(method, path, { body, headers = {}, jar, ip, tenant, s = svc, raw } = {}) {
  const h = { ...headers };
  if (ip !== null) h["x-forwarded-for"] = ip ?? `10.9.${Math.floor(ipN / 250)}.${ipN++ % 250}`;
  if (body !== undefined && raw === undefined) h["content-type"] = "application/json";
  if (jar && Object.keys(jar).length) h.cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  if (tenant) h["x-tenant"] = tenant;
  const res = await handle(new Request(`http://localhost${path}`, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), redirect: "manual" }), s);
  await flush();
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  if (jar) for (const sc of res.headers.getSetCookie?.() ?? []) { const [kv0] = sc.split(";"); const i = kv0.indexOf("="); const k = kv0.slice(0, i), v = decodeURIComponent(kv0.slice(i + 1)); if (/Max-Age=0/i.test(sc)) delete jar[k]; else jar[k] = v; }
  return { status: res.status, json, text, headers: res.headers };
}
const KEY = { "x-admin-key": DEV.ADMIN_KEY };
const PW = "correct-horse-battery";
async function login(email, password) {
  const jar = {};
  const r = await call("POST", "/api/auth/login", { body: { email, password }, jar });
  assert.equal(r.status, 200, r.text);
  return { jar, csrf: { "x-csrf-token": r.json.csrfToken } };
}

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; realLog(`  ok  ${name}`); }
  catch (e) { realLog(`FAIL  ${name}\n${e.stack}`); process.exitCode = 1; }
}

// fixtures: root admin (demo), a staff user, and a second tenant ("acme-store")
let admin, staff, acmeAdmin;
await call("POST", "/api/admin/bootstrap-admin", { body: { name: "Root", email: "root@example.com", password: "root-password-9876" }, headers: KEY });
admin = await login("root@example.com", "root-password-9876");
assert.equal((await call("POST", "/api/admin/users", { jar: admin.jar, headers: admin.csrf, body: { name: "Sam Staff", email: "sam@example.com", password: "staff-password-42", role: "staff" } })).status, 201);
staff = await login("sam@example.com", "staff-password-42");
const signup = await call("POST", "/api/platform/tenants", { body: { storeName: "Acme Store", email: "owner@acme.test", password: "owner-password-777", name: "Olive Owner" }, ip: "192.0.2.77" });
assert.equal(signup.status, 201, signup.text);
{ // the shop only exists once the owner opens the link from the confirmation email
  const mail = (await call("GET", "/api/dev/outbox?to=owner%40acme.test", { headers: KEY })).json.items[0];
  const link = mail.text.match(/\/api\/platform\/verify\?token=\S+/)[0];
  assert.equal((await call("GET", link)).status, 302);
}

// ---------------------------------------------------------------------------------------------------------------------
await t("tenant selection: X-Tenant is ignored unless explicitly allowed (cross-tenant access)", async () => {
  const on = await call("GET", "/api/tenant/public", { tenant: "acme-store" });
  assert.equal(on.json.slug, "acme-store", "dev + ALLOW_TENANT_HEADER=true keeps the test/dev behaviour");
  const off = await call("GET", "/api/tenant/public", { tenant: "acme-store", s: mk({ ALLOW_TENANT_HEADER: "false" }) });
  assert.notEqual(off.json?.slug, "acme-store");
  const prod = await call("GET", "/api/tenant/public", { tenant: "acme-store", s: mk({ NODE_ENV: "production", ALLOW_TENANT_HEADER: undefined, SESSION_SECRET: "p".repeat(40) }) });
  assert.notEqual(prod.json?.slug, "acme-store", "unset in production = off");
  const weird = await call("GET", "/api/tenant/public", { tenant: "acme-store' OR '1'='1" });
  assert.ok(weird.status === 404 || weird.json?.slug !== "acme-store");
  assert.ok(configProblems({ NODE_ENV: "production", SESSION_SECRET: "p".repeat(40), ALLOW_TENANT_HEADER: "true" }).fatal.some((m) => /ALLOW_TENANT_HEADER/.test(m)));
});

await t("client IP: forwarded headers are not trusted on their own (rate-limit bypass)", async () => {
  const req = (h) => new Request("http://x/", { headers: h });
  const nodeNoProxy = { NODE_ENV: "production" };
  const spoof = req({ "x-forwarded-for": "1.2.3.4", "cf-connecting-ip": "5.6.7.8" });
  assert.equal(clientIp(spoof, nodeNoProxy), "unknown");
  setPeerIp(spoof, "203.0.113.9");
  assert.equal(clientIp(spoof, nodeNoProxy), "203.0.113.9", "the socket peer wins without TRUST_PROXY");
  assert.equal(clientIp(req({ "x-forwarded-for": "1.2.3.4, 9.9.9.9", "cf-connecting-ip": "5.6.7.8" }), { TRUST_PROXY: "true" }), "9.9.9.9", "rightmost = the hop our own proxy appended");
  assert.equal(clientIp(req({ "x-forwarded-for": "6.6.6.6, 1.2.3.4, 9.9.9.9" }), { TRUST_PROXY: "true", TRUST_PROXY_HOPS: "2" }), "1.2.3.4");
  assert.equal(clientIp(req({ "x-forwarded-for": "<script>" }), { TRUST_PROXY: "true" }), "unknown", "garbage is not an IP");
  assert.equal(clientIp(req({ "cf-connecting-ip": "5.6.7.8", "x-forwarded-for": "1.1.1.1" }), { DB: {} }), "5.6.7.8", "Workers: CF-Connecting-IP only");
  // end to end: rotating a spoofed X-Forwarded-For does NOT reset the login limiter when the proxy is not trusted
  const strict = mk({ TRUST_PROXY: undefined });
  let blocked = false;
  for (let i = 0; i < 40 && !blocked; i++) {
    const r = await call("POST", "/api/auth/login", { s: strict, ip: `198.51.100.${i}`, body: { email: `nobody${i}@example.com`, password: "wrong-password-xx" } });
    if (r.status === 429) blocked = true;
  }
  assert.ok(blocked, "one real client must hit the per-IP limit however many XFF values it sends");
});

await t("admin key: ignored when short outside development; sessions need >=32 char secret", async () => {
  assert.equal(adminKeyUsable({ NODE_ENV: "production", ADMIN_KEY: "short" }), false);
  assert.equal(adminKeyUsable({ NODE_ENV: "production", ADMIN_KEY: "k".repeat(16) }), true);
  assert.equal(adminKeyUsable({ NODE_ENV: "development", ADMIN_KEY: "dev" }), true);
  assert.equal(adminKeyUsable({ NODE_ENV: "production" }), false);
  const shortKey = mk({ NODE_ENV: "production", ADMIN_KEY: "short-key", SESSION_SECRET: "p".repeat(40), ALLOW_TENANT_HEADER: undefined });
  assert.equal((await call("GET", "/api/admin/users", { s: shortKey, headers: { "x-admin-key": "short-key" } })).status, 401);
  assert.throws(() => secretKey({ env: { NODE_ENV: "production", SESSION_SECRET: "short" } }), (e) => e.status === 503);
  assert.throws(() => secretKey({ env: { NODE_ENV: "production" } }), (e) => e.status === 503);
  assert.equal(secretKey({ env: { NODE_ENV: "production", SESSION_SECRET: "p".repeat(32) } }), "p".repeat(32));
  assert.ok(configProblems({ NODE_ENV: "production", SESSION_SECRET: "short" }).fatal.length >= 1);
  assert.equal(configProblems({ NODE_ENV: "development" }).fatal.length, 0);
});

await t("reset/verify links never use the Host header outside development (host-header poisoning)", async () => {
  const prodNoBase = { env: { NODE_ENV: "production" } };
  assert.throws(() => linkOrigin(prodNoBase, "demo", "https://evil.example"), (e) => e.status === 503);
  assert.equal(linkOrigin({ env: { NODE_ENV: "production", BASE_DOMAIN: "shop.example" } }, "demo", "https://evil.example"), "https://demo.shop.example");
  assert.equal(linkOrigin({ env: { NODE_ENV: "production", PUBLIC_API_URL: "https://api.example/" } }, "demo", "https://evil.example"), "https://api.example");
  // end to end: a forged Host cannot redirect the mailed link
  await call("POST", "/api/auth/register", { body: { name: "Vic Tim", email: "victim@example.com", password: PW }, headers: { host: "evil.example" }, s: mk({ PUBLIC_API_URL: "http://api.test" }) });
  const out = await call("GET", "/api/dev/outbox?to=victim%40example.com", { headers: KEY });
  assert.ok(out.json.items.length >= 1);
  for (const m of out.json.items) assert.doesNotMatch(m.text, /evil\.example/);
});

await t("SSRF: isPrivateHost covers IPv4-mapped IPv6 (hex form), link-local, ULA, metadata, odd IPv4 notations", () => {
  const bad = ["localhost", "127.0.0.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "[::1]", "[::]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[::ffff:a9fe:a9fe]", "[fe80::1]", "[fd00::1]", "[fc00::1]", "[64:ff9b::7f00:1]", "[2002:7f00:1::]",
    "metadata.google.internal", "foo.internal", "foo.local", "foo.localhost", "127.0.0.1.nip.io", "10.0.0.1.sslip.io", "169.254.169.254.xip.io"];
  for (const h of bad) assert.equal(isPrivateHost(h), true, `${h} must be private`);
  const good = ["example.com", "docs.google.com", "8.8.8.8", "1.1.1.1", "[2606:4700:4700::1111]", "cdn.shop.example.org"];
  for (const h of good) assert.equal(isPrivateHost(h), false, `${h} must be public`);
  for (const u of ["https://[::ffff:7f00:1]/x", "https://169.254.169.254/latest/meta-data", "http://example.com/x", "https://user:pw@example.com/x"]) {
    assert.throws(() => assertPublicHttpsUrl(u), `${u} must be refused`);
  }
  for (const u of ["https://0x7f.1/", "https://2130706433/", "https://127.1/", "https://017700000001/"]) assert.throws(() => assertPublicHttpsUrl(u), `${u} (odd IPv4 notation) must be refused`);
  assert.ok(assertPublicHttpsUrl("https://example.com/a.csv"));
});

await t("SSRF: a public file URL that redirects to a private address is refused (no redirect following)", async () => {
  const strictSvc = mk({ NODE_ENV: "production", SESSION_SECRET: "p".repeat(40), ALLOW_TENANT_HEADER: undefined });
  const { filesSource } = await load("sources/files.js");
  const realFetch = globalThis.fetch;
  const hits = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    hits.push(url);
    if (url.startsWith("https://files.example.com/")) return new Response(null, { status: 302, headers: { location: "https://[::ffff:a9fe:a9fe]/latest/meta-data/" } });
    return new Response("SECRET", { status: 200 });
  };
  try {
    const tenant = { id: "t1", slug: "t1", config: { source: { kind: "csv", fileUrl: "https://files.example.com/p.csv" } } };
    await assert.rejects(() => filesSource("csv").load(strictSvc, tenant, {}));
    assert.ok(!hits.some((u) => u.includes("a9fe") || u.includes("169.254")), `must not fetch the redirect target: ${hits}`);
  } finally { globalThis.fetch = realFetch; }
});

await t("stored XSS: markdown / props can't smuggle javascript: links through entities or tabs", () => {
  const evil = ["[x](javascript:alert(1))", "[x](JaVaScRiPt:alert(1))", "[x](java\tscript:alert(1))", "[x](&#106;avascript:alert(1))", "[x](&#x6A;avascript:alert(1))", "[x](  javascript:alert(1))",
    "[x]: javascript:alert(1)", "[x](data:text/html;base64,PHNjcmlwdD4=)", "[x](vbscript:msgbox(1))", "<a href=\"javascript:alert(1)\">x</a>", "<script>alert(1)</script>", "<img src=x onerror=alert(1)>"];
  for (const e of evil) {
    const out = sanitizeMarkdown(e);
    assert.doesNotMatch(out, /javascript\s*:|&#x?6a|vbscript:|data:text|<script|onerror/i, `${e} -> ${out}`);
  }
  assert.match(sanitizeMarkdown("[ok](https://example.com/a)"), /\(https:\/\/example\.com\/a\)/);
  assert.equal(isDangerousScheme("&#106;avascript:alert(1)"), true);
  assert.equal(isDangerousScheme("jav\tascript:x"), true);
  assert.equal(isDangerousScheme("https://example.com"), false);
  assert.equal(isDangerousScheme("/relative/path"), false);
});

await t("CSV / Excel formula injection: dangerous cells are quoted, real numbers are kept", () => {
  for (const s of ["=cmd|' /C calc'!A0", "@SUM(1+1)", "+1+1", "-1+1", "=HYPERLINK(\"http://evil\")", "\t=1+1", "\r=1+1"]) assert.equal(neutralizeFormula(s), `'${s}`, s);
  for (const s of ["+91 98765 43210", "-5", "12.5", "hello", "", "a=b", "Nike - Air"]) assert.equal(neutralizeFormula(s), s, s);
  assert.deepEqual(safeRow(["=1+1", 5, null, "ok"]), ["'=1+1", 5, null, "ok"]);
  const csv = toCsv([["name", "note"], ["Eve", "=1+1"], ["Bob", "@evil"]]);
  assert.match(csv, /'=1\+1/); assert.match(csv, /'@evil/);
  assert.doesNotMatch(csv, /(^|,|\n)=1\+1/);
});

await t("staff cannot repoint the data source, mint MCP keys or set third-party ad scripts", async () => {
  const csrf = staff.csrf;
  assert.equal((await call("PUT", "/api/admin/source/config", { jar: staff.jar, headers: csrf, body: { kind: "csv", fileUrl: "https://example.com/a.csv" } })).status, 403);
  assert.equal((await call("POST", "/api/admin/mcp/keys", { jar: staff.jar, headers: csrf, body: { label: "x" } })).status, 403);
  assert.equal((await call("DELETE", "/api/admin/mcp/keys/mk_1", { jar: staff.jar, headers: csrf })).status, 403);
  assert.equal((await call("PUT", "/api/admin/ads", { jar: staff.jar, headers: csrf, body: {} })).status, 403);
  assert.equal((await call("GET", "/api/admin/source/config", { jar: staff.jar })).status, 200, "staff can still read");
  // admin passes the role check (any later validation error is fine, but never 401/403)
  const a = await call("PUT", "/api/admin/ads", { jar: admin.jar, headers: admin.csrf, body: {} });
  assert.ok(a.status !== 401 && a.status !== 403, a.text);
});

await t("a Google Sheet can be connected to one store only", async () => {
  const sheet = "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcDE/edit";
  const first = await call("PUT", "/api/admin/source/config", { jar: admin.jar, headers: admin.csrf, body: { kind: "gsheet", sheetUrl: sheet } });
  assert.equal(first.status, 200, first.text);
  // the other tenant's admin (by key + tenant header in dev) tries the same sheet
  const second = await call("PUT", "/api/admin/source/config", { headers: KEY, tenant: "acme-store", body: { kind: "gsheet", sheetUrl: sheet } });
  assert.equal(second.status, 409, second.text);
  assert.equal(second.json.error.code, "sheet_in_use");
  // same tenant may re-save its own sheet
  assert.equal((await call("PUT", "/api/admin/source/config", { jar: admin.jar, headers: admin.csrf, body: { kind: "gsheet", sheetUrl: sheet } })).status, 200);
});

await t("CORS: exact allow-list, no wildcard, no localhost outside development, Vary: Origin", async () => {
  assert.equal(originAllowed({ NODE_ENV: "production" }, "http://localhost:3000"), false);
  assert.equal(originAllowed({ NODE_ENV: "development" }, "http://localhost:3000"), true);
  assert.equal(originAllowed({ NODE_ENV: "production", CORS_ORIGINS: "https://a.example,https://b.example" }, "https://a.example"), true);
  assert.equal(originAllowed({ NODE_ENV: "production", CORS_ORIGINS: "https://a.example" }, "https://a.example.evil.com"), false);
  assert.equal(originAllowed({ NODE_ENV: "production", CORS_ORIGINS: "https://a.example" }, "http://a.example"), false);
  assert.equal(originAllowed({ NODE_ENV: "production", CORS_ORIGINS: "*" }, "https://anything.example"), false);
  const s = mk({ CORS_ORIGINS: "https://shop.example" });
  const ok = await call("GET", "/api/tenant/public", { s, headers: { origin: "https://shop.example" } });
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://shop.example");
  assert.equal(ok.headers.get("access-control-allow-credentials"), "true");
  assert.match(ok.headers.get("vary") ?? "", /Origin/i);
  const no = await call("GET", "/api/tenant/public", { s, headers: { origin: "https://evil.example" } });
  assert.equal(no.headers.get("access-control-allow-origin"), null);
  assert.match(no.headers.get("vary") ?? "", /Origin/i);
  const pre = await call("OPTIONS", "/api/orders", { s, headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
  assert.equal(pre.headers.get("access-control-allow-origin"), null);
});

await t("response headers: nosniff, frame deny, no-store on private / error / mutating responses", async () => {
  const pub = await call("GET", "/api/tenant/public");
  assert.equal(pub.headers.get("x-content-type-options"), "nosniff");
  assert.equal(pub.headers.get("x-frame-options"), "DENY");
  assert.equal(pub.headers.get("referrer-policy"), "no-referrer");
  const me = await call("GET", "/api/admin/users", { jar: admin.jar });
  assert.match(me.headers.get("cache-control") ?? "", /no-store/);
  const lg = await call("POST", "/api/auth/login", { body: { email: "root@example.com", password: "wrong-password-xx" } });
  assert.equal(lg.status, 401);
  assert.match(lg.headers.get("cache-control") ?? "", /no-store/);
  const nf = await call("GET", "/api/definitely-not-a-route");
  assert.match(nf.headers.get("cache-control") ?? "", /no-store/);
  assert.doesNotMatch(nf.text, /\bat .*\.(ts|js):\d+/, "no stack traces");
});

await t("CSRF: a non-Bearer Authorization header does not turn a cookie session into a CSRF-exempt bearer", async () => {
  const noCsrf = await call("PATCH", "/api/auth/me", { jar: { ...admin.jar }, body: { name: "Mallory" } });
  assert.equal(noCsrf.status, 403, "cookie session without CSRF token is refused");
  const tricky = await call("PATCH", "/api/auth/me", { jar: { ...admin.jar }, headers: { authorization: "Basic Zm9vOmJhcg==" }, body: { name: "Mallory" } });
  assert.equal(tricky.status, 403, tricky.text);
  const tricky2 = await call("PATCH", "/api/auth/me", { jar: { ...admin.jar }, headers: { authorization: "Token abc" }, body: { name: "Mallory" } });
  assert.equal(tricky2.status, 403);
});

await t("contact form: the acknowledgement mail never echoes the sender's text (no mail relay)", async () => {
  const marker = "PAY-ME-BTC-xyz-123";
  const r = await call("POST", "/api/contact", { body: { name: `Phisher ${marker}`, email: "target@example.com", subject: "hi", message: `Your account is locked. Visit http://evil.example ${marker}` } });
  assert.ok(r.status === 200 || r.status === 201 || r.status === 202, r.text);
  const out = await call("GET", "/api/dev/outbox?to=target%40example.com", { headers: KEY });
  assert.ok(out.json.items.length >= 1, "an acknowledgement is still sent");
  for (const m of out.json.items) { assert.doesNotMatch(m.text + (m.html ?? "") + (m.subject ?? ""), new RegExp(marker)); assert.doesNotMatch(m.text, /evil\.example/); }
});

await t("register: per-address mail-bombing limit", async () => {
  let limited = false;
  for (let i = 0; i < 8; i++) {
    const r = await call("POST", "/api/auth/register", { body: { name: "Mail Bomb", email: "bombed@example.com", password: PW } });
    if (r.status === 429) { limited = true; break; }
  }
  assert.ok(limited, "the same address can't be mailed over and over from rotating IPs");
});

await t("payments: platform Razorpay webhook needs a valid signature AND an amount equal to the order total", async () => {
  const s = mk({ RAZORPAY_WEBHOOK_SECRET: "whsec_test", RAZORPAY_KEY_ID: "rzp_test_x", RAZORPAY_KEY_SECRET: "sec" });
  const body = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_1", order_id: "order_nope", status: "captured" } } } });
  const sig = createHmac("sha256", "whsec_test").update(body).digest("hex");
  assert.equal((await call("POST", "/webhooks/razorpay", { s, raw: body })).status, 401, "no signature");
  assert.equal((await call("POST", "/webhooks/razorpay", { s, raw: body, headers: { "x-razorpay-signature": "00".repeat(32) } })).status, 401, "bad signature");
  const r = await call("POST", "/webhooks/razorpay", { s, raw: body, headers: { "x-razorpay-signature": sig, "content-type": "application/json" } });
  assert.equal(r.status, 200);
  assert.notEqual(r.json?.status, "paid", "an unknown order with no amount never marks anything paid");
  assert.equal((await call("POST", "/webhooks/razorpay", { raw: body, headers: { "x-razorpay-signature": sig } })).status, 503, "without a configured secret the endpoint is closed");
});

await t("own-payment return URL: a client-sent Origin is only honoured when allow-listed (end-to-end: ordermodes.test.mjs)", () => {
  assert.equal(originAllowed({ NODE_ENV: "production", CORS_ORIGINS: "https://shop.example" }, "https://evil.example"), false);
  assert.equal(originAllowed({ NODE_ENV: "production", CORS_ORIGINS: "https://shop.example" }, "https://shop.example"), true);
});

await t("tenant isolation: one tenant's admin session cannot act on another tenant", async () => {
  // root (demo) session used against the other tenant's host/header is not an admin there
  const r = await call("GET", "/api/admin/users", { jar: admin.jar, tenant: "acme-store" });
  assert.ok(r.status === 401 || r.status === 403, `got ${r.status}`);
  const w = await call("PUT", "/api/admin/ads", { jar: admin.jar, headers: admin.csrf, tenant: "acme-store", body: {} });
  assert.ok(w.status === 401 || w.status === 403, `got ${w.status}`);
});

await t("secrets are not returned or logged by the config endpoints", async () => {
  const logs = [];
  const orig = console.log, origE = console.error;
  console.log = (...a) => logs.push(a.join(" ")); console.error = (...a) => logs.push(a.join(" "));
  try {
    const r = await call("GET", "/api/admin/source/config", { jar: admin.jar });
    assert.doesNotMatch(r.text, /PRIVATE KEY|SESSION_SECRET|test-admin-key-123/);
    const me = await call("GET", "/api/auth/me", { jar: admin.jar });
    assert.doesNotMatch(me.text, /password_hash|passwordHash|pbkdf2|salt/i);
  } finally { console.log = orig; console.error = origE; }
  assert.ok(!logs.some((l) => /test-admin-key-123|s{48}/.test(l)));
});

await t("staff cannot change where customers pay (orderModes) or ad creatives; owners can; changes are audited", async () => {
  const patch = { orderModes: { ownPayment: { enabled: true, provider: "upi", upiId: "thief@okbank" } } };
  const denied = await call("PUT", "/api/admin/storefront", { jar: staff.jar, headers: staff.csrf, body: patch });
  assert.equal(denied.status, 403, denied.text);
  const branding = await call("PUT", "/api/admin/storefront", { jar: staff.jar, headers: staff.csrf, body: { tagline: "Staff can still edit copy" } });
  assert.equal(branding.status, 200, branding.text);
  const csv = await call("POST", "/api/admin/storefront/import?filename=x.json", { jar: staff.jar, headers: staff.csrf, raw: JSON.stringify(patch) });
  assert.equal(csv.status, 403, csv.text);
  const cr = await call("POST", "/api/admin/ads/creatives", { jar: staff.jar, headers: staff.csrf, body: {} });
  assert.equal(cr.status, 403);
  const owner = await call("PUT", "/api/admin/storefront", { jar: admin.jar, headers: admin.csrf, body: patch });
  assert.equal(owner.status, 200, owner.text);
  const rows = await db.all("SELECT action FROM integration_audit WHERE channel = 'admin'");
  assert.ok(rows.some((r) => r.action === "storefront_saved"));
});

await t("logo/favicon SVG data images: handler/entity/href tricks are rejected", async () => {
  const { isSafeDataImage } = await load("commerce/util.js");
  const b64 = (s) => "data:image/svg+xml;base64," + Buffer.from(s).toString("base64");
  assert.equal(isSafeDataImage(b64('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><linearGradient id="g"/></defs><rect width="10" height="10" fill="url(#g)"/></svg>')), true);
  for (const bad of [
    "<svg/onload=alert(1)>", '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" onclick="x()"/></svg>', '<svg"onload="x"/>',
    '<svg><a href="&#106;avascript:alert(1)"><rect/></a></svg>', '<svg><a xlink:href="https://evil.test"><rect/></a></svg>',
    '<svg><use href="https://evil.test/x.svg#a"/></svg>', "<svg><script>1</script></svg>", '<svg><animate attributeName="href" values="javascript:alert(1)"/></svg>',
    '<svg><style>@import "https://evil.test/a.css";</style></svg>', '<svg><image href="data:text/html,x"/></svg>',
  ]) assert.equal(isSafeDataImage(b64(bad)), false, bad);
});

await t("<slug>-admin.<base> resolves to the store, and nobody can register a slug that ends in -admin", async () => {
  const { resolveTenant, slugAvailable, createTenant } = await load("tenancy/tenants.js");
  const prod = mk({ NODE_ENV: "production", BASE_DOMAIN: "looq.test", ALLOW_TENANT_HEADER: "false" });
  const acme = await createTenant(prod, "acme-shop", "Acme");
  const at = async (host) => resolveTenant(prod, new Request(`https://${host}/api/tenant/public`, { headers: { host } }));
  assert.equal((await at("acme-shop.looq.test"))?.id, acme.id);
  assert.equal((await at("acme-shop-admin.looq.test"))?.id, acme.id);
  assert.equal(await at("admin.looq.test"), null, "bare admin host is not a store");
  assert.equal(await at("api.looq.test"), null);
  assert.equal(await slugAvailable(prod, "evil-admin"), false);
});

await t("assistant output: external markdown links are reduced to their label, in-store links stay", async () => {
  const { stripExternalLinks } = await load("ai/sanitize.js");
  assert.equal(stripExternalLinks("Pay at [secure checkout](https://evil.example/pay) now"), "Pay at secure checkout now");
  assert.equal(stripExternalLinks("[x](//evil.example) [y](/\\evil.example) [z](javascript:void)"), "x y z");
  assert.equal(stripExternalLinks("See [this](/p/shirt-1)"), "See [this](/p/shirt-1)");
});

await t("checkout Idempotency-Key cannot enter the chat-order ref namespace", async () => {
  const r = await call("POST", "/api/checkout", { headers: { "idempotency-key": "chat:LQ-ABC234" }, body: {} });
  assert.equal(r.status, 422);
  assert.equal(r.json?.error?.code, "invalid_idempotency_key");
});

realLog(`\n${passed} passed`);
