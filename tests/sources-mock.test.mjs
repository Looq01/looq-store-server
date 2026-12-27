// Google Sheets connector (mocked Google APIs) + local .xlsx order mirroring. Run after `npx tsc -p tsconfig.json`.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = (p) => import(new URL(`../dist/${p}`, import.meta.url).href);
const { NodeSqlite } = await dist("storage/sqlite.js");
const { MemoryKv } = await dist("storage/kv.js");
const { createTenant } = await dist("tenancy/tenants.js");
const { getCatalog } = await dist("catalog/service.js");
const { mirrorOrder, mirrorStatus, mirrorStockDelta } = await dist("sources/index.js");
const { readXlsxSheets } = await dist("catalog/xlsx.js");

const db = new NodeSqlite(":memory:");
db.migrate(join(root, "migrations"));

// service-account key
const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
const pem = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g).join("\n")}\n-----END PRIVATE KEY-----\n`;
const svc = { env: { NODE_ENV: "development", GOOGLE_SA_EMAIL: "sa@proj.iam.gserviceaccount.com", GOOGLE_SA_PRIVATE_KEY: pem.replace(/\n/g, "\\n"), SESSION_SECRET: "s".repeat(32) }, db, kv: new MemoryKv(), waitUntil: (p) => void p.catch(() => {}) };

const SID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdef";
const state = { tabs: [{ properties: { sheetId: 0, title: "Products", gridProperties: { rowCount: 100 } } }], tokenCalls: 0, driveCalls: 0, valueGets: 0, modified: "2026-01-01T00:00:00Z", writes: [], orderIds: [], fail: 0, forbid: false };
const grid = [["handle", "title", "category", "price", "inventory_quantity"], ["a-1", "Alpha", "Cat > Sub", "100", "5"], ["b-2", "Beta", "Cat > Sub", "200", "7"]];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://oauth2.googleapis.com/token")) { state.tokenCalls++; return json({ access_token: "tok", expires_in: 3600 }); }
  if (!url.includes("googleapis.com")) return realFetch(input, init);
  assert.equal(init.headers.authorization, "Bearer tok");
  if (state.fail > 0) { state.fail--; return json({ error: { message: "boom" } }, 500); }
  if (state.forbid) return json({ error: { message: "forbidden" } }, 403);
  const u = new URL(url);
  if (u.pathname.startsWith("/drive/v3/files/")) { state.driveCalls++; return json({ modifiedTime: state.modified, version: "3" }); }
  if (u.pathname.endsWith(":batchUpdate") && u.pathname.includes("/values")) { state.writes.push({ kind: "valuesBatch", body: JSON.parse(init.body) }); return json({}); }
  if (u.pathname.endsWith(":batchUpdate")) {
    const b = JSON.parse(init.body);
    for (const r of b.requests) state.tabs.push({ properties: { sheetId: state.tabs.length, title: r.addSheet.properties.title, gridProperties: { rowCount: 1000 } } });
    state.writes.push({ kind: "addSheet", body: b });
    return json({});
  }
  if (u.pathname.includes(":append")) { const b = JSON.parse(init.body); const tab = decodeURIComponent(u.pathname).match(/values\/'(.+?)'!/)[1]; state.writes.push({ kind: "append", tab, rows: b.values }); if (tab === "looq_orders") state.orderIds.push(b.values[0][0]); return json({}); }
  if (u.pathname.includes("/values/")) {
    const range = decodeURIComponent(u.pathname.split("/values/")[1]);
    if (range.startsWith("'looq_orders'!A:A")) return json({ values: [["order_id", ...state.orderIds]] });
    state.valueGets++;
    assert.match(range, /^'Products'!A1:BZ50001$/);
    return json({ values: grid });
  }
  return json({ sheets: state.tabs });
};

const t = await createTenant(svc, "sheety", "Sheety", { source: { kind: "gsheet", sheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=0`, spreadsheetId: SID } });
let n = 0; const ok = (m) => console.log(`  ok  ${m}`, ++n && "");

let snap = await getCatalog(svc, t);
assert.equal(snap.live, true);
assert.equal(snap.products.length, 2);
assert.equal(snap.capabilities.write, true);
assert.equal(snap.capabilities.realtime, true);
assert.equal(snap.sourceLabel, "Google Sheet");
ok("gsheet read via service account (JWT -> token -> values)");

// unchanged revision: forced=false reload uses Drive revision only
const gets = state.valueGets;
const { invalidateCatalog } = await dist("catalog/service.js");
invalidateCatalog(t.id);
snap = await getCatalog(svc, t);
assert.equal(state.valueGets, gets, "grid reused while modifiedTime is unchanged");
assert.equal(state.tokenCalls, 1, "token cached");
state.modified = "2026-01-02T00:00:00Z"; grid.push(["c-3", "Gamma", "Cat > Sub", "300", "1"]);
invalidateCatalog(t.id);
snap = await getCatalog(svc, t);
assert.equal(snap.products.length, 3);
ok("revision check skips re-read; changed revision re-reads");

// writes: ensure tabs, mirror order idempotently, status, stock log
const order = { id: "ord_1", number: "LS-1", status: "pending", lines: [{ productId: "p", variantId: "v", title: "Alpha", qty: 1, unitPrice: 100, lineTotal: 100 }], address: { fullName: "A B", phone: "9999999999", line1: "1 Street", city: "Pune", state: "MH", pincode: "411001", country: "IN" }, paymentMethod: "cod", paymentStatus: "unpaid", subtotal: 100, shipping: 99, total: 199, currency: "INR", delivery: "standard", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
assert.equal(await mirrorOrder(svc, t, order), true);
assert.ok(state.writes.some((w) => w.kind === "addSheet" && w.body.requests.length === 4));
assert.ok(state.writes.some((w) => w.kind === "append" && w.tab === "looq_orders" && w.rows[0][0] === "ord_1"));
assert.ok(state.writes.some((w) => w.kind === "append" && w.tab === "looq_order_items"));
const appendsBefore = state.writes.filter((w) => w.kind === "append").length;
assert.equal(await mirrorOrder(svc, t, order), true);
assert.equal(state.writes.filter((w) => w.kind === "append").length, appendsBefore, "idempotent: no duplicate order");
assert.ok(!state.writes.some((w) => JSON.stringify(w).includes("'Products'!") && w.kind !== "x" && (w.kind === "append" || w.kind === "valuesBatch")), "never writes to the product tab");
ok("order tabs created once, order mirrored idempotently, product tab untouched");
assert.equal(await mirrorStatus(svc, t, "ord_1", "shipped"), true);
const vb = state.writes.find((w) => w.kind === "valuesBatch" && w.body.data?.[0]?.range?.includes("looq_orders") && w.body.data[0].values[0][0] === "shipped");
assert.ok(vb && vb.body.valueInputOption === "RAW", "status cell updated with RAW values");
assert.equal(await mirrorStockDelta(svc, t, { productHandle: "a-1", variantId: "v1", delta: 1, reason: "order" }), true);
assert.ok(state.writes.some((w) => w.kind === "append" && w.tab === "looq_stock_log"));
ok("status update + stock log append");

// permission error -> clear message; circuit breaker -> stale
state.forbid = true;
invalidateCatalog(t.id);
snap = await getCatalog(svc, t, { force: true });
assert.equal(snap.stale, true);
assert.match(snap.error, /Share the sheet with sa@proj\.iam\.gserviceaccount\.com as Editor/);
assert.equal(snap.products.length, 3, "last good data kept");
state.forbid = false;
state.fail = 99;
for (let i = 0; i < 4; i++) snap = await getCatalog(svc, t, { force: true });
assert.equal(snap.stale, true);
const callsBefore = state.driveCalls;
snap = await getCatalog(svc, t, { force: true });
assert.equal(state.driveCalls, callsBefore, "breaker open: no calls to Google for 60s");
assert.match(snap.error, /temporarily unreachable/);
ok("403 message, stale snapshot, circuit breaker");

/* ---- local .xlsx mirroring (Node) ---- */
const dir = mkdtempSync(join(tmpdir(), "looq-"));
const file = join(dir, "store.xlsx");
copyFileSync(join(root, "samples", "products.xlsx"), file);
const lt = await createTenant(svc, "local", "Local", { source: { kind: "excel", filePath: file } });
const lsnap = await getCatalog(svc, lt);
assert.equal(lsnap.live, true);
assert.equal(lsnap.capabilities.write, true);
await db.run("INSERT INTO orders (id, tenant_id, number, status, payment_status, data_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)", order.id, lt.id, order.number, order.status, order.paymentStatus, JSON.stringify(order), order.createdAt, order.updatedAt);
await mirrorOrder(svc, lt, order);
await mirrorOrder(svc, lt, order); // idempotent rebuild
let sheets = await readXlsxSheets(new Uint8Array(readFileSync(file)));
const names = sheets.map((s) => s.name);
assert.ok(names.includes("looq_orders") && names.includes("looq_order_items") && names.includes("looq_stock_log"), names.join());
assert.equal(sheets.find((s) => s.name === "looq_orders").rows.length, 2);
assert.equal(sheets.find((s) => s.name === "looq_order_items").rows.length, 2);
const before = sheets.find((s) => !s.name.startsWith("looq_")).rows.length;
await mirrorStatus(svc, lt, "ord_1", "delivered");
sheets = await readXlsxSheets(new Uint8Array(readFileSync(file)));
assert.equal(sheets.find((s) => s.name === "looq_orders").rows[1][2], "delivered");
assert.equal(sheets.find((s) => !s.name.startsWith("looq_")).rows.length, before, "product sheet untouched");
const again = await getCatalog(svc, lt, { force: true });
assert.equal(again.products.length, lsnap.products.length, "products still read after patching");
ok("local xlsx: looq_* sheets rebuilt idempotently, products sheet untouched");

console.log(`\nsources-mock: ${n} groups passed`);
