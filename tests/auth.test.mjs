// Dependency-free auth tests. Run: npx tsc -p tsconfig.json && node tests/auth.test.mjs
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { handle } = await import(new URL("../dist/app.js", import.meta.url));
const { NodeSqlite } = await import(new URL("../dist/storage/sqlite.js", import.meta.url));
const { MemoryKv } = await import(new URL("../dist/storage/kv.js", import.meta.url));

const db = new NodeSqlite(":memory:");
db.migrate(resolve(root, "migrations"));
const pending = [];
const svc = {
  env: { NODE_ENV: "development", TRUST_PROXY: "true", ADMIN_KEY: "test-admin-key-123", SESSION_SECRET: "s".repeat(48), STOREFRONT_URL: "http://{slug}.shop.test", ADMIN_URL: "http://{slug}.admin.test", PUBLIC_API_URL: "http://api.test", MAILER: "console", ALLOW_TENANT_HEADER: "true" },
  db, kv: new MemoryKv(), waitUntil: (p) => { pending.push(p); },
};
const flush = () => Promise.all(pending.splice(0));
const realLog = console.log; console.log = () => {};   // mute the console mailer
const realErr = console.error; console.error = () => {};

let ipN = 0;
async function call(method, path, { body, headers = {}, jar, ip, tenant, origin = "http://localhost" } = {}) {
  const h = { "x-forwarded-for": ip ?? `10.1.${Math.floor(ipN / 250)}.${ipN++ % 250}`, ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  if (jar && Object.keys(jar).length) h.cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  if (tenant) h["x-tenant"] = tenant;
  const res = await handle(new Request(`${origin}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" }), svc);
  await flush();
  const text = await res.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch { /* not json */ }
  const setCookies = res.headers.getSetCookie?.() ?? [];
  if (jar) for (const sc of setCookies) { const [kv] = sc.split(";"); const i = kv.indexOf("="); const k = kv.slice(0, i), v = decodeURIComponent(kv.slice(i + 1)); if (/Max-Age=0/i.test(sc)) delete jar[k]; else jar[k] = v; }
  return { status: res.status, json: j, text, headers: res.headers, setCookies };
}
/** Google returns to the API host; the server hands the callback to the shop's own host, where it finishes. */
async function gcall(path, opts = {}) {
  const first = await call("GET", path, opts);
  const loc = first.status === 302 ? first.headers.get("location") ?? "" : "";
  if (!/\/api\/auth\/google\/callback\?/.test(loc)) return first;
  const u = new URL(loc);
  assert.ok(u.host.endsWith(".shop.test") || u.host.endsWith(".admin.test"), `hand-over goes to the shop host, got ${u.host}`);
  return call("GET", u.pathname + u.search, { ...opts, origin: u.origin });
}
const outbox = async (to) => (await call("GET", `/api/dev/outbox${to ? `?to=${encodeURIComponent(to)}` : ""}`, { headers: { "x-admin-key": svc.env.ADMIN_KEY } })).json.items;
const tokenFrom = (m) => decodeURIComponent(m.text.match(/token=([^\s&]+)/)[1]);
const PW = "correct-horse-battery";
let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; realLog(`  ok  ${name}`); }
  catch (e) { realLog(`FAIL  ${name}\n${e.stack}`); process.exitCode = 1; throw e; }
}
async function makeUser(email, name = "Test User") {
  assert.equal((await call("POST", "/api/auth/register", { body: { name, email, password: PW } })).status, 201);
  const m = (await outbox(email))[0];
  assert.equal((await call("POST", "/api/auth/verify", { body: { token: tokenFrom(m) } })).status, 200);
}
async function loginCookie(email, password = PW) {
  const jar = {};
  const r = await call("POST", "/api/auth/login", { body: { email, password }, jar });
  assert.equal(r.status, 200, r.text);
  return { jar, r };
}

try {
  await t("providers + tenant/public shapes", async () => {
    const p = await call("GET", "/api/auth/providers");
    assert.equal(p.status, 200);
    assert.deepEqual(p.json, { emailPassword: true, google: { enabled: false }, allowSignups: true, requireEmailVerification: true, passwordRules: { minLength: 10 }, backend: "looq" });
    const tp = await call("GET", "/api/tenant/public");
    assert.equal(tp.status, 200);
    assert.equal(tp.json.slug, "demo");
    assert.equal(tp.json.backend, "looq");
    assert.equal(tp.json.medusa, undefined);
    assert.deepEqual(tp.json.features, { ai: true, google: false, mcp: false });
    assert.equal(tp.json.aiCanCompletePayment, false);
  });

  await t("register is generic, validated, and mails a verification link", async () => {
    assert.equal((await call("POST", "/api/auth/register", { body: { name: "A", email: "alice@example.com", password: "short" } })).status, 422);
    assert.equal((await call("POST", "/api/auth/register", { body: { name: "A", email: "alice@example.com", password: "password123" } })).status, 422); // deny-list
    assert.equal((await call("POST", "/api/auth/register", { body: { name: "A", email: "not-an-email", password: PW } })).status, 422);
    const r1 = await call("POST", "/api/auth/register", { body: { name: "Alice\u0000 A", email: "Alice@Example.com", password: PW } });
    assert.equal(r1.status, 201);
    assert.deepEqual(r1.json, { ok: true, verificationRequired: true });
    const r2 = await call("POST", "/api/auth/register", { body: { name: "Alice", email: "alice@example.com", password: PW } });
    assert.equal(r2.status, 201);
    assert.deepEqual(r2.json, r1.json); // no enumeration
    const mails = await outbox("alice@example.com");
    assert.ok(mails.length >= 1);
    assert.match(mails[0].text, /http:\/\/demo\.shop\.test\/verify\?token=/);
    const row = await db.first("SELECT name, email, email_verified FROM users WHERE email = ?", "alice@example.com");
    assert.equal(row.name, "Alice A"); assert.equal(row.email_verified, 0);
  });

  await t("login: unverified blocked only after correct password; wrong password generic", async () => {
    assert.equal((await call("POST", "/api/auth/login", { body: { email: "alice@example.com", password: "nope-nope-nope" } })).json.error.code, "invalid_credentials");
    assert.equal((await call("POST", "/api/auth/login", { body: { email: "ghost@example.com", password: PW } })).json.error.code, "invalid_credentials");
    const r = await call("POST", "/api/auth/login", { body: { email: "alice@example.com", password: PW } });
    assert.equal(r.status, 403); assert.equal(r.json.error.code, "email_not_verified");
  });

  await t("verify is single-use", async () => {
    const m = (await outbox("alice@example.com"))[0];
    const tok = tokenFrom(m);
    assert.equal((await call("POST", "/api/auth/verify", { body: { token: "x".repeat(30) } })).status, 400);
    assert.equal((await call("POST", "/api/auth/verify", { body: { token: tok } })).status, 200);
    assert.equal((await call("POST", "/api/auth/verify", { body: { token: tok } })).json.error.code, "invalid_token");
    const stored = await db.first("SELECT id_hash FROM one_time_tokens WHERE kind = 'verify' LIMIT 1");
    assert.notEqual(stored.id_hash, tok); // only the hash is stored
  });

  let alice;
  await t("login sets cookies + csrf; me; no password hash leaks", async () => {
    alice = await loginCookie("alice@example.com");
    const { r, jar } = alice;
    assert.equal(r.json.user.email, "alice@example.com");
    assert.ok(r.json.csrfToken); assert.equal(r.json.accessToken, undefined);
    assert.equal(jar.ls_csrf, r.json.csrfToken);
    const sess = r.setCookies.find((c) => c.startsWith("ls_session="));
    assert.match(sess, /HttpOnly/i); assert.match(sess, /SameSite=Lax/i); assert.match(sess, /Max-Age=1209600/);
    assert.doesNotMatch(r.setCookies.find((c) => c.startsWith("ls_csrf=")), /HttpOnly/i);
    assert.doesNotMatch(r.text, /password_hash|passwordHash|pbkdf2/i);
    const me = await call("GET", "/api/auth/me", { jar });
    assert.equal(me.json.user.email, "alice@example.com"); assert.equal(me.json.csrfToken, r.json.csrfToken);
    const anon = await call("GET", "/api/auth/me");
    assert.equal(anon.status, 200); assert.deepEqual(anon.json, { user: null, csrfToken: "" });
  });

  await t("CSRF: cookie PATCH without header rejected, with header ok", async () => {
    const { jar, r } = alice;
    const bad = await call("PATCH", "/api/auth/me", { jar, body: { name: "Hacked" } });
    assert.equal(bad.status, 403); assert.equal(bad.json.error.code, "csrf_failed");
    const good = await call("PATCH", "/api/auth/me", { jar, body: { name: "Alice Cooper", phone: "+91 98765 43210" }, headers: { "x-csrf-token": r.json.csrfToken } });
    assert.equal(good.status, 200); assert.equal(good.json.user.name, "Alice Cooper"); assert.equal(good.json.user.phone, "+91 98765 43210");
  });

  await t("role guards: no session 401, customer 403", async () => {
    assert.equal((await call("GET", "/api/admin/users")).status, 401);
    assert.equal((await call("GET", "/api/admin/users", { jar: alice.jar })).status, 403);
    assert.equal((await call("PUT", "/api/admin/auth", { jar: alice.jar, body: {}, headers: { "x-csrf-token": alice.r.json.csrfToken } })).status, 403);
    assert.equal((await call("PATCH", "/api/auth/me", { body: { name: "x" } })).status, 401);
  });

  await t("change-password revokes other sessions, keeps current; old password stops working", async () => {
    const other = await loginCookie("alice@example.com");
    assert.equal((await call("GET", "/api/auth/me", { jar: other.jar })).json.user.email, "alice@example.com");
    const csrf = { "x-csrf-token": alice.r.json.csrfToken };
    assert.equal((await call("POST", "/api/auth/change-password", { jar: alice.jar, headers: csrf, body: { currentPassword: "wrong-wrong-wrong", newPassword: "brand-new-password-1" } })).json.error.code, "wrong_password");
    assert.equal((await call("POST", "/api/auth/change-password", { jar: alice.jar, headers: csrf, body: { currentPassword: PW, newPassword: "brand-new-password-1" } })).status, 200);
    assert.equal((await call("GET", "/api/auth/me", { jar: alice.jar })).json.user.email, "alice@example.com");
    assert.equal((await call("GET", "/api/auth/me", { jar: other.jar })).json.user, null);
    assert.equal((await call("POST", "/api/auth/login", { body: { email: "alice@example.com", password: PW } })).status, 401);
  });

  await t("logout clears the session", async () => {
    const { jar, r } = alice;
    const out = await call("POST", "/api/auth/logout", { jar: { ...jar }, headers: { "x-csrf-token": r.json.csrfToken } });
    assert.equal(out.status, 200);
    assert.ok(out.setCookies.some((c) => /^ls_session=;/.test(c) && /Max-Age=0/.test(c)));
    assert.equal((await call("GET", "/api/auth/me", { jar })).json.user, null);
  });

  await t("forgot (always 202) → reset (single-use, weak pw rejected) → login with new password", async () => {
    const a = await call("POST", "/api/auth/forgot", { body: { email: "alice@example.com" } });
    const b = await call("POST", "/api/auth/forgot", { body: { email: "nobody@example.com" } });
    assert.equal(a.status, 202); assert.equal(b.status, 202); assert.deepEqual(a.json, b.json);
    assert.equal((await outbox("nobody@example.com")).length, 0);
    const m = (await outbox("alice@example.com"))[0];
    assert.match(m.subject, /Reset/i);
    assert.match(m.text, /http:\/\/demo\.shop\.test\/reset\?token=/);
    const tok = tokenFrom(m);
    assert.equal((await call("POST", "/api/auth/reset", { body: { token: tok, password: "short" } })).status, 422);
    const live = await loginCookie("alice@example.com", "brand-new-password-1");
    assert.equal((await call("POST", "/api/auth/reset", { body: { token: tok, password: "reset-password-2026" } })).status, 200);
    assert.equal((await call("POST", "/api/auth/reset", { body: { token: tok, password: "reset-password-3000" } })).json.error.code, "invalid_token");
    assert.equal((await call("GET", "/api/auth/me", { jar: live.jar })).json.user, null); // all sessions revoked
    assert.equal((await call("POST", "/api/auth/login", { body: { email: "alice@example.com", password: "brand-new-password-1" } })).status, 401);
    assert.equal((await loginCookie("alice@example.com", "reset-password-2026")).r.status, 200);
  });

  await t("register for an existing verified email sends an 'already registered' mail, same response", async () => {
    const before = (await outbox("alice@example.com")).length;
    const r = await call("POST", "/api/auth/register", { body: { name: "Alice", email: "alice@example.com", password: PW } });
    assert.equal(r.status, 201);
    const mails = await outbox("alice@example.com");
    assert.equal(mails.length, before + 1);
    assert.match(mails[0].subject, /already have an account/i);
  });

  await t("lockout: 5 wrong passwords → 429 locked (also for the right one from the guessing address, not from a clean one); unknown email mimics it", async () => {
    await makeUser("bob@example.com", "Bob");
    const ip = "203.0.113.7";
    for (let i = 0; i < 4; i++) assert.equal((await call("POST", "/api/auth/login", { ip, body: { email: "bob@example.com", password: `wrong-password-${i}` } })).status, 401);
    const fifth = await call("POST", "/api/auth/login", { ip, body: { email: "bob@example.com", password: "wrong-password-x" } });
    assert.equal(fifth.status, 429); assert.equal(fifth.json.error.code, "locked");
    assert.ok(fifth.json.error.details.retryAfterSeconds > 800);
    assert.ok(Number(fifth.headers.get("retry-after")) > 800);
    // the guessing address stays locked out even with the right password...
    const fromAttacker = await call("POST", "/api/auth/login", { ip, body: { email: "bob@example.com", password: PW } });
    assert.equal(fromAttacker.status, 429); assert.equal(fromAttacker.json.error.code, "locked");
    // ...but the real owner on a clean address still gets in (a stranger can't lock them out)
    const withRight = await call("POST", "/api/auth/login", { ip: "203.0.113.8", body: { email: "bob@example.com", password: PW } });
    assert.equal(withRight.status, 200);
    let last;
    for (let i = 0; i < 5; i++) last = await call("POST", "/api/auth/login", { ip: "203.0.113.9", body: { email: "nobody-here@example.com", password: "whatever-whatever" } });
    assert.equal(last.status, 429); assert.equal(last.json.error.code, "locked");
  });

  await t("per-IP+email rate limit kicks in", async () => {
    await makeUser("rate@example.com");
    let hit;
    for (let i = 0; i < 12; i++) { hit = await call("POST", "/api/auth/login", { ip: "198.51.100.1", body: { email: "rate@example.com", password: PW } }); if (hit.status === 429) break; }
    assert.equal(hit.status, 429);
    assert.equal(hit.json.error.code, "rate_limited");
  });

  await t("bearer mode: token returned, no cookies, no CSRF needed, logout revokes", async () => {
    await makeUser("carl@example.com");
    const r = await call("POST", "/api/auth/login", { body: { email: "carl@example.com", password: PW }, headers: { "x-auth-mode": "bearer" } });
    assert.equal(r.status, 200); assert.ok(r.json.accessToken); assert.equal(r.setCookies.length, 0);
    const auth = { authorization: `Bearer ${r.json.accessToken}` };
    assert.equal((await call("GET", "/api/auth/me", { headers: auth })).json.user.email, "carl@example.com");
    assert.equal((await call("PATCH", "/api/auth/me", { headers: auth, body: { name: "Carl B" } })).status, 200);
    assert.equal((await call("POST", "/api/auth/logout", { headers: auth })).status, 200);
    assert.equal((await call("GET", "/api/auth/me", { headers: auth })).json.user, null);
  });

  let admin;
  await t("bootstrap-admin needs the key; admin can manage users", async () => {
    const body = { name: "Root", email: "root@example.com", password: "root-password-9876" };
    assert.equal((await call("POST", "/api/admin/bootstrap-admin", { body })).status, 401);
    assert.equal((await call("POST", "/api/admin/bootstrap-admin", { body, headers: { "x-admin-key": "wrong" } })).status, 401);
    const ok = await call("POST", "/api/admin/bootstrap-admin", { body, headers: { "x-admin-key": svc.env.ADMIN_KEY } });
    assert.equal(ok.status, 201); assert.equal(ok.json.user.role, "admin"); assert.equal(ok.json.user.emailVerified, true);
    assert.equal((await call("POST", "/api/admin/bootstrap-admin", { body, headers: { "x-admin-key": svc.env.ADMIN_KEY } })).status, 409);
    admin = await loginCookie("root@example.com", "root-password-9876");
    const csrf = { "x-csrf-token": admin.r.json.csrfToken };
    // an admin SESSION alone is not enough for bootstrap
    assert.equal((await call("POST", "/api/admin/bootstrap-admin", { jar: admin.jar, headers: csrf, body: { ...body, email: "second@example.com" } })).status, 403);

    const users = await call("GET", "/api/admin/users", { jar: admin.jar });
    assert.equal(users.status, 200);
    assert.ok(users.json.items.length >= 5);
    assert.doesNotMatch(users.text, /password_hash|passwordHash|pbkdf2/i);
    const rootRow = users.json.items.find((u) => u.email === "root@example.com");
    // last admin cannot demote / disable themselves
    const demote = await call("PATCH", `/api/admin/users/${rootRow.id}`, { jar: admin.jar, headers: csrf, body: { role: "customer" } });
    assert.equal(demote.status, 409); assert.equal(demote.json.error.code, "last_admin");
    assert.equal((await call("PATCH", `/api/admin/users/${rootRow.id}`, { jar: admin.jar, headers: csrf, body: { disabled: true } })).status, 409);
    // create staff, then disable → their sessions die
    const mk = await call("POST", "/api/admin/users", { jar: admin.jar, headers: csrf, body: { name: "Sam Staff", email: "sam@example.com", password: "staff-password-42", role: "staff" } });
    assert.equal(mk.status, 201); assert.equal(mk.json.user.role, "staff");
    const sam = await loginCookie("sam@example.com", "staff-password-42");
    assert.equal((await call("GET", "/api/admin/tenant", { jar: sam.jar })).status, 200); // staff can read
    assert.equal((await call("GET", "/api/admin/users", { jar: sam.jar })).status, 403);  // but not manage users
    const dis = await call("PATCH", `/api/admin/users/${mk.json.user.id}`, { jar: admin.jar, headers: csrf, body: { disabled: true } });
    assert.equal(dis.status, 200); assert.equal(dis.json.user.disabled, true);
    assert.equal((await call("GET", "/api/auth/me", { jar: sam.jar })).json.user, null);
    assert.equal((await call("POST", "/api/auth/login", { body: { email: "sam@example.com", password: "staff-password-42" } })).json.error.code, "account_disabled");
    // a second admin makes demoting the first possible
    const second = await call("POST", "/api/admin/users", { jar: admin.jar, headers: csrf, body: { name: "Two", email: "two@example.com", password: "two-password-4242", role: "admin" } });
    assert.equal(second.status, 201);
    assert.equal((await call("PATCH", `/api/admin/users/${rootRow.id}`, { jar: admin.jar, headers: csrf, body: { role: "staff" } })).status, 200);
    admin = await loginCookie("two@example.com", "two-password-4242");
  });

  await t("admin tenant + auth settings (google secret is write-only)", async () => {
    const jar = admin.jar, csrf = { "x-csrf-token": admin.r.json.csrfToken };
    const tn = await call("GET", "/api/admin/tenant", { jar });
    assert.deepEqual(tn.json, { name: "Looq Demo Store", aiEnabled: true, aiCanCompletePayment: false, mcpEnabled: false, backend: "looq" });
    const put = await call("PUT", "/api/admin/tenant", { jar, headers: csrf, body: { name: "Demo Shop", aiEnabled: false, mcpEnabled: true, aiCanCompletePayment: true } });
    assert.equal(put.status, 200); assert.equal(put.json.name, "Demo Shop"); assert.equal(put.json.aiEnabled, false); assert.equal(put.json.mcpEnabled, false); assert.equal(put.json.aiCanCompletePayment, false);
    assert.equal((await call("GET", "/api/tenant/public")).json.name, "Demo Shop");
    // google half-configured is refused and left disabled
    const bad = await call("PUT", "/api/admin/auth", { jar, headers: csrf, body: { google: { enabled: true, clientId: "abc" } } });
    assert.equal(bad.status, 422); assert.equal(bad.json.error.code, "google_incomplete");
    const okc = await call("PUT", "/api/admin/auth", { jar, headers: csrf, body: { google: { enabled: true, clientId: "client-123.apps.googleusercontent.com", clientSecret: "TOP-SECRET-VALUE" } } });
    assert.equal(okc.status, 200); assert.equal(okc.json.google.hasSecret, true); assert.equal(okc.json.google.clientSecret, undefined);
    assert.doesNotMatch(okc.text, /TOP-SECRET-VALUE/);
    const got = await call("GET", "/api/admin/auth", { jar });
    assert.doesNotMatch(got.text, /TOP-SECRET-VALUE/); assert.equal(got.json.google.enabled, true);
    const stored = await db.first("SELECT value_json FROM docs WHERE key = 'auth:config'");
    assert.doesNotMatch(stored.value_json, /TOP-SECRET-VALUE/); // encrypted at rest
    // secret is kept when omitted
    const keep = await call("PUT", "/api/admin/auth", { jar, headers: csrf, body: { allowSignups: true, google: { clientId: "client-123.apps.googleusercontent.com" } } });
    assert.equal(keep.json.google.hasSecret, true);
    const prov = await call("GET", "/api/auth/providers");
    assert.deepEqual(prov.json.google, { enabled: true, clientId: "client-123.apps.googleusercontent.com" });
    assert.equal((await call("GET", "/api/tenant/public")).json.features.google, true);
  });

  await t("google sign-in: PKCE start, verified id_token → account + session; tampering rejected", async () => {
    const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
    const jwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "test-kid", alg: "RS256", use: "sig" };
    const b64u = (b) => Buffer.from(b).toString("base64url");
    const CLIENT = "client-123.apps.googleusercontent.com";
    let nextClaims = null; const tokenCalls = [];
    let tamper = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith("https://www.googleapis.com/oauth2/v3/certs")) return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } });
      if (u.startsWith("https://oauth2.googleapis.com/token")) {
        tokenCalls.push(Object.fromEntries(new URLSearchParams(init.body)));
        const head = b64u(JSON.stringify({ alg: "RS256", kid: "test-kid", typ: "JWT" }));
        const pay = b64u(JSON.stringify(nextClaims));
        const sig = b64u(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(`${head}.${pay}`)));
        const forged = b64u(JSON.stringify({ ...nextClaims, email: "root@example.com" }));
        return new Response(JSON.stringify({ id_token: `${head}.${tamper ? forged : pay}.${sig}` }), { headers: { "content-type": "application/json" } });
      }
      return realFetch(url, init);
    };
    try {
      const start = async (qs = "redirect=/account/orders") => {
        const jar = {};
        const r = await call("GET", `/api/auth/google/start?${qs}`, { jar });
        assert.equal(r.status, 302);
        const loc = new URL(r.headers.get("location"));
        assert.equal(loc.origin + loc.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
        assert.equal(loc.searchParams.get("client_id"), CLIENT);
        assert.equal(loc.searchParams.get("redirect_uri"), "http://api.test/api/auth/google/callback");
        assert.equal(loc.searchParams.get("code_challenge_method"), "S256");
        assert.ok(jar.ls_oauth);
        return { jar, state: loc.searchParams.get("state"), nonce: loc.searchParams.get("nonce"), challenge: loc.searchParams.get("code_challenge") };
      };
      const claims = (nonce, extra = {}) => ({ iss: "https://accounts.google.com", aud: CLIENT, exp: Math.floor(Date.now() / 1000) + 600, nonce, sub: "g-sub-1", email: "Gina@Example.com", email_verified: true, name: "Gina G", ...extra });

      // happy path (new account)
      let s = await start();
      nextClaims = claims(s.nonce);
      let cb = await gcall(`/api/auth/google/callback?code=abc&state=${s.state}`, { jar: s.jar });
      assert.equal(cb.status, 302, cb.text);
      assert.equal(cb.headers.get("location"), "http://demo.shop.test/account/orders");
      assert.ok(s.jar.ls_session);
      assert.equal(tokenCalls.at(-1).grant_type, "authorization_code");
      assert.equal(tokenCalls.at(-1).client_secret, "TOP-SECRET-VALUE");
      assert.equal(b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tokenCalls.at(-1).code_verifier))), s.challenge);
      const me = await call("GET", "/api/auth/me", { jar: s.jar });
      assert.equal(me.json.user.email, "gina@example.com"); assert.equal(me.json.user.provider, "google"); assert.equal(me.json.user.emailVerified, true);
      // state is single-use
      assert.equal((await gcall(`/api/auth/google/callback?code=abc&state=${s.state}`, { jar: s.jar })).status, 400);

      // admin app redirect gets ?signin=google; open redirects are neutralised
      s = await start("redirect=//evil.example&app=admin");
      nextClaims = claims(s.nonce);
      cb = await gcall(`/api/auth/google/callback?code=abc&state=${s.state}`, { jar: s.jar });
      assert.equal(cb.headers.get("location"), "http://demo.admin.test/?signin=google");

      // links to an existing VERIFIED password account by email
      s = await start("");
      nextClaims = claims(s.nonce, { sub: "g-sub-2", email: "carl@example.com", name: "Carl" });
      cb = await gcall(`/api/auth/google/callback?code=abc&state=${s.state}`, { jar: s.jar });
      assert.equal(cb.status, 302); assert.ok(s.jar.ls_session);
      assert.equal((await call("GET", "/api/auth/me", { jar: s.jar })).json.user.name, "Carl B");
      assert.equal((await db.first("SELECT google_sub FROM users WHERE email = 'carl@example.com'")).google_sub, "g-sub-2");

      // pre-registered UNVERIFIED account: its password is dropped when taken over via Google
      await call("POST", "/api/auth/register", { body: { name: "Dan", email: "dan@example.com", password: PW } });
      s = await start("");
      nextClaims = claims(s.nonce, { sub: "g-sub-3", email: "dan@example.com" });
      await gcall(`/api/auth/google/callback?code=abc&state=${s.state}`, { jar: s.jar });
      assert.ok(s.jar.ls_session);
      assert.equal((await db.first("SELECT password_hash FROM users WHERE email = 'dan@example.com'")).password_hash, null);

      // rejections (all redirect to /login?error=…, never a session)
      const rejects = async (mut, label, jarMut) => {
        const q = await start("");
        nextClaims = claims(q.nonce, mut());
        if (jarMut) jarMut(q.jar);
        const r = await gcall(`/api/auth/google/callback?code=abc&state=${q.state}`, { jar: q.jar });
        assert.equal(r.status, 302, label);
        assert.match(r.headers.get("location"), /\/login\?error=google_/, label);
        assert.ok(!q.jar.ls_session, label);
      };
      await rejects(() => ({ nonce: "other" }), "bad nonce");
      await rejects(() => ({ aud: "someone-else" }), "bad aud");
      await rejects(() => ({ iss: "https://evil.example" }), "bad iss");
      await rejects(() => ({ exp: Math.floor(Date.now() / 1000) - 10 }), "expired");
      await rejects(() => ({ email_verified: false, sub: "g-sub-9", email: "x@example.com" }), "unverified email");
      await rejects(() => ({}), "missing browser binding cookie", (jar) => { delete jar.ls_oauth; });
      assert.equal((await call("GET", "/api/auth/google/callback?code=abc&state=bogus-state-bogus-state-bogus")).status, 400);
      // tampered payload (signature no longer matches)
      s = await start("");
      nextClaims = claims(s.nonce, { sub: "g-sub-x" });
      tamper = true;
      cb = await gcall(`/api/auth/google/callback?code=abc&state=${s.state}`, { jar: s.jar });
      tamper = false;
      assert.match(cb.headers.get("location"), /error=google_failed/); assert.ok(!s.jar.ls_session);

      // sign-up with Google on looqstore.com: creates the shop + a verified owner, then hands the sign-in to the shop host
      Object.assign(svc.env, { PLATFORM_SIGNUP: "true", GOOGLE_CLIENT_ID: CLIENT, GOOGLE_CLIENT_SECRET: "PLATFORM-SECRET" });
      try {
        const pj = {};
        const ps = await call("GET", "/api/platform/google/start?store=Gina%20Goods&subdomain=gina-goods", { jar: pj });
        assert.equal(ps.status, 302, ps.text);
        const g = new URL(ps.headers.get("location"));
        assert.equal(g.origin + g.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
        assert.equal(g.searchParams.get("redirect_uri"), "http://api.test/api/auth/google/callback");
        const pstate = g.searchParams.get("state");
        assert.ok(pstate.startsWith("pg~")); assert.ok(pj.ls_oauth);
        assert.ok(!g.toString().includes(pj.ls_oauth.split(".")[1]), "PKCE verifier never travels in a URL");
        nextClaims = claims(g.searchParams.get("nonce"), { sub: "g-sub-owner", email: "owner@gina.test", name: "Gina Owner" });
        const pcb = `/api/auth/google/callback?code=abc&state=${encodeURIComponent(pstate)}`;
        assert.match((await call("GET", pcb)).headers.get("location"), /signup_error=google_failed/, "needs the browser cookie");
        const done = await call("GET", pcb, { jar: pj });
        assert.equal(done.status, 302, done.text);
        const h = new URL(done.headers.get("location"));
        assert.equal(h.origin + h.pathname, "http://gina-goods.admin.test/api/auth/handoff");
        assert.equal(tokenCalls.at(-1).client_secret, "PLATFORM-SECRET");
        const hj = {};
        const ho = await call("GET", h.pathname + h.search, { jar: hj, origin: h.origin, tenant: "gina-goods" });
        assert.equal(ho.headers.get("location"), "http://gina-goods.admin.test/?welcome=1&signin=google");
        assert.ok(hj.ls_session);
        const owner = (await call("GET", "/api/auth/me", { jar: hj, tenant: "gina-goods" })).json.user;
        assert.equal(owner.email, "owner@gina.test"); assert.equal(owner.role, "admin"); assert.equal(owner.emailVerified, true);
        // the hand-over link is single-use and bound to its shop
        assert.match((await call("GET", h.pathname + h.search, { origin: h.origin, tenant: "gina-goods" })).headers.get("location"), /error=link_expired/);
        // the address is now taken
        assert.match((await call("GET", "/api/platform/google/start?store=Gina%20Goods&subdomain=gina-goods")).headers.get("location"), /signup_error=address_taken/);
      } finally { for (const k of ["PLATFORM_SIGNUP", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]) delete svc.env[k]; }
    } finally { globalThis.fetch = realFetch; }
    // turning it off hides it
    assert.equal((await call("GET", "/api/auth/google/start")).status, 302);
    await call("PUT", "/api/admin/auth", { jar: admin.jar, headers: { "x-csrf-token": admin.r.json.csrfToken }, body: { google: { enabled: false } } });
    assert.equal((await call("GET", "/api/auth/google/start")).status, 404);
    assert.equal((await call("GET", "/api/auth/providers")).json.google.enabled, false);
  });

  await t("signups can be disabled / verification can be waived", async () => {
    const jar = admin.jar, csrf = { "x-csrf-token": admin.r.json.csrfToken };
    await call("PUT", "/api/admin/auth", { jar, headers: csrf, body: { allowSignups: false } });
    assert.equal((await call("POST", "/api/auth/register", { body: { name: "Z", email: "z@example.com", password: PW } })).json.error.code, "signups_disabled");
    await call("PUT", "/api/admin/auth", { jar, headers: csrf, body: { allowSignups: true, requireEmailVerification: false } });
    const r = await call("POST", "/api/auth/register", { body: { name: "Zed", email: "zed@example.com", password: PW } });
    assert.deepEqual(r.json, { ok: true, verificationRequired: false });
    assert.equal((await call("POST", "/api/auth/login", { body: { email: "zed@example.com", password: PW } })).status, 200);
    await call("PUT", "/api/admin/auth", { jar, headers: csrf, body: { requireEmailVerification: true } });
  });

  await t("platform contact form: mails the team, stores only a count, honeypot and validation", async () => {
    assert.equal((await call("POST", "/api/platform/contact", { body: { name: "Vi", email: "vi@example.com", message: "Hello there, a question about pricing." } })).status, 503); // no CONTACT_TO
    svc.env.CONTACT_TO = "team1@looq.test, team2@looq.test";
    const okr = await call("POST", "/api/platform/contact", { body: { name: "Vi", email: "vi@example.com", topic: "sales", message: "Hello there, a question about <b>pricing</b>." } });
    assert.equal(okr.status, 200, okr.text);
    const m1 = await outbox("team1@looq.test"), m2 = await outbox("team2@looq.test");
    assert.equal(m1.length, 1); assert.equal(m2.length, 1);
    assert.match(m1[0].text, /vi@example\.com/); assert.ok(!m1[0].text.includes("<b>"));
    assert.equal((await call("POST", "/api/platform/contact", { body: { name: "Bot", email: "b@example.com", message: "spam spam spam spam", website: "x" } })).status, 200);
    assert.equal((await outbox("team1@looq.test")).length, 1); // honeypot: nothing sent
    assert.equal((await call("POST", "/api/platform/contact", { body: { name: "Vi", email: "nope", message: "short" } })).status, 422);
    const row = await svc.db.first("SELECT n FROM platform_stats WHERE metric = 'contact:sales'");
    assert.equal(row.n, 1);
    delete svc.env.CONTACT_TO;
  });

  await t("platform self-serve store creation (only when PLATFORM_SIGNUP)", async () => {
    assert.equal((await call("GET", "/api/platform/subdomain-check?name=acme")).status, 404);
    svc.env.PLATFORM_SIGNUP = "true";
    const chk = await call("GET", "/api/platform/subdomain-check?name=Demo");
    assert.equal(chk.status, 200); assert.equal(chk.json.slug, "demo"); assert.equal(chk.json.available, false); assert.match(chk.json.suggestion, /^demo-\d+$/);
    const free = await call("GET", "/api/platform/subdomain-check?name=Acme%20Store");
    assert.deepEqual(free.json, { slug: "acme-store", available: true, suggestion: "acme-store" });
    const body = { storeName: "Acme Store", email: "owner@acme.test", password: "owner-password-777", name: "Olive Owner" };
    const ip = "192.0.2.50";
    const mk = await call("POST", "/api/platform/tenants", { body, ip });
    assert.equal(mk.status, 201, mk.text);
    assert.equal(mk.json.tenant.slug, "acme-store");
    assert.equal(mk.json.storefrontUrl, "http://acme-store.shop.test"); assert.equal(mk.json.adminUrl, "http://acme-store.admin.test");
    const taken = await call("POST", "/api/platform/tenants", { body: { ...body, subdomain: "acme-store" }, ip });
    assert.equal(taken.status, 409); assert.equal(taken.json.error.code, "subdomain_taken");
    assert.equal(mk.json.verificationRequired, true);
    // nothing exists until the email is confirmed: no shop, no owner account
    assert.equal((await call("GET", "/api/store", { tenant: "acme-store" })).status, 404);
    assert.equal((await call("POST", "/api/auth/login", { tenant: "acme-store", body: { email: "owner@acme.test", password: body.password } })).status, 404);
    const mails = await outbox("owner@acme.test");
    const link = mails[0].text.match(/https?:\/\/\S+\/api\/platform\/verify\?token=\S+/)?.[0];
    assert.ok(link, mails[0].text);
    assert.equal((await call("GET", "/api/platform/verify?token=nope")).headers.get("location"), "https://looqstore.com/signup?error=link_expired");
    const v = await call("GET", link.replace(/^https?:\/\/[^/]+/, ""));
    assert.equal(v.status, 302); assert.equal(v.headers.get("location"), "http://acme-store.admin.test/login?welcome=1");
    assert.equal((await call("GET", link.replace(/^https?:\/\/[^/]+/, ""))).headers.get("location"), "https://looqstore.com/signup?error=link_expired"); // works once
    // tenant isolation: the owner doesn't exist on demo
    assert.equal((await call("POST", "/api/auth/login", { body: { email: "owner@acme.test", password: body.password } })).status, 401);
    const a = {}; const li = await call("POST", "/api/auth/login", { tenant: "acme-store", jar: a, body: { email: "owner@acme.test", password: body.password } });
    assert.equal(li.status, 200); assert.equal(li.json.user.role, "admin");
    assert.equal((await call("GET", "/api/admin/users", { tenant: "acme-store", jar: a })).status, 200);
    assert.equal((await call("GET", "/api/admin/users", { jar: a })).status, 401); // same cookie, other tenant: no session
    // 5/hour/IP
    let last; for (let i = 0; i < 6; i++) last = await call("POST", "/api/platform/tenants", { body: { ...body, email: `o${i}@acme.test`, storeName: `Shop ${i}x` }, ip });
    assert.equal(last.status, 429);
    delete svc.env.PLATFORM_SIGNUP;
  });

  await t("dev outbox is hidden without the key / outside development", async () => {
    assert.equal((await call("GET", "/api/dev/outbox")).status, 404);
    assert.equal((await call("GET", "/api/dev/outbox", { headers: { "x-admin-key": "nope" } })).status, 404);
    svc.env.NODE_ENV = "production";
    assert.equal((await call("GET", "/api/dev/outbox", { headers: { "x-admin-key": svc.env.ADMIN_KEY } })).status, 404);
    svc.env.NODE_ENV = "development";
  });
} catch {
  /* reported above */
}
console.log = realLog; console.error = realErr;
console.log(process.exitCode ? `\nauth tests FAILED (${passed} passed before failure)` : `\nauth tests: ${passed} passed`);
