// A sheet bigger than what we read must say so (rows over 50,000, columns past BZ); overselling must reach the owner.
// Run: npx tsc -p tsconfig.json && node tests/grid-limits.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = (p) => import(new URL(`../dist/${p}`, import.meta.url).href);
const { NodeSqlite } = await dist("storage/sqlite.js");
const { MemoryKv } = await dist("storage/kv.js");
const { createTenant } = await dist("tenancy/tenants.js");
const { getCatalog, evaluateGrid, applyStockOverlay, resetCatalog } = await dist("catalog/service.js");
const { gridFromBytes } = await dist("sources/files.js");
const { MAX_GRID_ROWS } = await dist("sources/types.js");

const db = new NodeSqlite(":memory:");
db.migrate(join(root, "migrations"));
const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
const pem = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g).join("\n")}\n-----END PRIVATE KEY-----\n`;
const svc = { env: { NODE_ENV: "development", GOOGLE_SA_EMAIL: "sa@proj.iam.gserviceaccount.com", GOOGLE_SA_PRIVATE_KEY: pem.replace(/\n/g, "\\n"), SESSION_SECRET: "s".repeat(32) }, db, kv: new MemoryKv(), waitUntil: (p) => void p.catch(() => {}) };

const HEAD = ["handle", "title", "category", "price", "inventory_quantity"];
const row = (i) => [`h-${i}`, `Item ${i}`, "Cat", "100", "5"];
const SID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdef";

/* ---- mocked Google: one product tab whose size and contents each test sets ---- */
const sheet = { rowCount: 100, columnCount: 26, mainRows: 3, tailRows: 0, tailBlank: false, headerRight: [], reads: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "tok", expires_in: 3600 });
  if (!url.includes("googleapis.com")) return realFetch(input, init);
  const u = new URL(url);
  if (u.pathname.startsWith("/drive/v3/files/")) return json({ modifiedTime: String(Math.random()), version: "1" });
  if (u.pathname.includes("/values/")) {
    const range = decodeURIComponent(u.pathname.split("/values/")[1]);
    sheet.reads.push(range);
    if (range === `'Products'!A1:BZ${MAX_GRID_ROWS + 1}`) return json({ values: [HEAD, ...Array.from({ length: sheet.mainRows - 1 }, (_, i) => row(i + 1))] });
    if (range.startsWith(`'Products'!A${MAX_GRID_ROWS + 2}:A`)) return json(sheet.tailBlank || !sheet.tailRows ? {} : { values: [Array.from({ length: sheet.tailRows }, (_, i) => `h-${i}`)] });
    if (range.startsWith("'Products'!CA1:")) return json(sheet.headerRight.length ? { values: [sheet.headerRight] } : {});
    throw new Error(`unexpected read ${range}`);
  }
  return json({ sheets: [{ properties: { sheetId: 0, title: "Products", gridProperties: { rowCount: sheet.rowCount, columnCount: sheet.columnCount } } }] });
};
const reset = (o) => { Object.assign(sheet, { rowCount: 100, columnCount: 26, mainRows: 3, tailRows: 0, tailBlank: false, headerRight: [], reads: [] }, o); };

let n = 0;
const gsheetStore = async () => createTenant(svc, `gs${++n}`, "Gs", { source: { kind: "gsheet", sheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=0`, spreadsheetId: SID } });
const issuesOf = (snap, code) => (snap.report?.issues ?? []).filter((i) => i.code === code);

test("Google Sheet over 50,000 rows: warns with the real row count", async () => {
  reset({ rowCount: 70_000, mainRows: MAX_GRID_ROWS + 1, tailRows: 10_000 });
  const snap = await getCatalog(svc, await gsheetStore());
  const [w] = issuesOf(snap, "rows_truncated");
  assert.ok(w, "a warning is on the validation report");
  assert.equal(w.severity, "warning");
  assert.match(w.message, /Your sheet has 60,000 rows\. Only the first 50,000 are used — the rest are not in your shop\./);
  assert.equal(snap.report.issues[0].code, "rows_truncated", "listed first, not buried under row problems");
  assert.equal(snap.report.ok, true, "a warning does not take the shop offline");
  assert.equal(snap.live, true);
});

test("a tall tab that is only blank rows below the cap does not warn", async () => {
  reset({ rowCount: 200_000, mainRows: MAX_GRID_ROWS + 1, tailBlank: true });
  const snap = await getCatalog(svc, await gsheetStore());
  assert.equal(issuesOf(snap, "rows_truncated").length, 0);
});

test("a sheet under the cap makes no extra Google calls and no warning", async () => {
  reset({ rowCount: 1000 });
  const snap = await getCatalog(svc, await gsheetStore());
  assert.equal(issuesOf(snap, "rows_truncated").length + issuesOf(snap, "columns_truncated").length, 0);
  assert.equal(sheet.reads.length, 1);
});

test("Google Sheet wider than column BZ: warns when columns past BZ hold headers", async () => {
  reset({ columnCount: 100, headerRight: ["extra1", "", "extra3"] });
  const snap = await getCatalog(svc, await gsheetStore());
  const [w] = issuesOf(snap, "columns_truncated");
  assert.ok(w);
  assert.match(w.message, /Your sheet has 81 columns\. Only the first 78 \(up to column BZ\) are used/);
});

test("a sheet with many empty columns past BZ does not warn", async () => {
  reset({ columnCount: 200 });
  const snap = await getCatalog(svc, await gsheetStore());
  assert.equal(issuesOf(snap, "columns_truncated").length, 0);
});

test("CSV over 50,000 rows: the grid is cut and the report says how many rows were dropped", async () => {
  const lines = [HEAD.join(","), ...Array.from({ length: MAX_GRID_ROWS + 2_500 }, (_, i) => row(i + 1).join(","))];
  const { grid, sheet: name } = await gridFromBytes(new TextEncoder().encode(lines.join("\n")), false, undefined, "big.csv");
  assert.equal(grid.length, MAX_GRID_ROWS + 1);
  const t = await createTenant(svc, "bigcsv", "Big", { source: { kind: "csv", fileUrl: "https://example.com/p.csv" } });
  const ev = await evaluateGrid(svc, t, grid, name, { autoSave: true });
  const w = ev.report.issues.find((i) => i.code === "rows_truncated");
  assert.ok(w);
  assert.match(w.message, /Your file has 52,500 rows\. Only the first 50,000 are used — the rest are not in your shop\./);
  assert.ok(ev.issues.some((i) => i.code === "row_issue" && /52,500 rows/.test(i.message)), "also shown in the mapping screen's issues list");
});

test("a CSV at exactly the cap does not warn", async () => {
  const lines = [HEAD.join(","), ...Array.from({ length: MAX_GRID_ROWS }, (_, i) => row(i + 1).join(","))];
  const { grid, sheet: name } = await gridFromBytes(new TextEncoder().encode(lines.join("\n")), false, undefined, "edge.csv");
  const t = await createTenant(svc, "edgecsv", "Edge", { source: { kind: "csv", fileUrl: "https://example.com/e.csv" } });
  const ev = await evaluateGrid(svc, t, grid, name, { autoSave: true });
  assert.equal(ev.report.issues.filter((i) => i.code === "rows_truncated").length, 0);
});

/* ---- overselling ---- */
const full = (o) => ({ category: "Cat", categoryPath: ["Cat"], images: [], options: [], tags: [], status: "active", price: 100, currency: "INR", ...o });
const product = (stock) => full({ id: "p1", handle: "tee", title: "Blue Tee", variants: [{ id: "v1", label: "M", options: {}, price: 100, stock }], stock });
const snapOf = (products) => ({ products, report: { ok: true, live: true, source: "gsheet", rowCount: 1, productCount: 1, variantCount: 1, columnsFound: [], missingRequired: [], unknownColumns: [], issues: [] } });
const ledger = (tenantId, delta) => db.run("INSERT INTO stock_adjustments (tenant_id, variant_key, delta, reason, created_at) VALUES (?,?,?,?,?)", tenantId, "tee:v1", delta, "test", new Date().toISOString());

test("a ledger that drove stock below zero: shoppers see 0, the owner's report names the product and the shortfall", async () => {
  const t = await createTenant(svc, "oversold", "Over", { source: { kind: "demo" } });
  await ledger(t.id, -5);
  const snap = snapOf([product(2)]);
  const reportBefore = snap.report;
  await applyStockOverlay(svc, t, snap);
  assert.equal(snap.products[0].variants[0].stock, 0, "storefront never shows a negative number");
  assert.equal(snap.products[0].stock, 0);
  assert.equal(snap.baseStock.get("tee:v1"), 2, "baseStock keeps the sheet's own figure");
  const w = snap.report.issues.filter((i) => i.code === "stock_oversold");
  assert.equal(w.length, 1);
  assert.equal(w[0].severity, "warning");
  assert.match(w[0].message, /Blue Tee \(M\): stock is -3 — you have sold 3 more than you had\. Shoppers see 0 left\./);
  assert.equal(reportBefore.issues.length, 0, "the cached parsed report is not mutated (no duplicates on the next refresh)");
  const again = snapOf([product(2)]);
  again.report = reportBefore;
  await applyStockOverlay(svc, t, again);
  assert.equal(again.report.issues.length, 1);
});

test("stock that merely reaches zero, or stays positive, raises no warning", async () => {
  const t = await createTenant(svc, "notover", "Not", { source: { kind: "demo" } });
  await ledger(t.id, -2);
  const snap = snapOf([product(2)]);
  await applyStockOverlay(svc, t, snap);
  assert.equal(snap.products[0].variants[0].stock, 0);
  assert.equal(snap.report.issues.length, 0);
});

test("a long list of oversold products is capped, with a summary line", async () => {
  const t = await createTenant(svc, "manyover", "Many", { source: { kind: "demo" } });
  const products = Array.from({ length: 25 }, (_, i) => full({ id: `p${i}`, handle: `t${i}`, title: `Tee ${i}`, variants: [{ id: "v1", label: "Default", options: {}, price: 1, stock: 0 }], stock: 0 }));
  for (let i = 0; i < 25; i++) await db.run("INSERT INTO stock_adjustments (tenant_id, variant_key, delta, reason, created_at) VALUES (?,?,?,?,?)", t.id, `t${i}:v1`, -1, "test", new Date().toISOString());
  const snap = snapOf(products);
  await applyStockOverlay(svc, t, snap);
  const w = snap.report.issues.filter((i) => i.code === "stock_oversold");
  assert.equal(w.length, 21);
  assert.match(w[20].message, /^5 more products have sold more than their stock/);
  assert.doesNotMatch(w[0].message, /\(Default\)/);
});
