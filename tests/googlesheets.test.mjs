// "Connect Google Sheet" (OAuth drive.file + Picker) with mocked Google. Run after `npx tsc -p tsconfig.json`: node tests/googlesheets.test.mjs
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = (p) => import(new URL(`../dist/${p}`, import.meta.url).href);
const { handle } = await dist("app.js");
const { NodeSqlite } = await dist("storage/sqlite.js");
const { MemoryKv } = await dist("storage/kv.js");
const { createTenant, tenantById, clearTenantCache } = await dist("tenancy/tenants.js");
const { getCatalog, invalidateCatalog } = await dist("catalog/service.js");
const { mirrorStockDelta } = await dist("sources/index.js");
const { _resetGsheetState } = await dist("sources/gsheet.js");
const { createUser } = await dist("auth/users.js");
const { hashPassword, sealString, openString, signToken, toB64Url } = await dist("crypto/index.js");
const G = await dist("sources/gsheetOauth.js");

const db = new NodeSqlite(":memory:");
db.migrate(join(root, "migrations"));
const CLIENT_ID = "123456789012-abcdefg.apps.googleusercontent.com";
const CLIENT_SECRET = "GOCSPX-super-secret-client-secret";
const PICKER_KEY = "AIzaPickerBrowserKey123";
const svc = {
  env: {
    NODE_ENV: "development", TRUST_PROXY: "true", ALLOW_TENANT_HEADER: "true", ADMIN_KEY: "test-admin-key-123", SESSION_SECRET: "s".repeat(48),
    ADMIN_URL: "http://{slug}.admin.test", STOREFRONT_URL: "http://{slug}.shop.test", PUBLIC_API_URL: "http://api.test",
    GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, GOOGLE_PICKER_API_KEY: PICKER_KEY,
  },
  db, kv: new MemoryKv(), waitUntil: (p) => void p.catch(() => {}),
};
const realErr = console.error; console.error = () => {};

/* ---- mocked Google ---- */
const SID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdef";
const OTHER_SID = "1ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ";
const g = { codeScope: "openid email https://www.googleapis.com/auth/drive.file", withRefresh: true, refreshCalls: 0, authCalls: 0, revoked: [], sheetStatus: 200, bearers: new Set(), appends: [], badGrant: false, tokenN: 0 };
const realFetch = globalThis.fetch;
const idToken = (email) => `${toB64Url(new TextEncoder().encode('{"alg":"none"}'))}.${toB64Url(new TextEncoder().encode(JSON.stringify({ email })))}.sig`;
const grid = [["handle", "title", "category", "price", "inventory_quantity"], ["a-1", "Alpha", "Cat", "100", "5"]];
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const j = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://oauth2.googleapis.com/token")) {
    const p = new URLSearchParams(String(init.body));
    assert.equal(p.get("client_id"), CLIENT_ID);
    assert.equal(p.get("client_secret"), CLIENT_SECRET);
    if (p.get("grant_type") === "authorization_code") {
      g.authCalls++;
      assert.equal(p.get("redirect_uri"), "http://api.test/api/google/sheets/callback");
      if (p.get("code") !== "good-code") return j({ error: "invalid_grant" }, 400);
      return j({ access_token: "at-first", expires_in: 3600, scope: g.codeScope, id_token: idToken("owner@gmail.com"), ...(g.withRefresh ? { refresh_token: "rt-SECRET-1" } : {}) });
    }
    assert.equal(p.get("grant_type"), "refresh_token");
    g.refreshCalls++;
    if (g.badGrant) return j({ error: "invalid_grant" }, 400);
    assert.equal(p.get("refresh_token"), "rt-SECRET-1");
    return j({ access_token: `at-${++g.tokenN}`, expires_in: 3600 });
  }
  if (url.startsWith("https://oauth2.googleapis.com/revoke")) { g.revoked.push(new URLSearchParams(String(init.body)).get("token")); return j({}); }
  if (!url.includes("googleapis.com")) return realFetch(input, init);
  const auth = init.headers?.authorization ?? "";
  g.bearers.add(auth);
  assert.match(auth, /^Bearer at-/, "sheet calls use the OAuth access token, never the robot");
  const u = new URL(url);
  if (u.pathname.startsWith("/drive/v3/files/")) return j({ modifiedTime: "2026-01-01T00:00:00Z", version: "1" });
  if (g.sheetStatus !== 200) return j({ error: { message: "nope" } }, g.sheetStatus);
  if (u.pathname.includes(":append")) { g.appends.push(decodeURIComponent(u.pathname)); return j({}); }
  if (u.pathname.endsWith(":batchUpdate")) return j({});
  if (u.pathname.includes("/values/")) {
    const range = decodeURIComponent(u.pathname.split("/values/")[1]);
    if (range.includes("looq_")) return j({ values: [["x"]] });
    return j({ values: grid });
  }
  return j({ spreadsheetId: u.pathname.split("/").pop(), properties: { title: "My Shop Sheet" }, sheets: [{ properties: { sheetId: 0, title: "Products", gridProperties: { rowCount: 100 } } }, { properties: { sheetId: 1, title: "looq_orders" } }, { properties: { sheetId: 2, title: "looq_order_items" } }, { properties: { sheetId: 3, title: "looq_stock_log" } }, { properties: { sheetId: 4, title: "looq_order_events" } }] });
};

let ipN = 0;
async function call(method, path, { body, headers = {}, tenant = "shop1", admin = true, cookies } = {}) {
  const h = { "x-forwarded-for": `10.7.${Math.floor(ipN / 250)}.${ipN++ % 250}`, ...headers };
  if (tenant) h["x-tenant"] = tenant;
  if (admin) h["x-admin-key"] = svc.env.ADMIN_KEY;
  if (cookies) h.cookie = cookies;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await handle(new Request(`http://localhost${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" }), svc);
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}
let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.log(`FAIL  ${name}\n${e.stack}`); process.exitCode = 1; throw e; }
}

const shop = await createTenant(svc, "shop1", "Shop One");
const other = await createTenant(svc, "shop2", "Shop Two", { source: { kind: "gsheet", sheetUrl: `https://docs.google.com/spreadsheets/d/${OTHER_SID}/edit`, spreadsheetId: OTHER_SID } });

try {
  await t("crypto: HKDF AES-GCM round trip, bound to purpose + tenant (aad) + secret", async () => {
    const sealed = await sealString("k".repeat(40), "purpose-a", "tenant-1", "refresh-token-value");
    assert.match(sealed, /^v2\./);
    assert.ok(!sealed.includes("refresh-token-value"));
    assert.equal(await openString("k".repeat(40), "purpose-a", "tenant-1", sealed), "refresh-token-value");
    assert.notEqual(await sealString("k".repeat(40), "purpose-a", "tenant-1", "refresh-token-value"), sealed, "random IV");
    await assert.rejects(() => openString("k".repeat(40), "purpose-a", "tenant-2", sealed), "other tenant");
    await assert.rejects(() => openString("k".repeat(40), "purpose-b", "tenant-1", sealed), "other purpose");
    await assert.rejects(() => openString("j".repeat(40), "purpose-a", "tenant-1", sealed), "other secret");
    await assert.rejects(() => openString("k".repeat(40), "purpose-a", "tenant-1", sealed.slice(0, -2) + "AA"), "tampered");
  });

  await t("state: signed, expiring, tamper-proof, purpose-separated", async () => {
    const s = await G.signState(svc, { t: shop.id, u: "u1", o: "http://shop1.admin.test", p: "/onboarding" });
    const v = await G.verifyState(svc, s);
    assert.equal(v.t, shop.id); assert.equal(v.o, "http://shop1.admin.test"); assert.equal(v.p, "/onboarding"); assert.ok(v.n);
    const s2 = await G.signState(svc, { t: shop.id, u: "u1", o: "http://shop1.admin.test", p: "/onboarding" });
    assert.notEqual(s, s2, "nonce makes every state unique");
    // tamper: swap the body for another tenant, keep the signature
    const [body, sig] = s.split(".");
    const forged = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0))));
    forged.t = other.id;
    const forgedBody = toB64Url(new TextEncoder().encode(JSON.stringify(forged)));
    assert.equal(await G.verifyState(svc, `${forgedBody}.${sig}`), null);
    assert.equal(await G.verifyState(svc, `${body}.${sig.slice(0, -2)}AA`), null);
    assert.equal(await G.verifyState(svc, "garbage"), null);
    assert.equal(await G.verifyState(svc, ""), null);
    // a token signed with the plain session secret (e.g. any other signed token) is not a valid state
    assert.equal(await G.verifyState(svc, await signToken(svc.env.SESSION_SECRET, { t: shop.id, u: "u1", o: "http://shop1.admin.test", p: "/" }, 600)), null);
    // expiry (10 minutes)
    const realNow = Date.now;
    Date.now = () => realNow() + 11 * 60_000;
    try { assert.equal(await G.verifyState(svc, s), null); } finally { Date.now = realNow; }
    assert.ok(await G.verifyState(svc, s));
  });

  await t("admin origin: only this store's admin host (no open redirect)", async () => {
    const ok = (o) => G.validateAdminOrigin(svc, shop, o);
    assert.equal(ok("http://shop1.admin.test"), "http://shop1.admin.test");
    assert.equal(ok("http://shop2.admin.test"), null, "another store's admin");
    for (const bad of ["https://evil.example", "http://shop1.admin.test.evil.example", "http://evil.example/http://shop1.admin.test", "javascript:alert(1)", "//evil.example", "http://user:pw@shop1.admin.test", "", null, undefined, "not a url", "ftp://shop1.admin.test"]) assert.equal(ok(bad), null, String(bad));
    // development allows a local dev server; production does not
    assert.equal(ok("http://localhost:5173"), "http://localhost:5173");
    const prod = { ...svc, env: { ...svc.env, NODE_ENV: "production", ADMIN_URL: undefined, BASE_DOMAIN: "looqstore.com" } };
    assert.equal(G.validateAdminOrigin(prod, shop, "https://shop1-admin.looqstore.com"), "https://shop1-admin.looqstore.com");
    assert.equal(G.validateAdminOrigin(prod, shop, "http://localhost:5173"), null);
    assert.equal(G.validateAdminOrigin(prod, shop, "https://shop1.looqstore.com"), null, "the storefront host is not the admin host");
    assert.equal(G.validateAdminOrigin(prod, shop, "https://shop1-admin.looqstore.com.evil.example"), null);
  });

  await t("status: not connected; picker available; robot e-mail; admin only", async () => {
    assert.equal((await call("GET", "/api/admin/google/sheets/status", { admin: false })).status, 401);
    const r = await call("GET", "/api/admin/google/sheets/status");
    assert.equal(r.status, 200);
    assert.equal(r.json.connected, false);
    assert.equal(r.json.pickerAvailable, true);
    assert.equal(r.json.needsReconnect, false);
    assert.equal(r.json.googleEmail, "");
  });

  await t("connect: consent URL has drive.file, offline, consent, state; admin only", async () => {
    assert.equal((await call("POST", "/api/admin/google/sheets/connect", { admin: false, body: {} })).status, 401);
    const r = await call("POST", "/api/admin/google/sheets/connect", { body: { returnTo: "/onboarding?step=connect" }, headers: { origin: "http://shop1.admin.test" } });
    assert.equal(r.status, 200, r.text);
    const u = new URL(r.json.url);
    assert.equal(u.origin + u.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(u.searchParams.get("client_id"), CLIENT_ID);
    assert.equal(u.searchParams.get("scope"), "https://www.googleapis.com/auth/drive.file openid email");
    assert.ok(!u.searchParams.get("scope").includes("spreadsheets"), "no sensitive/restricted scopes");
    assert.equal(u.searchParams.get("access_type"), "offline");
    assert.equal(u.searchParams.get("prompt"), "consent");
    assert.equal(u.searchParams.get("include_granted_scopes"), "true");
    assert.equal(u.searchParams.get("redirect_uri"), "http://api.test/api/google/sheets/callback");
    const st = await G.verifyState(svc, u.searchParams.get("state"));
    assert.equal(st.t, shop.id); assert.equal(st.u, "admin-key"); assert.equal(st.o, "http://shop1.admin.test"); assert.equal(st.p, "/onboarding?step=connect");
    // a hostile Origin header / returnTo cannot change where the browser ends up
    const evil = await call("POST", "/api/admin/google/sheets/connect", { body: { returnTo: "//evil.example/x" }, headers: { origin: "https://evil.example" } });
    const es = await G.verifyState(svc, new URL(evil.json.url).searchParams.get("state"));
    assert.equal(es.o, "http://shop1.admin.test");
    assert.equal(es.p, "/");
    // unconfigured platform -> 503, not a broken URL
    const bare = { ...svc, env: { ...svc.env, GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined } };
    const res = await handle(new Request("http://localhost/api/admin/google/sheets/connect", { method: "POST", headers: { "x-tenant": "shop1", "x-admin-key": svc.env.ADMIN_KEY, "content-type": "application/json" }, body: "{}" }), bare);
    assert.equal(res.status, 503);
  });

  await t("staff (not a full admin) cannot connect, pick or select", async () => {
    const pw = "correct-horse-battery";
    await createUser(svc, shop.id, { email: "staff@shop.test", name: "Staff", role: "staff", passwordHash: await hashPassword(pw), verified: true });
    const login = await handle(new Request("http://localhost/api/auth/login", { method: "POST", headers: { "x-tenant": "shop1", "content-type": "application/json", "x-forwarded-for": "10.9.9.9" }, body: JSON.stringify({ email: "staff@shop.test", password: pw }) }), svc);
    assert.equal(login.status, 200);
    const sc = login.headers.getSetCookie().map((c) => c.split(";")[0]);
    const csrf = decodeURIComponent(sc.find((c) => c.startsWith("ls_csrf=")).slice(8));
    const cookies = sc.join("; ");
    const hdr = { "x-csrf-token": csrf };
    assert.equal((await call("GET", "/api/admin/google/sheets/status", { admin: false, cookies })).status, 200, "staff may read status");
    assert.equal((await call("POST", "/api/admin/google/sheets/connect", { admin: false, cookies, headers: hdr, body: {} })).status, 403);
    assert.equal((await call("POST", "/api/admin/google/sheets/select", { admin: false, cookies, headers: hdr, body: { spreadsheetId: SID } })).status, 403);
    assert.equal((await call("GET", "/api/admin/google/sheets/picker", { admin: false, cookies })).status, 403);
    assert.equal((await call("DELETE", "/api/admin/google/sheets/connection", { admin: false, cookies, headers: hdr })).status, 403);
  });

  const cb = (q) => call("GET", `/api/google/sheets/callback?${new URLSearchParams(q)}`, { tenant: null, admin: false });
  const newState = (o = {}) => G.signState(svc, { t: shop.id, u: "admin-key", o: "http://shop1.admin.test", p: "/settings/source", ...o });

  await t("callback: bad / tampered / expired state and foreign origins are rejected, never redirected", async () => {
    assert.equal((await cb({ state: "nope", code: "good-code" })).status, 400);
    assert.equal((await cb({ code: "good-code" })).status, 400);
    const s = await newState();
    assert.equal((await cb({ state: s.slice(0, -3) + "xyz", code: "good-code" })).status, 400);
    const evil = await cb({ state: await newState({ o: "https://evil.example" }), code: "good-code" });
    assert.equal(evil.status, 400); assert.equal(evil.headers.get("location"), null);
    const wrongStore = await cb({ state: await newState({ o: "http://shop2.admin.test" }), code: "good-code" });
    assert.equal(wrongStore.status, 400); assert.equal(wrongStore.headers.get("location"), null);
    const realNow = Date.now; Date.now = () => realNow() + 11 * 60_000;
    try { assert.equal((await cb({ state: s, code: "good-code" })).status, 400); } finally { Date.now = realNow; }
    assert.equal(g.authCalls, 0, "no code exchange for any rejected state");
    // an evil path in the state is neutralised
    const sneaky = await cb({ state: await newState({ p: "//evil.example/steal" }), error: "access_denied" });
    assert.equal(sneaky.status, 302);
    assert.equal(new URL(sneaky.headers.get("location")).origin, "http://shop1.admin.test");
    assert.equal((await db.first("SELECT COUNT(*) AS n FROM google_connections")).n, 0);
  });

  await t("callback: cancelled / missing Drive scope / no refresh token -> error redirect, nothing stored", async () => {
    const c1 = await cb({ state: await newState(), error: "access_denied" });
    assert.equal(c1.headers.get("location"), "http://shop1.admin.test/settings/source?google=error&reason=cancelled");
    g.codeScope = "openid email";
    const c2 = await cb({ state: await newState(), code: "good-code" });
    assert.equal(c2.headers.get("location"), "http://shop1.admin.test/settings/source?google=error&reason=scope_missing");
    g.codeScope = "openid email https://www.googleapis.com/auth/drive.file";
    g.withRefresh = false;
    const c3 = await cb({ state: await newState(), code: "good-code" });
    assert.match(c3.headers.get("location"), /reason=no_refresh_token/);
    g.withRefresh = true;
    const c4 = await cb({ state: await newState(), code: "bad-code" });
    assert.match(c4.headers.get("location"), /reason=exchange_failed/);
    assert.equal((await db.first("SELECT COUNT(*) AS n FROM google_connections")).n, 0);
  });

  await t("callback: a disabled / non-admin user's state is refused", async () => {
    const calls = g.authCalls;
    const u = await createUser(svc, shop.id, { email: "gone@shop.test", name: "Gone", role: "admin", passwordHash: await hashPassword("correct-horse-battery"), verified: true });
    await db.run("UPDATE users SET disabled = 1 WHERE id = ?", u.id);
    const r = await cb({ state: await newState({ u: u.id }), code: "good-code" });
    assert.match(r.headers.get("location"), /reason=not_allowed/);
    const unknown = await cb({ state: await newState({ u: "u_missing" }), code: "good-code" });
    assert.match(unknown.headers.get("location"), /reason=not_allowed/);
    assert.equal(g.authCalls, calls, "no code exchange for a refused user");
  });

  await t("callback: success stores the refresh token ENCRYPTED and redirects to the admin host", async () => {
    const r = await cb({ state: await newState(), code: "good-code" });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "http://shop1.admin.test/settings/source?google=connected");
    assert.equal(r.headers.get("cache-control"), "no-store");
    const row = await db.first("SELECT * FROM google_connections WHERE tenant_id = ?", shop.id);
    assert.equal(row.google_email, "owner@gmail.com");
    assert.match(row.scope, /drive\.file/);
    assert.match(row.refresh_token_enc, /^v2\./);
    assert.ok(!JSON.stringify(row).includes("rt-SECRET-1"), "refresh token never stored in clear");
    assert.equal(await openString(svc.env.SESSION_SECRET, "google-sheets-refresh-token/v1", shop.id, row.refresh_token_enc), "rt-SECRET-1");
    // copied to another store's row it is useless
    await assert.rejects(() => openString(svc.env.SESSION_SECRET, "google-sheets-refresh-token/v1", other.id, row.refresh_token_enc));
    // reconnecting replaces the row (one connection per store)
    await cb({ state: await newState(), code: "good-code" });
    assert.equal((await db.first("SELECT COUNT(*) AS n FROM google_connections")).n, 1);
  });

  await t("status after connect; no secret ever appears in any response", async () => {
    const seen = [];
    const st = await call("GET", "/api/admin/google/sheets/status"); seen.push(st.text);
    assert.equal(st.json.connected, true);
    assert.equal(st.json.googleEmail, "owner@gmail.com");
    assert.deepEqual(Object.keys(st.json).sort(), ["connected", "googleEmail", "needsReconnect", "pickerAvailable", "sourceAuth", "serviceAccountEmail"].filter((k) => k in st.json).sort());
    seen.push((await call("GET", "/api/admin/source/config")).text, (await call("GET", "/api/admin/source")).text, (await call("GET", "/api/admin/auth")).text);
    const conn = await call("POST", "/api/admin/google/sheets/connect", { body: {} }); seen.push(conn.text);
    for (const body of seen) {
      assert.ok(!body.includes("rt-SECRET-1"), "refresh token");
      assert.ok(!body.includes(CLIENT_SECRET), "client secret");
      assert.ok(!/refresh_token|refreshToken|refresh_token_enc/i.test(body), "no refresh-token field");
    }
  });

  await t("picker: short-lived access token + api key + appId (project number from the client id)", async () => {
    const r = await call("GET", "/api/admin/google/sheets/picker");
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(Object.keys(r.json).sort(), ["accessToken", "apiKey", "appId", "googleEmail"]);
    assert.equal(r.json.accessToken, "at-1");
    assert.equal(r.json.apiKey, PICKER_KEY);
    assert.equal(r.json.appId, "123456789012");
    assert.equal(r.json.googleEmail, "owner@gmail.com");
    assert.ok(!r.text.includes("rt-SECRET-1") && !r.text.includes(CLIENT_SECRET));
    assert.equal(r.headers.get("cache-control"), "no-store");
    const again = await call("GET", "/api/admin/google/sheets/picker");
    assert.equal(again.json.accessToken, "at-1", "access token cached in memory: no second refresh");
    assert.equal(g.refreshCalls, 1);
    // override + unavailable variants
    const o = { ...svc, env: { ...svc.env, GOOGLE_PROJECT_NUMBER: "999000111" } };
    assert.equal(G.googleProjectNumber(o), "999000111");
    assert.equal(G.googleProjectNumber({ env: { GOOGLE_CLIENT_ID: "abc-def" } }), null);
    const nokey = { ...svc, env: { ...svc.env, GOOGLE_PICKER_API_KEY: undefined } };
    assert.equal(G.pickerAvailable(nokey), false);
    const res = await handle(new Request("http://localhost/api/admin/google/sheets/picker", { headers: { "x-tenant": "shop1", "x-admin-key": svc.env.ADMIN_KEY } }), nokey);
    assert.equal(res.status, 503);
    const st = await handle(new Request("http://localhost/api/admin/google/sheets/status", { headers: { "x-tenant": "shop1", "x-admin-key": svc.env.ADMIN_KEY } }), nokey);
    assert.equal((await st.json()).pickerAvailable, false);
  });

  await t("select: verifies access, sets source auth=oauth, catalogue reads with the OAuth token", async () => {
    assert.equal((await call("POST", "/api/admin/google/sheets/select", { body: { spreadsheetId: "short" } })).status, 422);
    g.sheetStatus = 404;
    const denied = await call("POST", "/api/admin/google/sheets/select", { body: { spreadsheetId: SID } });
    assert.equal(denied.status, 422); assert.equal(denied.json.error.code, "sheet_no_access");
    assert.equal((await tenantById(svc, shop.id)).config.source.kind, "demo", "nothing saved on failure");
    g.sheetStatus = 200;
    assert.equal((await call("POST", "/api/admin/google/sheets/select", { body: { spreadsheetId: OTHER_SID } })).json.error.code, "sheet_in_use");
    const r = await call("POST", "/api/admin/google/sheets/select", { body: { spreadsheetId: SID, name: "My Shop Sheet" } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.kind, "gsheet"); assert.equal(r.json.auth, "oauth"); assert.equal(r.json.title, "My Shop Sheet");
    clearTenantCache();
    const src = (await tenantById(svc, shop.id)).config.source;
    assert.equal(src.auth, "oauth"); assert.equal(src.spreadsheetId, SID); assert.equal(src.kind, "gsheet");
    const cfg = await call("GET", "/api/admin/source/config");
    assert.equal(cfg.json.auth, "oauth"); assert.equal(cfg.json.kind, "gsheet");
    const shopNow = await tenantById(svc, shop.id);
    const snap = await getCatalog(svc, shopNow, { force: true });
    assert.equal(snap.live, true, snap.error);
    assert.equal(snap.products.length, 1);
    assert.equal(snap.canWriteOrders, true);
    const mapping = await call("GET", "/api/admin/source/mapping");
    assert.equal(mapping.status, 200);
    const info = await call("GET", "/api/admin/source");
    assert.match(info.json.connection["Connected via"], /owner@gmail\.com/);
    assert.ok(![...g.bearers].some((b) => !b.startsWith("Bearer at-")));
  });

  await t("order mirroring (writing looq_ tabs) works with the OAuth token", async () => {
    const shopNow = await tenantById(svc, shop.id);
    assert.equal(await mirrorStockDelta(svc, shopNow, { productHandle: "a-1", variantId: "v1", delta: -1, reason: "order" }), true);
    assert.ok(g.appends.some((p) => p.includes(`${SID}/values/'looq_stock_log'`)), g.appends.join("\n"));
  });

  await t("re-saving the SAME sheet keeps oauth; pasting another link falls back to the robot (service_account)", async () => {
    const same = await call("PUT", "/api/admin/source/config", { body: { kind: "gsheet", sheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit`, productsTab: "Products" } });
    assert.equal(same.status, 200, same.text);
    assert.equal(same.json.auth, "oauth");
    const link = await call("PUT", "/api/admin/source/config", { body: { kind: "gsheet", sheetUrl: `https://docs.google.com/spreadsheets/d/1LinkedSheetLinkedSheetLinkedSheet12345/edit` } });
    assert.equal(link.status, 200, link.text);
    assert.equal(link.json.auth, "service_account");
    // legacy sources (no auth field) report service_account
    clearTenantCache();
    const s = (await tenantById(svc, shop.id)).config.source;
    assert.equal(s.auth, undefined);
    // put it back for the disconnect test
    const back = await call("POST", "/api/admin/google/sheets/select", { body: { spreadsheetId: SID } });
    assert.equal(back.json.auth, "oauth");
  });

  await t("disconnect: revokes at Google, deletes the row, source kept and flagged needsReconnect", async () => {
    const r = await call("DELETE", "/api/admin/google/sheets/connection");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.revoked, true); assert.equal(r.json.needsReconnect, true);
    assert.deepEqual(g.revoked, ["rt-SECRET-1"]);
    assert.equal((await db.first("SELECT COUNT(*) AS n FROM google_connections")).n, 0);
    const st = await call("GET", "/api/admin/google/sheets/status");
    assert.equal(st.json.connected, false); assert.equal(st.json.needsReconnect, true); assert.equal(st.json.sourceAuth, "oauth");
    clearTenantCache();
    const shopNow = await tenantById(svc, shop.id);
    assert.equal(shopNow.config.source.auth, "oauth"); assert.equal(shopNow.config.source.spreadsheetId, SID);
    invalidateCatalog(shop.id); _resetGsheetState();
    const snap = await getCatalog(svc, shopNow, { force: true });
    assert.match(snap.error ?? "", /Connect your Google Sheet again|no longer connected/i);
    assert.equal(snap.canWriteOrders, false);
    const picker = await call("GET", "/api/admin/google/sheets/picker");
    assert.equal(picker.status, 409);
  });

  await t("revoked grant at Google (invalid_grant) deletes the dead connection and asks to reconnect", async () => {
    await cb({ state: await newState(), code: "good-code" });
    _resetGsheetState();
    g.badGrant = true;
    const r = await call("GET", "/api/admin/google/sheets/picker");
    assert.equal(r.status, 403); assert.equal(r.json.error.code, "google_reconnect_required");
    assert.equal((await db.first("SELECT COUNT(*) AS n FROM google_connections")).n, 0);
    g.badGrant = false;
  });

  await t("Google sign-in falls back to the platform client unless the store switched it off or brought its own", async () => {
    const p = await call("GET", "/api/auth/providers");
    assert.deepEqual(p.json.google, { enabled: true, clientId: CLIENT_ID });
    const start = await call("GET", "/api/auth/google/start?redirect=/", { admin: false });
    assert.equal(start.status, 302);
    const loc = new URL(start.headers.get("location"));
    assert.equal(loc.searchParams.get("client_id"), CLIENT_ID);
    assert.equal(loc.searchParams.get("redirect_uri"), "http://api.test/api/auth/google/callback");
    // explicitly disabled by the store
    const off = await call("PUT", "/api/admin/auth", { body: { google: { enabled: false } } });
    assert.equal(off.status, 200, off.text);
    assert.deepEqual((await call("GET", "/api/auth/providers")).json.google, { enabled: false });
    // no platform client configured at all: unchanged behaviour
    const bare = { ...svc, env: { ...svc.env, GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined } };
    const res = await handle(new Request("http://localhost/api/auth/providers", { headers: { "x-tenant": "shop2", "x-forwarded-for": "10.8.8.8" } }), bare);
    assert.deepEqual((await res.json()).google, { enabled: false });
  });

  console.log(`\ngooglesheets: ${passed} groups passed`);
} catch {
  process.exitCode = 1;
} finally {
  console.error = realErr;
  globalThis.fetch = realFetch;
}
