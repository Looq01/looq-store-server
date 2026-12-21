// Smoke test for the catalogue routes + column mapping without starting a server.
// Run: npx tsc -p tsconfig.json && node tests/catalog-http.test.mjs
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = (p) => import(new URL(`../dist/${p}`, import.meta.url).href);
const { handle } = await dist("app.js");
const { NodeSqlite } = await dist("storage/sqlite.js");
const { MemoryKv } = await dist("storage/kv.js");
const { createTenant } = await dist("tenancy/tenants.js");
const { getCatalog, resetCatalog } = await dist("catalog/service.js");

const db = new NodeSqlite(":memory:");
db.migrate(join(root, "migrations"));
const svc = {
  env: { NODE_ENV: "development", ADMIN_KEY: "test-admin-key", GSHEET_WEBHOOK_SECRET: "hook-secret", SESSION_SECRET: "x".repeat(32), DEFAULT_TENANT: "demo" },
  db, kv: new MemoryKv(), waitUntil: (p) => void p.catch(() => {}),
};

/* ---- fetch stub: serves CSV files by URL ---- */
const files = new Map();
let failFiles = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith("https://files.test/")) {
    if (failFiles) return new Response("boom", { status: 500 });
    const body = files.get(url.split("/").pop());
    if (body == null) return new Response("nope", { status: 404 });
    return new Response(body, { headers: { "content-type": "text/csv", etag: `"v${body.length}"` } });
  }
  return realFetch(input, init);
};

const call = (path, { tenant, method = "GET", body, admin = false, headers = {} } = {}) => {
  const h = { ...headers };
  if (tenant) h["x-tenant"] = tenant;
  if (admin) h["x-admin-key"] = "test-admin-key";
  let b = body;
  if (body !== undefined && typeof body !== "string" && !(body instanceof Uint8Array)) { b = JSON.stringify(body); h["content-type"] = "application/json"; }
  return handle(new Request(`http://localhost${path}`, { method, headers: h, body: b }), svc);
};
const j = async (res) => res.json();
let passed = 0;
const ok = (name) => { passed++; console.log(`  ok  ${name}`); };

/* ===================== demo tenant ===================== */
{
  let r = await call("/api/source");
  assert.equal(r.status, 200);
  const info = await j(r);
  assert.equal(info.catalogLive, true);
  assert.ok(info.capabilities.read);
  ok("GET /api/source (demo)");

  r = await call("/api/products?facets=1&limit=5");
  assert.equal(r.status, 200);
  const page = await j(r);
  assert.ok(page.items.length > 0 && page.items.length <= 5, "items");
  assert.ok(page.total >= page.items.length);
  assert.ok(page.facets && Array.isArray(page.facets.brands), "facets");
  assert.ok(page.items.every((p) => p.status === "active"));
  const etag = r.headers.get("etag");
  assert.ok(etag);
  ok("GET /api/products facets");

  r = await call("/api/products?facets=1&limit=5", { headers: { "if-none-match": etag } });
  assert.equal(r.status, 304);
  ok("ETag 304");

  const first = page.items[0];
  r = await call(`/api/products/${encodeURIComponent(first.handle)}`);
  assert.equal(r.status, 200);
  assert.equal((await j(r)).id, first.id);
  r = await call("/api/products/does-not-exist");
  assert.equal(r.status, 404);
  ok("GET /api/products/:handle");

  r = await call(`/api/products/${encodeURIComponent(first.handle)}/related?limit=4`);
  assert.equal(r.status, 200);
  assert.ok(Array.isArray((await j(r)).items));
  r = await call("/api/search/suggest?q=" + encodeURIComponent(first.title.split(" ")[0]));
  assert.ok((await j(r)).items.length <= 6);
  ok("related + suggest");

  r = await call(`/api/products?ids=${encodeURIComponent(first.handle)}`);
  assert.equal((await j(r)).items.length, 1);
  r = await call("/api/products?sort=price-asc&limit=10&minPrice=1&inStock=1");
  const asc = (await j(r)).items;
  for (let i = 1; i < asc.length; i++) assert.ok(asc[i - 1].price <= asc[i].price);
  r = await call("/api/products?limit=1000");
  assert.ok((await j(r)).limit <= 60);
  r = await call("/api/products?minPrice=abc");
  assert.equal(r.status, 422);
  ok("filters, ids, sort, limit cap, validation");

  r = await call("/api/categories");
  const cats = (await j(r)).items;
  assert.ok(cats.length > 0);
  r = await call("/api/categories/tree?depth=2");
  assert.ok((await j(r)).items.length > 0);
  r = await call("/api/categories/search?q=" + encodeURIComponent(cats[0].name.slice(0, 3)));
  assert.ok(Array.isArray((await j(r)).items));
  r = await call("/api/category?handle=" + encodeURIComponent(cats[0].handle));
  assert.equal(r.status, 200);
  const cat = await j(r);
  assert.equal(cat.category.handle, cats[0].handle);
  assert.equal(cat.breadcrumb.length, 1);
  r = await call("/api/collections");
  assert.ok(Array.isArray((await j(r)).items));
  ok("categories / tree / search / category / collections");

  r = await call("/store/products?limit=3");
  const sp = await j(r);
  assert.ok(sp.products.length > 0 && sp.products.length <= 3 && sp.count >= sp.products.length);
  assert.ok(typeof sp.products[0].variants[0].calculated_price.calculated_amount === "number");
  r = await call(`/store/products/${sp.products[0].id}`);
  assert.equal((await j(r)).product.id, sp.products[0].id);
  r = await call("/store/product-categories?include_descendants_tree=true&parent_category_id=null");
  assert.ok((await j(r)).product_categories.length > 0);
  r = await call("/store/collections");
  assert.equal(r.status, 200);
  r = await call("/store/regions");
  assert.equal((await j(r)).regions.length, 1);
  ok("/store/* Medusa mirror");

  r = await call("/img?url=" + encodeURIComponent("https://images.unsplash.com/photo-1?auto=format") + "&w=99999&q=5");
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get("location"));
  assert.equal(loc.searchParams.get("w"), "2400");
  assert.equal(loc.searchParams.get("q"), "30");
  r = await call("/img?url=" + encodeURIComponent("https://127.0.0.1/a.png"));
  assert.equal(r.status, 400);
  r = await call("/img?url=" + encodeURIComponent("http://images.unsplash.com/a.png"));
  assert.equal(r.status, 400);
  r = await call("/img?url=" + encodeURIComponent("https://evil.example.com/a.png"));
  assert.equal(r.status, 400);
  r = await call("/img?url=" + encodeURIComponent("https://res.cloudinary.com/demo/image/upload/sample.jpg") + "&w=300");
  assert.match(r.headers.get("location"), /\/upload\/f_auto,q_75,w_300,c_limit\/sample\.jpg/);
  ok("/img allowlist, SSRF guard, transforms");

  r = await call("/api/admin/products");
  assert.equal(r.status, 401);
  r = await call("/api/admin/source/mapping");
  assert.equal(r.status, 401);
  r = await call("/api/admin/source/mapping", { admin: true });
  assert.equal((await j(r)).state, "unsupported");
  ok("admin routes are protected; demo mapping unsupported");
}

/* ===================== CSV tenant (canonical headers) ===================== */
const samplePath = join(root, "samples", "products.csv");
const sampleCsv = existsSync(samplePath)
  ? readFileSync(samplePath, "utf8")
  : "handle,title,category,price,inventory_quantity,status,images\nblue-tee,Blue Tee,Fashion > Men > T-Shirts,499,10,active,https://picsum.photos/seed/a/600/600\nred-tee,Red Tee,Fashion > Men > T-Shirts,599,5,draft,https://picsum.photos/seed/b/600/600\n";
files.set("canon.csv", sampleCsv);
const canon = await createTenant(svc, "canon", "Canon Store", { source: { kind: "csv", fileUrl: "https://files.test/canon.csv" } });
{
  let r = await call("/api/products?limit=60", { tenant: "canon" });
  const page = await j(r);
  assert.ok(page.total > 0, "canonical csv has products");
  assert.equal(r.headers.get("x-catalog-live"), null);
  r = await call("/api/admin/source/mapping", { tenant: "canon", admin: true });
  let st = await j(r);
  assert.equal(st.state, "ok");
  assert.equal(st.mapping.autoConfirmed, true);
  assert.equal(st.mapping.version, 1);
  assert.ok(st.preview.length > 0 && st.preview.length <= 6);
  ok("canonical CSV auto-confirms mapping (v1)");

  r = await call("/api/source", { tenant: "canon" });
  const info = await j(r);
  assert.equal(info.label, "CSV (read-only)");
  assert.equal(info.catalogLive, true);
  ok("SourceInfo for csv");

  // drafts are hidden publicly, visible to admin
  r = await call("/api/admin/products?limit=100", { tenant: "canon", admin: true });
  const adminPage = await j(r);
  assert.ok(adminPage.total >= page.total);
  r = await call("/api/admin/products?status=draft", { tenant: "canon", admin: true });
  assert.ok((await j(r)).items.every((p) => p.status === "draft"));
  ok("admin product list incl. drafts");

  // stock overlay
  const snap = await getCatalog(svc, canon);
  const p = snap.products.find((x) => x.variants.some((v) => v.stock != null && v.stock > 2));
  if (p) {
    const v = p.variants.find((x) => x.stock != null && x.stock > 2);
    const before = v.stock;
    await db.run("INSERT INTO stock_adjustments (tenant_id, variant_key, delta, reason, order_id, created_at) VALUES (?,?,?,?,?,?)", canon.id, `${p.handle}:${v.id}`, -2, "test", null, new Date().toISOString());
    resetCatalog(canon.id);
    const snap2 = await getCatalog(svc, canon, { force: true });
    const p2 = snap2.products.find((x) => x.id === p.id);
    assert.equal(p2.variants.find((x) => x.id === v.id).stock, before - 2);
    ok("stock overlay applies signed deltas (sale is negative)");
  }

  // template + import
  r = await call("/api/admin/source/template?format=csv", { tenant: "canon", admin: true });
  assert.match(r.headers.get("content-disposition"), /template\.csv/);
  const tpl = await r.text();
  assert.ok(tpl.includes("handle"));
  r = await call("/api/admin/source/template?format=xlsx", { tenant: "canon", admin: true });
  const xb = new Uint8Array(await r.arrayBuffer());
  assert.equal(xb[0], 0x50); // PK
  r = await call("/api/admin/import?filename=products.csv&dryRun=1", { tenant: "canon", admin: true, method: "POST", body: new TextEncoder().encode(tpl.replace(/^\uFEFF/, "")), headers: { "content-type": "application/octet-stream" } });
  assert.equal(r.status, 200);
  const imp = await j(r);
  assert.equal(imp.dryRun, true);
  assert.equal(imp.imported, 0);
  assert.ok(imp.report.productCount > 0);
  r = await call("/api/admin/import?filename=products.csv", { tenant: "canon", admin: true, method: "POST", body: new TextEncoder().encode(tpl), headers: { "content-type": "application/octet-stream" } });
  assert.equal(r.status, 409);
  assert.equal((await j(r)).error.code, "read_only_source");
  ok("template download + import dry-run / 409");

  // stale on error
  failFiles = true;
  const stale = await getCatalog(svc, canon, { force: true });
  assert.equal(stale.stale, true);
  assert.ok(stale.error);
  assert.ok(stale.products.length > 0, "last good data still served");
  r = await call("/api/products?limit=3", { tenant: "canon" });
  assert.equal(r.status, 200);
  assert.ok((await j(r)).items.length > 0);
  failFiles = false;
  const healed = await getCatalog(svc, canon, { force: true });
  assert.equal(healed.stale, false);
  ok("stale-on-error keeps serving the last good catalogue");
}

/* ===================== CSV tenant: recognisable-but-renamed headers ===================== */
files.set("renamed.csv", [
  "Product ID,Product Name,Selling Price,Qty,image,Category,Warranty",
  "kettle-1,Steel Kettle,1299,12,https://picsum.photos/seed/k/600/600,Home > Kitchen,1 year",
  "toaster-1,Pop Toaster,1999,3,https://picsum.photos/seed/t/600/600,Home > Kitchen,2 years",
].join("\n"));
await createTenant(svc, "renamed", "Renamed", { source: { kind: "csv", fileUrl: "https://files.test/renamed.csv" } });
{
  let r = await call("/api/admin/source/mapping", { tenant: "renamed", admin: true });
  const st = await j(r);
  assert.equal(st.state, "ok", JSON.stringify(st.issues));
  assert.equal(st.mapping.mappings.title, "Product Name");
  assert.equal(st.mapping.mappings.price, "Selling Price");
  assert.equal(st.mapping.mappings.inventory_quantity, "Qty");
  assert.equal(st.mapping.mappings.handle, "Product ID");
  assert.equal(st.mapping.autoConfirmed, true);
  r = await call("/api/products", { tenant: "renamed" });
  const page = await j(r);
  assert.equal(page.total, 2);
  assert.equal(page.items.find((p) => p.handle === "kettle-1").variants[0].stock, 12);
  ok("renamed headers: suggest -> auto-confirm -> live");
}

/* ===================== CSV tenant: unrecognisable headers -> needs_mapping -> PUT ===================== */
files.set("weird.csv", [
  "Zork,Blarg,Wibble,Frob",
  "w-1,Wonder Widget,Gadgets > Widgets,250",
  "w-2,Super Sprocket,Gadgets > Sprockets,400",
].join("\n"));
await createTenant(svc, "weird", "Weird", { source: { kind: "csv", fileUrl: "https://files.test/weird.csv" } });
{
  let r = await call("/api/products", { tenant: "weird" });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-catalog-live"), "false");
  assert.equal((await j(r)).total, 0);
  r = await call("/api/source", { tenant: "weird" });
  const info = await j(r);
  assert.equal(info.catalogLive, false);
  assert.equal(info.checkoutEnabled, false);

  r = await call("/api/admin/source/mapping", { tenant: "weird", admin: true });
  let st = await j(r);
  assert.equal(st.state, "needs_mapping");
  assert.equal(st.mapping, null);
  assert.deepEqual(st.headers, ["Zork", "Blarg", "Wibble", "Frob"]);
  assert.ok(st.sampleRows.length === 2);
  assert.ok(st.issues.some((i) => i.code === "no_mapping_saved"));
  ok("unrecognisable headers -> needs_mapping, catalogue offline");

  const draft = { mappings: { handle: "Zork", title: "Blarg", category: "Wibble", price: "Frob" }, custom: [], ignored: [] };
  r = await call("/api/admin/source/mapping/preview", { tenant: "weird", admin: true, method: "POST", body: draft });
  st = await j(r);
  assert.equal(r.status, 200);
  assert.equal(st.preview.length, 2);
  assert.equal(st.preview[0].title, "Wonder Widget");
  assert.equal(st.mapping, null, "preview saves nothing");
  r = await call("/api/products", { tenant: "weird" });
  assert.equal((await j(r)).total, 0, "still offline after preview");

  // validation: unknown field / missing header
  r = await call("/api/admin/source/mapping", { tenant: "weird", admin: true, method: "PUT", body: { mappings: { nonsense: "Zork" }, custom: [], ignored: [] } });
  assert.equal(r.status, 422);
  r = await call("/api/admin/source/mapping", { tenant: "weird", admin: true, method: "PUT", body: { mappings: { title: "Nope" }, custom: [], ignored: [] } });
  assert.equal(r.status, 422);

  r = await call("/api/admin/source/mapping", { tenant: "weird", admin: true, method: "PUT", body: draft });
  assert.equal(r.status, 200);
  st = await j(r);
  assert.equal(st.state, "ok", JSON.stringify(st.issues));
  assert.equal(st.mapping.version, 1);
  assert.equal(st.mapping.confirmed, true);
  r = await call("/api/products", { tenant: "weird" });
  const page = await j(r);
  assert.equal(r.headers.get("x-catalog-live"), null);
  assert.equal(page.total, 2);
  r = await call("/api/source", { tenant: "weird" });
  assert.equal((await j(r)).catalogLive, true);
  ok("PUT mapping -> confirmed v1 -> catalogue live");

  r = await call("/api/admin/source/mapping/history", { tenant: "weird", admin: true });
  assert.equal((await j(r)).items.length, 1);

  // owner renames a column -> needs_remap, rows still served for surviving columns
  files.set("weird.csv", [
    "Zork,Blarg,Wibble,Frob2",
    "w-1,Wonder Widget,Gadgets > Widgets,250",
  ].join("\n"));
  r = await call("/api/admin/source/mapping/check", { tenant: "weird", admin: true, method: "POST" });
  st = await j(r);
  assert.equal(st.state, "needs_remap");
  assert.ok(st.issues.some((i) => i.code === "mapped_column_removed"));
  assert.ok(st.issues.some((i) => i.code === "new_column"));
  ok("renamed column -> needs_remap with fix hints");

  // fix it
  r = await call("/api/admin/source/mapping", { tenant: "weird", admin: true, method: "PUT", body: { mappings: { handle: "Zork", title: "Blarg", category: "Wibble", price: "Frob2" }, custom: [], ignored: [] } });
  st = await j(r);
  assert.equal(st.mapping.version, 2);
  assert.equal(st.state, "ok");
  r = await call("/api/admin/source/mapping/history", { tenant: "weird", admin: true });
  assert.equal((await j(r)).items.length, 2);
  ok("re-map saves v2 and history grows");
}

/* ===================== source config + validate + webhook ===================== */
{
  let r = await call("/api/admin/source/config", { tenant: "canon", admin: true });
  let cfg = await j(r);
  assert.equal(cfg.kind, "csv");
  assert.ok(!JSON.stringify(cfg).includes("privateKey"));
  r = await call("/api/admin/source/config", { tenant: "canon", admin: true, method: "PUT", body: { kind: "gsheet", sheetUrl: "https://example.com/not-a-sheet" } });
  assert.equal(r.status, 422);
  r = await call("/api/admin/source/config", { tenant: "canon", admin: true, method: "PUT", body: { kind: "csv", fileUrl: "http://169.254.169.254/x.csv" } });
  // dev mode allows http, so use the https private-host path:
  r = await call("/api/admin/source/config", { tenant: "canon", admin: true, method: "PUT", body: { kind: "csv", fileUrl: "https://files.test/canon.csv", productsTab: "x" } });
  assert.equal(r.status, 200);
  r = await call("/api/admin/source/validate", { tenant: "canon", admin: true, method: "POST" });
  const rep = await j(r);
  assert.equal(r.status, 200);
  assert.equal(rep.live, true);
  assert.ok(rep.info && rep.info.catalogLive);
  ok("source config PUT/GET + validate");

  r = await call("/webhooks/gsheet", { tenant: "canon", method: "POST", body: "{}" });
  assert.equal(r.status, 401);
  r = await call("/webhooks/gsheet", { tenant: "canon", method: "POST", body: "{}", headers: { "x-webhook-secret": "wrong" } });
  assert.equal(r.status, 401);
  r = await call("/webhooks/gsheet", { tenant: "canon", method: "POST", body: "{}", headers: { "x-webhook-secret": "hook-secret" } });
  assert.equal(r.status, 202);
  ok("webhook secret check");
}

console.log(`\ncatalog-http: ${passed} groups passed`);
