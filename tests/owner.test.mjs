// Owner dashboard: owner accounts (email + password, Google), the unchanged legacy sign-in, and the stats payload.
// Run: npx tsc -p tsconfig.json && node tests/owner.test.mjs   (LOOQ_DIST=<dir> to test another build)
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = process.env.LOOQ_DIST ? resolve(process.env.LOOQ_DIST) : resolve(root, "dist");
const dist = (p) => import(pathToFileURL(resolve(distDir, p)).href);
const { handle } = await dist("app.js");
const { NodeSqlite } = await dist("storage/sqlite.js");
const { MemoryKv } = await dist("storage/kv.js");
const { createTenant } = await dist("tenancy/tenants.js");
const { clearStatsCache } = await dist("owner/stats.js");

const db = new NodeSqlite(":memory:");
db.migrate(resolve(root, "migrations"));
const LEGACY_PW = "legacy-password-0123456789";
const CLIENT = "client-123.apps.googleusercontent.com";
const svc = {
  env: { NODE_ENV: "development", TRUST_PROXY: "true", ADMIN_KEY: "test-admin-key-123", SESSION_SECRET: "s".repeat(48), SYSTEM_ADMIN_PASSWORD: LEGACY_PW,
    GOOGLE_CLIENT_ID: CLIENT, GOOGLE_CLIENT_SECRET: "G-SECRET", PUBLIC_API_URL: "http://api.test", MAILER: "console", ALLOW_TENANT_HEADER: "true", BILLING_EXEMPT: "demo", DEFAULT_TENANT: "demo" },
  db, kv: new MemoryKv(), waitUntil: () => {},
};
const realLog = console.log; console.log = () => {}; console.error = () => {};
const ORIGIN = "https://admin.test";
let ipN = 0;
async function call(method, path, { body, headers = {}, jar, ip, origin } = {}) {
  const h = { "x-forwarded-for": ip ?? `10.9.${Math.floor(ipN / 250)}.${ipN++ % 250}`, ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  if (jar && Object.keys(jar).length) h.cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  if (origin) h.origin = origin;
  const res = await handle(new Request(`${ORIGIN}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" }), svc);
  const text = await res.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch { /* not json */ }
  const setCookies = res.headers.getSetCookie?.() ?? [];
  if (jar) for (const sc of setCookies) { const [kv] = sc.split(";"); const i = kv.indexOf("="); const k = kv.slice(0, i), v = decodeURIComponent(kv.slice(i + 1)); if (/Max-Age=0/i.test(sc)) delete jar[k]; else jar[k] = v; }
  return { status: res.status, json: j, text, headers: res.headers, setCookies };
}
const KEY = { "x-admin-key": svc.env.ADMIN_KEY };
const OWNER_PW = "an-owner-passphrase-123";
let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; realLog(`  ok  ${name}`); }
  catch (e) { realLog(`FAIL  ${name}\n${e.stack}`); process.exitCode = 1; throw e; }
}

await t("migration creates platform_owners and seeds nothing", async () => {
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM platform_owners")).n, 0);
});

await t("creating an owner needs the setup key; password rules apply", async () => {
  assert.equal((await call("POST", "/api/system/owners", { body: { email: "me@example.com", password: OWNER_PW } })).status, 403);
  assert.equal((await call("POST", "/api/system/owners", { headers: { "x-admin-key": "wrong-key-wrong-key" }, body: { email: "me@example.com", password: OWNER_PW } })).status, 403);
  assert.equal((await call("POST", "/api/system/owners", { headers: KEY, body: { email: "me@example.com", password: "short" } })).status, 422);
  const r = await call("POST", "/api/system/owners", { headers: KEY, body: { email: "Me@Example.com", password: OWNER_PW } });
  assert.equal(r.status, 201); assert.equal(r.json.created, true);
  assert.doesNotMatch(r.text, /pbkdf2/);
  const row = await db.first("SELECT * FROM platform_owners WHERE email = ?", "me@example.com");
  assert.ok(row.password_hash.startsWith("pbkdf2$"));
  // a Google-only owner (no password)
  assert.equal((await call("POST", "/api/system/owners", { headers: KEY, body: { email: "g@example.com" } })).status, 201);
  assert.equal((await db.first("SELECT password_hash FROM platform_owners WHERE email = ?", "g@example.com")).password_hash, null);
  // posting again without a password changes nothing; with one it resets
  const before = row.password_hash;
  assert.equal((await call("POST", "/api/system/owners", { headers: KEY, body: { email: "me@example.com" } })).status, 200);
  assert.equal((await db.first("SELECT password_hash FROM platform_owners WHERE email = ?", "me@example.com")).password_hash, before);
});

await t("email + password sign-in: valid succeeds with a strict, scoped, HttpOnly 8h cookie", async () => {
  const jar = {};
  const r = await call("POST", "/api/system/owner/login", { body: { email: "ME@example.com", password: OWNER_PW }, jar, origin: ORIGIN });
  assert.equal(r.status, 200, r.text);
  const sc = r.setCookies.find((c) => c.startsWith("ls_sys="));
  assert.match(sc, /HttpOnly/i); assert.match(sc, /SameSite=Strict/i); assert.match(sc, /Path=\/api\/system/i); assert.match(sc, /Max-Age=28800/);
  const me = await call("GET", "/api/system/me", { jar });
  assert.equal(me.status, 200); assert.equal(me.json.username, "me@example.com"); assert.equal(me.json.kind, "owner");
  assert.equal((await call("GET", "/api/system/stats", { jar })).status, 200);
  assert.equal((await call("GET", "/api/system/me")).status, 401, "no cookie, no access");
});

await t("unknown email, wrong password, Google-only owner and cross-origin all fail", async () => {
  const bad = async (body, origin = ORIGIN) => call("POST", "/api/system/owner/login", { body, origin });
  assert.equal((await bad({ email: "nobody@example.com", password: OWNER_PW })).status, 401);
  assert.equal((await bad({ email: "me@example.com", password: "not-the-password" })).status, 401);
  assert.equal((await bad({ email: "g@example.com", password: OWNER_PW })).status, 401);
  assert.equal((await bad({ email: "me@example.com", password: OWNER_PW }, "https://evil.test")).status, 403);
  assert.equal((await bad({ email: "not-an-email", password: "x" })).status, 422);
});

await t("legacy username + password sign-in still works", async () => {
  const jar = {};
  assert.equal((await call("POST", "/api/system/login", { body: { username: "system_admin", password: "nope" }, origin: ORIGIN })).status, 401);
  const r = await call("POST", "/api/system/login", { body: { username: "system_admin", password: LEGACY_PW }, jar, origin: ORIGIN });
  assert.equal(r.status, 200, r.text);
  const me = await call("GET", "/api/system/me", { jar });
  assert.equal(me.json.username, "system_admin"); assert.equal(me.json.kind, "legacy");
});

await t("email sign-in is rate limited per address (5 tries / 15 min)", async () => {
  const ip = "203.0.113.50";
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await call("POST", "/api/system/owner/login", { ip, body: { email: "me@example.com", password: `wrong-password-${i}` }, origin: ORIGIN })).status);
  assert.deepEqual(codes, [401, 401, 401, 401, 401, 429, 429]);
});

await t("deleting an owner row signs that owner out", async () => {
  await call("POST", "/api/system/owners", { headers: KEY, body: { email: "temp@example.com", password: OWNER_PW } });
  const jar = {};
  assert.equal((await call("POST", "/api/system/owner/login", { body: { email: "temp@example.com", password: OWNER_PW }, jar, origin: ORIGIN })).status, 200);
  assert.equal((await call("GET", "/api/system/me", { jar })).status, 200);
  await db.run("DELETE FROM platform_owners WHERE email = ?", "temp@example.com");
  assert.equal((await call("GET", "/api/system/me", { jar })).status, 401);
});

await t("Google sign-in: only a verified e-mail that is a platform owner gets in", async () => {
  const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "test-kid", alg: "RS256", use: "sig" };
  const b64u = (b) => Buffer.from(b).toString("base64url");
  let nextClaims = null; const tokenCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("https://www.googleapis.com/oauth2/v3/certs")) return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } });
    if (u.startsWith("https://oauth2.googleapis.com/token")) {
      tokenCalls.push(Object.fromEntries(new URLSearchParams(init.body)));
      const head = b64u(JSON.stringify({ alg: "RS256", kid: "test-kid", typ: "JWT" }));
      const pay = b64u(JSON.stringify(nextClaims));
      const sig = b64u(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(`${head}.${pay}`)));
      return new Response(JSON.stringify({ id_token: `${head}.${pay}.${sig}` }), { headers: { "content-type": "application/json" } });
    }
    return realFetch(url, init);
  };
  try {
    const claims = (nonce, extra = {}) => ({ iss: "https://accounts.google.com", aud: CLIENT, exp: Math.floor(Date.now() / 1000) + 600, nonce, sub: "g-1", email: "G@Example.com", email_verified: true, ...extra });
    const start = async () => {
      const jar = {};
      const r = await call("GET", "/api/system/google/start", { jar });
      assert.equal(r.status, 302);
      const loc = new URL(r.headers.get("location"));
      assert.equal(loc.origin + loc.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
      assert.equal(loc.searchParams.get("client_id"), CLIENT);
      assert.equal(loc.searchParams.get("redirect_uri"), `${ORIGIN}/api/system/google/callback`);
      assert.equal(loc.searchParams.get("code_challenge_method"), "S256");
      assert.ok(jar.ls_sys_oauth);
      return { jar, state: loc.searchParams.get("state"), nonce: loc.searchParams.get("nonce") };
    };
    // owner e-mail → session
    let s = await start(); nextClaims = claims(s.nonce);
    let cb = await call("GET", `/api/system/google/callback?code=abc&state=${s.state}`, { jar: s.jar });
    assert.equal(cb.status, 302); assert.equal(cb.headers.get("location"), `${ORIGIN}/`);
    assert.ok(s.jar.ls_sys, "session cookie set");
    assert.equal(tokenCalls.at(-1).client_secret, "G-SECRET");
    assert.equal((await call("GET", "/api/system/me", { jar: { ls_sys: s.jar.ls_sys } })).json.username, "g@example.com");
    // verified e-mail that is NOT an owner → refused, no session
    s = await start(); nextClaims = claims(s.nonce, { email: "stranger@example.com" });
    cb = await call("GET", `/api/system/google/callback?code=abc&state=${s.state}`, { jar: s.jar });
    assert.match(cb.headers.get("location"), /owner_error=not_allowed/); assert.equal(s.jar.ls_sys, undefined);
    // an owner e-mail Google has NOT verified → refused
    s = await start(); nextClaims = claims(s.nonce, { email_verified: false });
    cb = await call("GET", `/api/system/google/callback?code=abc&state=${s.state}`, { jar: s.jar });
    assert.match(cb.headers.get("location"), /owner_error=google_failed/); assert.equal(s.jar.ls_sys, undefined);
    // wrong browser (no binding cookie) / wrong nonce / forged state → refused
    s = await start(); nextClaims = claims(s.nonce);
    cb = await call("GET", `/api/system/google/callback?code=abc&state=${s.state}`, { jar: {} });
    assert.match(cb.headers.get("location"), /owner_error=google_failed/);
    s = await start(); nextClaims = claims("wrong-nonce");
    cb = await call("GET", `/api/system/google/callback?code=abc&state=${s.state}`, { jar: s.jar });
    assert.match(cb.headers.get("location"), /owner_error=google_failed/); assert.equal(s.jar.ls_sys, undefined);
    cb = await call("GET", "/api/system/google/callback?code=abc&state=forged", { jar: s.jar });
    assert.match(cb.headers.get("location"), /owner_error=google_failed/);
  } finally { globalThis.fetch = realFetch; }
});

await t("stats: the new dimensions are present, and a real shop shows up", async () => {
  const shop = await createTenant(svc, "acme", "Acme Shop", { source: { kind: "demo" } });
  const iso = new Date().toISOString();
  await db.run("INSERT INTO users (id, tenant_id, email, name, role, email_verified, created_at) VALUES (?,?,?,?,?,1,?)", "u1", shop.id, "boss@acme.test", "Boss", "admin", iso);
  await db.run("INSERT INTO users (id, tenant_id, email, name, role, email_verified, created_at) VALUES (?,?,?,?,?,1,?)", "u2", shop.id, "cust@acme.test", "Cust", "customer", iso);
  await db.run("INSERT INTO orders (id, tenant_id, number, status, payment_status, data_json, created_at, updated_at) VALUES (?,?,?,?,?,'{}',?,?)", "o1", shop.id, "1001", "pending", "unpaid", iso, iso);
  await db.run("INSERT INTO login_events (tenant_id, user_id, at) VALUES (?,?,?)", shop.id, "u1", Math.floor(Date.now() / 1000));
  await db.run("INSERT INTO platform_signups (token_hash, slug, store_name, name, email, password_hash, created_at, expires_at, verified) VALUES ('h1','late','Late','L','late@x.test','',?,?,1)", iso, Math.floor(Date.now() / 1000) + 3600);
  await db.run("INSERT INTO platform_signups (token_hash, slug, store_name, name, email, password_hash, created_at, expires_at, verified) VALUES ('h2','gone','Gone','G','gone@x.test','',?,?,1)", iso, Math.floor(Date.now() / 1000) - 60);
  clearStatsCache();
  const jar = {};
  await call("POST", "/api/system/owner/login", { body: { email: "me@example.com", password: OWNER_PW }, jar, origin: ORIGIN });
  const r = await call("GET", "/api/system/stats?fresh=1", { jar });
  assert.equal(r.status, 200, r.text);
  const s = r.json;
  assert.equal(s.daily.length, 30);
  assert.equal(s.daily.at(-1).orders, 1); assert.equal(s.daily.at(-1).customers, 1); assert.equal(s.daily.at(-1).ownerLogins, 1);
  assert.equal(s.funnel.waitingForPayment, 1); assert.equal(s.funnel.abandoned, 1);
  assert.equal(s.funnel.started30, 3); assert.equal(s.funnel.conversionPct, 0);
  assert.equal(s.revenue.avgPerPaidShopMinor, null); assert.equal(s.churn.ratePct, null);
  assert.equal(s.totals.orders, 1);
  const row = s.shopList.find((x) => x.slug === "acme");
  assert.equal(row.owner, "boss@acme.test"); assert.equal(row.orders, 1); assert.equal(row.customers, 1);
  assert.ok(s.activity.length >= 3 && s.activity.every((a) => a.at > 0 && a.text));
  assert.ok(s.activity.some((a) => a.kind === "order") && s.activity.some((a) => a.kind === "shop"));
});

realLog(`${passed} owner tests passed`);
