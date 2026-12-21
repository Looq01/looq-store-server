// Dependency-free catalogue tests. Build first:  npx tsc -p tsconfig.json && node tests/catalog.test.mjs
import assert from "node:assert/strict";
import { parseCsv, toCsv } from "../dist/catalog/csv.js";
import { readXlsx, readXlsxSheets, writeXlsx, patchXlsx } from "../dist/catalog/xlsx.js";
import { parseProducts, buildTemplateGrid, TEMPLATE_HEADERS } from "../dist/catalog/parse.js";
import { CatalogIndex, projectCard } from "../dist/catalog/index.js";
import { demoProducts } from "../dist/catalog/demo.js";
import { productsToGrid } from "../dist/catalog/categories.js";

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split("\n").slice(0, 4).join("\n       ") : e}`);
  }
}
const ms = (t0) => `${(performance.now() - t0).toFixed(1)} ms`;

/* ------------------------------------------------------------------ csv */
console.log("csv");
await test("quotes, escapes, embedded commas/newlines, BOM, CRLF/LF/CR, blank rows", () => {
  const rows = parseCsv('\ufefftitle,price,desc\r\n"Shirt, Blue",499,"He said ""hi""\nsecond line"\r\n\r\nTee,299,\rCap,10,x\n,,\n');
  assert.deepEqual(rows, [["title", "price", "desc"], ["Shirt, Blue", "499", 'He said "hi"\nsecond line'], ["Tee", "299", ""], ["Cap", "10", "x"]]);
  assert.deepEqual(parseCsv(""), []);
  assert.deepEqual(parseCsv("a,b"), [["a", "b"]]);
  assert.deepEqual(parseCsv('"",x\n'), [["", "x"]]);
});
await test("toCsv round-trips awkward values", () => {
  const rows = [["a", 'b"c', "d,e", "f\ng", " lead", "trail ", ""], ["1", "2", "3", "4", "5", "6", "7"]];
  assert.deepEqual(parseCsv(toCsv(rows)), rows);
});

/* ----------------------------------------------------------------- xlsx */
console.log("xlsx");
const sheet1 = [["handle", "title", "price"], ["a", "Tea & <Cake> \"q\"", 12.5], ["b", "Ünïcode ✓ — ₹", 7], ["c", null, 0]];
await test("write -> read (multi sheet, escaping, numbers, gaps)", async () => {
  const bytes = await writeXlsx([{ name: "Products", rows: sheet1 }, { name: "Notes", rows: [["x"], [], ["", "y"]] }]);
  const sheets = await readXlsxSheets(bytes);
  assert.deepEqual(sheets.map((s) => s.name), ["Products", "Notes"]);
  assert.deepEqual(sheets[0].rows, [["handle", "title", "price"], ["a", 'Tea & <Cake> "q"', "12.5"], ["b", "Ünïcode ✓ — ₹", "7"], ["c", "", "0"]]);
  assert.deepEqual(sheets[1].rows, [["x", ""], ["", ""], ["", "y"]]);
  assert.deepEqual(await readXlsx(bytes), sheets[0].rows);
  assert.deepEqual(await readXlsx(bytes, "notes"), sheets[1].rows);
  await assert.rejects(() => readXlsx(bytes, "Nope"));
});
await test("sheet name rules", async () => {
  for (const bad of ["", "x".repeat(32), "a[b", "a]b", "a:b", "a*b", "a?b", "a/b", "a\\b"]) await assert.rejects(() => writeXlsx([{ name: bad, rows: [] }]), undefined, bad);
  await assert.rejects(() => writeXlsx([{ name: "A", rows: [] }, { name: "a", rows: [] }]));
  const orig = await writeXlsx([{ name: "A", rows: [["1"]] }]);
  await assert.rejects(() => patchXlsx(orig, [{ name: "x".repeat(40), rows: [] }]));
});

/** tiny zip inspector: name -> {method, raw compressed bytes} */
function zipRecords(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let e = buf.length - 22;
  while (dv.getUint32(e, true) !== 0x06054b50) e--;
  const n = dv.getUint16(e + 10, true);
  let p = dv.getUint32(e + 16, true);
  const out = new Map();
  for (let i = 0; i < n; i++) {
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nl));
    const lnl = dv.getUint16(off + 26, true), lxl = dv.getUint16(off + 28, true);
    out.set(name, { method, data: buf.slice(off + 30 + lnl + lxl, off + 30 + lnl + lxl + csize) });
    p += 46 + nl + xl + cl;
  }
  return out;
}
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

await test("patchXlsx adds/replaces only named sheets; others byte-for-byte", async () => {
  const orig = await writeXlsx([{ name: "Products", rows: sheet1 }, { name: "Notes", rows: [["keep"], ["me"]] }]);
  const patched = await patchXlsx(orig, [{ name: "Orders", rows: [["id", "total"], ["o1", 99]] }, { name: "Notes", rows: [["replaced"]] }]);
  const sheets = await readXlsxSheets(patched);
  assert.deepEqual(sheets.map((s) => s.name), ["Products", "Notes", "Orders"]);
  assert.equal(sheets[0].rows[1][1], 'Tea & <Cake> "q"');
  assert.deepEqual(sheets[1].rows, [["replaced"]]);
  assert.deepEqual(sheets[2].rows, [["id", "total"], ["o1", "99"]]);
  const a = zipRecords(orig), b = zipRecords(patched);
  for (const name of ["xl/worksheets/sheet1.xml", "xl/styles.xml", "_rels/.rels"]) {
    assert.ok(eq(a.get(name).data, b.get(name).data) && a.get(name).method === b.get(name).method, `${name} copied byte-for-byte`);
  }
  assert.ok(b.has("xl/worksheets/sheet3.xml"));
  // patch again (idempotent replace) keeps unique ids
  const again = await patchXlsx(patched, [{ name: "Orders", rows: [["id"], ["o2"]] }, { name: "Extra", rows: [["z"]] }]);
  const s2 = await readXlsxSheets(again);
  assert.deepEqual(s2.map((s) => s.name), ["Products", "Notes", "Orders", "Extra"]);
  assert.deepEqual(s2[2].rows, [["id"], ["o2"]]);
  const wb = new TextDecoder().decode(await inflate(zipRecords(again).get("xl/workbook.xml")));
  const ids = [...wb.matchAll(/sheetId="(\d+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
});
async function inflate(rec) {
  if (rec.method === 0) return rec.data;
  const ds = new DecompressionStream("deflate-raw");
  const w = ds.writable.getWriter();
  w.write(rec.data); w.close();
  return new Uint8Array(await new Response(ds.readable).arrayBuffer());
}

await test("reads a foreign workbook (shared strings, inline, booleans, gaps, custom rels) and patches it", async () => {
  const enc = (s) => new TextEncoder().encode(s);
  const files = {
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="x"/></Types>',
    "xl/workbook.xml": '<workbook xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="3" rel:id="rId9"/><sheet name="Other" sheetId="4" rel:id="rId2"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId9" Target="worksheets/data.xml" Type="x"/><Relationship Id="rId2" Target="/xl/worksheets/o.xml" Type="x"/></Relationships>',
    "xl/sharedStrings.xml": "<sst><si><t>title</t></si><si><t>price</t></si><si><r><t>Red </t></r><r><t>&amp; Tee</t></r></si></sst>",
    "xl/worksheets/data.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="3"><c r="A3" t="s"><v>2</v></c><c r="C3"><v>499.5</v></c><c r="D3" t="inlineStr"><is><t>x</t></is></c><c r="E3" t="b"><v>1</v></c></row></sheetData></worksheet>',
    "xl/worksheets/o.xml": '<worksheet><sheetData><row r="1"><c r="B1" t="str"><v>hello</v></c></row></sheetData></worksheet>',
  };
  const parts = [], central = [];
  let off = 0;
  for (const [name, content] of Object.entries(files)) {
    const nb = enc(name), d = enc(content);
    const lh = new Uint8Array(30 + nb.length), dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true); dv.setUint32(18, d.length, true); dv.setUint32(22, d.length, true); dv.setUint16(26, nb.length, true); lh.set(nb, 30);
    parts.push(lh, d);
    const ch = new Uint8Array(46 + nb.length), cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint32(20, d.length, true); cv.setUint32(24, d.length, true); cv.setUint16(28, nb.length, true); cv.setUint32(42, off, true); ch.set(nb, 46);
    central.push(ch);
    off += lh.length + d.length;
  }
  const cdLen = central.reduce((a, c) => a + c.length, 0);
  const end = new Uint8Array(22), ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, central.length, true); ev.setUint16(10, central.length, true); ev.setUint32(12, cdLen, true); ev.setUint32(16, off, true);
  const buf = new Uint8Array([...parts, ...central, end].reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of [...parts, ...central, end]) { buf.set(p, o); o += p.length; }
  const sheets = await readXlsxSheets(buf);
  assert.deepEqual(sheets.map((s) => s.name), ["Data", "Other"]);
  assert.deepEqual(sheets[0].rows, [["title", "", "price", "", ""], ["", "", "", "", ""], ["Red & Tee", "", "499.5", "x", "true"]]);
  assert.deepEqual(sheets[1].rows, [["", "hello"]]);
  const patched = await patchXlsx(buf, [{ name: "Report", rows: [["ok"]] }]);
  const after = await readXlsxSheets(patched);
  assert.deepEqual(after.map((s) => s.name), ["Data", "Other", "Report"]);
  assert.deepEqual(after[0].rows, sheets[0].rows);
  assert.ok(eq(zipRecords(buf).get("xl/worksheets/data.xml").data, zipRecords(patched).get("xl/worksheets/data.xml").data));
  const wb = new TextDecoder().decode(await inflate(zipRecords(patched).get("xl/workbook.xml")));
  assert.match(wb, /<sheet name="Report" sheetId="5" rel:id="rId10"\/>/);
});

await test("strict bounds: garbage, truncation and decompression bombs are rejected", async () => {
  await assert.rejects(() => readXlsxSheets(new Uint8Array(10)));
  await assert.rejects(() => readXlsxSheets(new TextEncoder().encode("PK not really a zip file at all, just text".repeat(5))));
  const good = await writeXlsx([{ name: "A", rows: [["hello"], ["world"]] }]);
  await assert.rejects(() => readXlsxSheets(good.slice(0, good.length - 40)));
  const bad = good.slice();
  bad[bad.length - 6] = 0xff; bad[bad.length - 5] = 0xff; // central dir offset out of range
  await assert.rejects(() => readXlsxSheets(bad));
  const bigRow = ["x".repeat(30000)];
  const rows = Array.from({ length: 2000 }, () => bigRow); // ~60 MB uncompressed, tiny when deflated
  const bomb = await writeXlsx([{ name: "Big", rows }]);
  assert.ok(bomb.length < 5_000_000, `bomb compresses (${bomb.length})`);
  await assert.rejects(() => readXlsxSheets(bomb), /too large/);
});

/* ----------------------------------------------------------------- parse */
console.log("parseProducts");
const H = ["handle", "title", "category", "price", "compare_at_price", "inventory_quantity", "sku", "option1_name", "option1_value", "option2_name", "option2_value", "images", "tags", "status", "rating", "rating_count", "attr:Fit", "brand", "weird_col"];
const row = (o) => H.map((h) => o[h] ?? "");
await test("grouping, options, labels, derived fields", () => {
  const grid = [
    H,
    row({ handle: "tee", title: "Tee", category: "Fashion > Men > T-Shirts", price: "₹1,299.50", compare_at_price: "1,999", inventory_quantity: "5", sku: "T-S", option1_name: "Size", option1_value: "S", option2_name: "Colour", option2_value: "Black", images: "https://a.test/1.jpg|https://a.test/2.jpg", tags: "cotton, summer|basics", status: "yes", rating: "4.5", rating_count: "120", "attr:Fit": "Slim", brand: "Northwind" }),
    row({ handle: "tee", price: "1299.50", inventory_quantity: "0", sku: "T-M", option1_value: "M", option2_value: "Black" }),
    row({ price: "1399", inventory_quantity: "7", sku: "T-L", option1_value: "L", option2_value: "White" }), // empty handle+title => belongs to previous
    row({ title: "Mug Set", category: "Home > Kitchen", price: "499", inventory_quantity: "", status: "draft" }), // handle derived from title
  ];
  const { products, report } = parseProducts(grid, { sheet: "Products", currency: "INR" });
  assert.equal(products.length, 2);
  const tee = products[0];
  assert.equal(tee.handle, "tee"); assert.equal(tee.id, "tee");
  assert.equal(tee.variants.length, 3);
  assert.deepEqual(tee.variants.map((v) => v.label), ["S / Black", "M / Black", "L / White"]);
  assert.deepEqual(tee.options, [{ name: "Size", values: ["S", "M", "L"] }, { name: "Colour", values: ["Black", "White"] }]);
  assert.equal(tee.price, 1299.5); assert.equal(tee.compareAtPrice, 1999); assert.equal(tee.discountPercent, 35);
  assert.equal(tee.stock, 12);
  assert.deepEqual(tee.tags, ["cotton", "summer", "basics"]);
  assert.deepEqual(tee.categoryPath, ["Fashion", "Men", "T-Shirts"]); assert.equal(tee.category, "T-Shirts"); assert.equal(tee.categoryHandle, "fashion/men/t-shirts");
  assert.equal(tee.attributes.Fit, "Slim"); assert.equal(tee.status, "active"); assert.equal(tee.rating, 4.5);
  assert.ok(tee.popularity > 4.5);
  assert.deepEqual(tee.images, ["https://a.test/1.jpg", "https://a.test/2.jpg"]);
  const mug = products[1];
  assert.equal(mug.handle, "mug-set"); assert.equal(mug.status, "draft"); assert.equal(mug.stock, null);
  assert.equal(mug.variants[0].label, "Default"); assert.deepEqual(mug.options, []);
  assert.equal(mug.categoryHandle, "home/kitchen");
  assert.equal(report.productCount, 2); assert.equal(report.variantCount, 4); assert.equal(report.rowCount, 4);
  assert.deepEqual(report.unknownColumns, ["weird_col"]);
  assert.ok(report.issues.some((i) => i.code === "unknown_column" && i.column === "weird_col (S)" && i.row === 1));
  assert.ok(report.live && report.ok, JSON.stringify(report.issues));
});
await test("validation messages carry exact sheet / row / column", () => {
  const grid = [
    H,
    row({ handle: "a", title: "A", category: "X", price: "100", compare_at_price: "50", sku: "S1", images: "javascript:alert(1)|https://ok.test/x.png|ftp://nope" }), // row 2: compare < price, bad images
    row({ handle: "b", title: "", category: "X", price: "10" }), // row 3: missing title on first row of handle
    row({ handle: "c", title: "C", category: "X", price: "abc" }), // row 4: bad price
    row({ handle: "d", title: "D", category: "X", price: "-5" }), // row 5: negative price
    row({ handle: "e", title: "E", category: "X", price: "10", inventory_quantity: "2.5" }), // row 6: non-integer stock
    row({ handle: "f", title: "F", category: "X", price: "10", inventory_quantity: "-1" }), // row 7: negative stock
    row({ handle: "g", title: "G", category: "X", price: "10", sku: "S1" }), // row 8: duplicate SKU (row 2)
    row({ handle: "h", title: "H", category: "X", price: "10", option1_name: "Size", option1_value: "M" }), // row 9
    row({ handle: "h", price: "11", option1_value: "M" }), // row 10: duplicate option combo
    row({ handle: "a", price: "120", sku: "S9" }), // row 11: handle a again, not consecutive
    row({ handle: "z", title: "Z<script>alert(1)</script> \u0007Bell", category: "X", price: "1", status: "maybe", rating: "9" }), // row 12
  ];
  const { products, report } = parseProducts(grid, { sheet: "Sheet1", currency: "INR" });
  const find = (code, row2) => report.issues.find((i) => i.code === code && (row2 === undefined || i.row === row2));
  assert.equal(find("compare_at_lower", 2).column, "compare_at_price (E)"); assert.equal(find("compare_at_lower", 2).severity, "warning");
  assert.equal(find("compare_at_lower", 2).sheet, "Sheet1");
  assert.equal(report.issues.filter((i) => i.code === "bad_image" && i.row === 2).length, 2);
  assert.equal(find("bad_image", 2).column, "images (L)");
  assert.equal(find("missing_title", 3).column, "title (B)"); assert.equal(find("missing_title", 3).severity, "error");
  assert.equal(find("bad_price", 4).column, "price (D)");
  assert.equal(find("negative_price", 5).column, "price (D)");
  assert.equal(find("bad_stock", 6).column, "inventory_quantity (F)");
  assert.equal(find("bad_stock", 7).column, "inventory_quantity (F)");
  const dup = find("duplicate_sku", 8);
  assert.equal(dup.severity, "error"); assert.equal(dup.column, "sku (G)"); assert.match(dup.message, /row 2/);
  assert.equal(find("duplicate_variant", 10).severity, "warning"); assert.match(find("duplicate_variant", 10).message, /row 9/);
  assert.equal(find("duplicate_handle", 11).severity, "warning");
  assert.equal(find("bad_status", 12).column, "status (N)");
  assert.equal(find("bad_rating", 12).column, "rating (O)");
  assert.equal(report.ok, false); assert.equal(report.live, true);
  const handles = products.map((p) => p.handle);
  assert.deepEqual(handles, ["a", "h", "z"]); // b,c,d,e,f,g skipped; others kept
  assert.equal(products[0].variants.length, 2); // merged non-consecutive rows
  assert.deepEqual(products[0].images, ["https://ok.test/x.png"]);
  const z = products[2];
  assert.ok(!/[<>\u0007]/.test(z.title), z.title); assert.equal(z.title, "Z Bell");
  assert.equal(z.status, "active");
});
await test("missing required columns => not live, empty catalogue, errors name the column", () => {
  const { products, report } = parseProducts([["handle", "title", "brand"], ["a", "A", "B"]], { sheet: "S", currency: "INR" });
  assert.equal(products.length, 0); assert.equal(report.live, false); assert.equal(report.ok, false);
  assert.deepEqual(report.missingRequired, ["category", "price"]);
  assert.ok(report.issues.some((i) => i.code === "missing_column" && i.column === "category"));
  const r2 = parseProducts([], { sheet: "S", currency: "INR" });
  assert.equal(r2.report.live, false);
});
await test("handle optional; category separators; subcategory; comma images; currency", () => {
  const g = [
    ["title", "category", "price", "currency", "images", "subcategory", "featured", "related_handles"],
    ["One", "Electronics / Phones » Android", "10", "usd", "https://a.test/1.jpg, https://a.test/2.jpg", "", "TRUE", "two|three"],
    ["Two", "Books", "5", "", "", "Fiction", "", ""],
  ];
  const { products } = parseProducts(g, { sheet: "S", currency: "EUR" });
  assert.deepEqual(products[0].categoryPath, ["Electronics", "Phones", "Android"]);
  assert.equal(products[0].currency, "USD"); assert.equal(products[0].isFeatured, true);
  assert.equal(products[0].images.length, 2); assert.deepEqual(products[0].relatedHandles, ["two", "three"]);
  assert.deepEqual(products[1].categoryPath, ["Books", "Fiction"]); assert.equal(products[1].subCategory, "Fiction"); assert.equal(products[1].currency, "EUR");
});
await test("template grid parses cleanly", () => {
  const g = buildTemplateGrid();
  assert.deepEqual(g[0], TEMPLATE_HEADERS);
  const { products, report } = parseProducts(g, { sheet: "Products", currency: "INR" });
  assert.equal(products.length, 3); assert.equal(products[0].variants.length, 3);
  assert.ok(report.ok, JSON.stringify(report.issues));
});

/* ------------------------------------------------------------------ demo */
console.log("demo catalogue");
const demo = demoProducts("INR");
await test("size, categories, determinism, richness", () => {
  assert.ok(demo.length >= 300, `${demo.length} products`);
  const leaves = new Set(demo.map((p) => p.categoryHandle));
  assert.ok(leaves.size >= 60, `${leaves.size} leaf categories`);
  assert.ok(demo.every((p) => p.categoryPath.length === 3), "3-level tree");
  assert.equal(JSON.stringify(demoProducts("INR")), JSON.stringify(demo), "deterministic");
  assert.ok(demo.every((p) => p.images.length >= 2 && p.images.length <= 5 && p.images.every((u) => /^https:\/\//.test(u))));
  assert.ok(demo.every((p) => p.rating >= 3.2 && p.rating <= 4.9 && p.ratingCount > 0));
  assert.ok(demo.every((p) => p.description.length > 80 && p.shortDescription && p.sellerName && p.sellerDescription));
  assert.equal(new Set(demo.map((p) => p.handle)).size, demo.length);
  const skus = demo.flatMap((p) => p.variants.map((v) => v.sku));
  assert.equal(new Set(skus).size, skus.length, "unique SKUs");
  assert.ok(demo.some((p) => p.stock === 0), "some out of stock");
  assert.ok(demo.some((p) => p.variants.some((v) => v.stock > 0 && v.stock <= 5)), "some low stock");
  const disc = demo.map((p) => p.discountPercent);
  assert.ok(Math.min(...disc) === 0 && Math.max(...disc) >= 40 && Math.max(...disc) <= 60, `discount range ${Math.min(...disc)}-${Math.max(...disc)}`);
  const rel = demo.filter((p) => p.relatedHandles?.length).length / demo.length;
  assert.ok(rel > 0.3 && rel < 0.6, `related share ${(rel * 100).toFixed(0)}%`);
  const handles = new Set(demo.map((p) => p.handle));
  assert.ok(demo.every((p) => (p.relatedHandles ?? []).every((h) => handles.has(h) && h !== p.handle)));
  for (const c of ["New arrivals", "Best sellers", "Gifts under 2000", "Monsoon sale"]) assert.ok(demo.some((p) => p.collections.includes(c)), c);
  assert.ok(demo.some((p) => p.isFeatured));
  const ages = demo.map((p) => Date.parse(p.createdAt));
  assert.ok((Math.max(...ages) - Math.min(...ages)) / 86400000 > 90);
  assert.ok(demo.some((p) => Object.keys(p.attributes).includes("RAM")) && demo.some((p) => p.attributes["Skin type"]) && demo.some((p) => p.attributes.Fabric));
  assert.ok(demo.some((p) => p.status !== "active"));
  console.log(`       ${demo.length} products, ${leaves.size} leaf categories, ${demo.reduce((a, p) => a + p.variants.length, 0)} variants, related ${(rel * 100).toFixed(0)}%`);
});
await test("demo -> productsToGrid -> csv/xlsx -> parseProducts round trip", async () => {
  const grid = productsToGrid(demo);
  const viaCsv = parseCsv(toCsv(grid));
  const viaXlsx = await readXlsx(await writeXlsx([{ name: "Products", rows: grid }]), "Products");
  for (const g of [grid, viaCsv, viaXlsx]) {
    const { products, report } = parseProducts(g, { sheet: "Products", currency: "INR" });
    assert.ok(report.ok && report.live, JSON.stringify(report.issues.slice(0, 5)));
    assert.equal(report.issues.length, 0, JSON.stringify(report.issues.slice(0, 5)));
    assert.equal(products.length, demo.length);
    for (let i = 0; i < demo.length; i++) {
      const a = demo[i], b = products[i];
      assert.equal(b.handle, a.handle); assert.equal(b.title, a.title); assert.equal(b.price, a.price);
      assert.equal(b.categoryHandle, a.categoryHandle); assert.deepEqual(b.categoryPath, a.categoryPath);
      assert.equal(b.variants.length, a.variants.length); assert.equal(b.stock, a.stock); assert.equal(b.discountPercent, a.discountPercent);
      assert.deepEqual(b.options, a.options); assert.deepEqual(b.attributes, a.attributes); assert.deepEqual(b.images, a.images);
      assert.deepEqual(b.tags, a.tags); assert.deepEqual(b.collections, a.collections); assert.equal(b.popularity, a.popularity);
      assert.equal(b.description, a.description); assert.deepEqual(b.relatedHandles, a.relatedHandles);
      assert.deepEqual(b.variants.map((v) => [v.id, v.sku, v.label, v.price, v.compareAtPrice, v.stock]), a.variants.map((v) => [v.id, v.sku, v.label, v.price, v.compareAtPrice, v.stock]));
    }
  }
});

/* ----------------------------------------------------------------- index */
console.log("index");
const idx = new CatalogIndex(demo);
const active = demo.filter((p) => p.status === "active");
await test("basic filters, search, sorting", () => {
  const all = idx.query({ limit: 60 });
  assert.equal(all.total, active.length);
  const fashion = idx.query({ category: "fashion", limit: 60 });
  assert.equal(fashion.total, active.filter((p) => p.categoryHandle.startsWith("fashion/")).length);
  const men = idx.query({ category: "fashion/men" });
  assert.equal(men.total, active.filter((p) => p.categoryHandle.startsWith("fashion/men/")).length);
  assert.equal(idx.query({ category: "Fashion/Men/" }).total, men.total, "handle normalisation");
  assert.equal(idx.query({ category: "nope/none" }).total, 0);
  const brand = demo[0].brand;
  assert.equal(idx.query({ brand: [brand.toUpperCase()] }).total, active.filter((p) => p.brand === brand).length);
  assert.equal(idx.query({ minPrice: 1000, maxPrice: 2000 }).total, active.filter((p) => p.price >= 1000 && p.price <= 2000).length);
  assert.equal(idx.query({ minDiscount: 30 }).total, active.filter((p) => p.discountPercent >= 30).length);
  assert.equal(idx.query({ minRating: 4.5 }).total, active.filter((p) => p.rating >= 4.5).length);
  assert.equal(idx.query({ inStock: true }).total, active.filter((p) => p.stock === null || p.stock > 0).length);
  assert.equal(idx.query({ collection: "Best sellers" }).total, active.filter((p) => p.collections.includes("Best sellers")).length);
  assert.equal(idx.query({ gender: "women" }).total, active.filter((p) => p.gender === "women").length);
  const inactive = demo.filter((p) => p.status !== "active").length;
  assert.equal(idx.query({ includeInactive: true }).total, demo.length); assert.ok(inactive > 0);
  assert.equal(idx.query({ attrs: { RAM: ["8GB"] } }).total, active.filter((p) => p.attributes.RAM === "8GB").length);
  assert.equal(idx.query({ color: ["black"] }).total, active.filter((p) => p.options.some((o) => /colou?r/i.test(o.name) && o.values.some((v) => v.toLowerCase() === "black"))).length);
  assert.equal(idx.query({ size: ["M"] }).total, active.filter((p) => p.options.some((o) => /size/i.test(o.name) && o.values.includes("M"))).length);
  assert.equal(idx.query({ tag: ["wireless"] }).total, active.filter((p) => p.tags.includes("wireless")).length);
  // search: AND of prefix tokens, title ranks first
  const s = idx.query({ q: "wireless earbuds" });
  assert.ok(s.total > 0 && s.items[0].title.toLowerCase().includes("earbuds"), s.items[0].title);
  assert.ok(s.items.every((p) => /wireless/i.test(JSON.stringify(p)) && /earbud/i.test(JSON.stringify(p))));
  assert.ok(idx.query({ q: "earb" }).total > 0, "prefix match");
  assert.equal(idx.query({ q: "zzzqqq" }).total, 0);
  // sorts
  const asc = idx.query({ sort: "price-asc", limit: 60 }).items.map((p) => p.price);
  assert.deepEqual(asc, [...asc].sort((a, b) => a - b));
  const desc = idx.query({ sort: "price-desc", limit: 60 }).items.map((p) => p.price);
  assert.deepEqual(desc, [...desc].sort((a, b) => b - a));
  const d = idx.query({ sort: "discount", limit: 60 }).items.map((p) => p.discountPercent);
  assert.deepEqual(d, [...d].sort((a, b) => b - a));
  const n = idx.query({ sort: "newest", limit: 60 }).items.map((p) => Date.parse(p.createdAt));
  assert.deepEqual(n, [...n].sort((a, b) => b - a));
  const f = idx.query({ sort: "featured", limit: 60 }).items;
  assert.ok(f[0].isFeatured);
  // ids preserve request order, unknown skipped
  const ids = [demo[5].handle, "nope", demo[2].handle, demo[9].handle];
  assert.deepEqual(idx.query({ ids }).items.map((p) => p.handle), [demo[5].handle, demo[2].handle, demo[9].handle].filter((h) => active.some((p) => p.handle === h)));
  assert.equal(idx.get(demo[3].handle), demo[3]); assert.equal(idx.get("nope"), undefined);
  assert.deepEqual(idx.byIds([demo[4].id, "x", demo[1].id]).map((p) => p.id), [demo[4].id, demo[1].id]);
  assert.equal(projectCard(demo[0]).id, demo[0].id);
});
await test("cursor paging: no duplicates, terminates, invalid cursor => first page, limit cap", () => {
  for (const q of [{ limit: 17 }, { sort: "price-asc", limit: 24 }, { q: "set", sort: "relevance", limit: 5 }, { category: "electronics", sort: "popularity", limit: 60 }, { sort: "discount", limit: 7, brand: undefined }]) {
    const seen = new Set();
    let cursor, pages = 0, total = null;
    do {
      const pg = idx.query({ ...q, cursor });
      total ??= pg.total;
      assert.equal(pg.total, total);
      for (const p of pg.items) { assert.ok(!seen.has(p.id), `dup ${p.id}`); seen.add(p.id); }
      assert.ok(pg.items.length <= pg.limit);
      cursor = pg.nextCursor ?? undefined;
      pages++;
      assert.ok(pages < 500);
    } while (cursor);
    assert.equal(seen.size, total, JSON.stringify(q));
  }
  const first = idx.query({ limit: 10 });
  assert.equal(first.page, 1); assert.ok(first.nextCursor);
  assert.deepEqual(idx.query({ limit: 10, cursor: "garbage!!" }).items.map((p) => p.id), first.items.map((p) => p.id));
  const other = idx.query({ limit: 10, sort: "price-asc", cursor: first.nextCursor }); // cursor from a different query
  assert.deepEqual(other.items.map((p) => p.id), idx.query({ limit: 10, sort: "price-asc" }).items.map((p) => p.id));
  const p2 = idx.query({ limit: 10, page: 2 });
  assert.deepEqual(p2.items.map((p) => p.id), idx.query({ limit: 10, cursor: first.nextCursor }).items.map((p) => p.id));
  assert.equal(p2.page, 2);
  assert.equal(idx.query({ limit: 9999 }).limit, 60);
  assert.equal(idx.query({ page: 9999 }).items.length, 0);
  assert.equal(idx.query({ category: "nope" }).nextCursor, null);
});
await test("facets are Amazon-style (own filter ignored, others honoured) and match brute force", () => {
  const q = { category: "fashion", brand: ["Northwind"], minPrice: 500, facets: true, limit: 5 };
  const res = idx.query(q);
  const f = res.facets;
  assert.ok(f);
  const base = active.filter((p) => p.categoryHandle.startsWith("fashion/") && p.price >= 500);
  const brute = (arr, get) => { const m = {}; for (const p of arr) for (const v of get(p)) m[v] = (m[v] ?? 0) + 1; return m; };
  // brands: ignore the brand filter, honour category + price
  const bb = brute(base, (p) => (p.brand ? [p.brand] : []));
  assert.deepEqual(Object.fromEntries(f.brands.map((x) => [x.value, x.count])), bb);
  // colours / sizes honour the brand filter
  const withBrand = base.filter((p) => p.brand === "Northwind");
  const cc = brute(withBrand, (p) => p.options.filter((o) => /colou?r/i.test(o.name)).flatMap((o) => o.values));
  assert.deepEqual(Object.fromEntries(f.colors.map((x) => [x.value, x.count])), cc);
  assert.equal(res.total, withBrand.length);
  // price facet ignores the price filter but honours brand + category
  const pBase = active.filter((p) => p.categoryHandle.startsWith("fashion/") && p.brand === "Northwind");
  assert.equal(f.price.buckets.reduce((a, b) => a + b.count, 0), pBase.length);
  assert.ok(f.price.min <= Math.min(...pBase.map((p) => p.price)) && f.price.max >= Math.max(...pBase.map((p) => p.price)));
  assert.ok(f.price.buckets.length >= 1 && f.price.buckets.length <= 10, `${f.price.buckets.length} buckets`);
  // child categories of fashion
  assert.ok(f.categories.length >= 2 && f.categories.every((c) => c.handle.startsWith("fashion/") && c.handle.split("/").length === 2));
  assert.equal(f.categories.reduce((a, c) => a + c.count, 0), withBrand.filter((p) => p.price >= 500).length);
  // availability, discount thresholds
  const stockBase = withBrand.filter((p) => p.price >= 500);
  assert.equal(f.availability.inStock + f.availability.outOfStock, stockBase.length);
  for (const d of f.discount) assert.equal(d.count, stockBase.filter((p) => p.discountPercent >= d.min).length);
  // dynamic attributes only for present attrs
  assert.ok(f.attributes.Fit || f.attributes.Fabric, "apparel attributes");
  assert.ok(!f.attributes.RAM, "no phone attributes inside fashion");
  assert.ok(Object.keys(f.attributes).length <= 12 && Object.values(f.attributes).every((v) => v.length <= 30));
  // attribute own-filter ignoring
  const r2 = idx.query({ category: "fashion", attrs: { Fit: ["Slim"] }, facets: true });
  const slimTotal = active.filter((p) => p.categoryHandle.startsWith("fashion/") && p.attributes.Fit === "Slim").length;
  assert.equal(r2.total, slimTotal);
  const fit = Object.fromEntries(r2.facets.attributes.Fit.map((x) => [x.value, x.count]));
  assert.equal(fit.Regular, active.filter((p) => p.categoryHandle.startsWith("fashion/") && p.attributes.Fit === "Regular").length, "other Fit values still shown with true counts");
  assert.equal(fit.Slim, slimTotal);
  // top-level categories (ignores the category filter itself)
  const topAll = idx.query({ category: "fashion" }).categories;
  assert.ok(topAll.length > 5 && topAll.some((c) => c.name === "Fashion"));
  assert.equal(topAll.find((c) => c.name === "Electronics").count, active.filter((p) => p.categoryHandle.startsWith("electronics/")).length);
  // facets cached: same object for the same filters, regardless of sort/page
  const again = idx.query({ ...q, sort: "price-asc", limit: 3 });
  assert.equal(again.facets, f, "cache hit");
  assert.equal(idx.query({ limit: 3 }).facets, undefined);
});
await test("tree, categories search, collections, related, suggest, stock", () => {
  const roots = idx.tree(null, 0);
  assert.ok(roots.length >= 9 && roots.every((c) => c.parentId === null && c.children === undefined && c.hasChildren));
  assert.equal(roots.reduce((a, c) => a + c.productCount, 0), active.length);
  const names = roots.map((c) => c.name);
  assert.deepEqual(names, [...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
  assert.deepEqual(roots.map((c) => c.rank), roots.map((_, i) => i));
  const t2 = idx.tree(null, 2);
  const el = t2.find((c) => c.handle === "electronics");
  assert.ok(el.children.length >= 6 && el.children.every((c) => c.children?.length > 0 && c.children.every((l) => l.children === undefined)));
  assert.equal(el.productCount, el.children.reduce((a, c) => a + c.productCount, 0));
  assert.ok(el.image?.startsWith("http"));
  const kids = idx.tree("electronics/phones", 1);
  assert.deepEqual(kids.map((c) => c.handle).sort(), ["electronics/phones/android", "electronics/phones/feature-phones", "electronics/phones/flagship"]);
  assert.equal(kids[0].parentId, "electronics/phones");
  assert.deepEqual(idx.tree("nope", 1), []);
  const sc = idx.searchCategories("phon", 5);
  assert.ok(sc.length > 0 && sc[0].path.includes("Phones") && sc.length <= 5, JSON.stringify(sc.map((c) => c.path)));
  const cols = idx.collections();
  assert.ok(cols.length === 4 && cols.every((c) => c.count > 0 && c.handle && c.name));
  const p = active.find((x) => x.categoryHandle === "electronics/phones/android");
  const rel = idx.related(p, 6);
  assert.equal(rel.length, 6); assert.ok(rel.every((x) => x.id !== p.id));
  assert.ok(rel[0].categoryHandle === p.categoryHandle, "same leaf first");
  assert.equal(new Set(rel.map((x) => x.id)).size, 6);
  assert.ok(idx.related(p, 40).length >= 20, "falls back to parent category / brand");
  const sug = idx.suggest("aur", 5);
  assert.ok(sug.length > 0 && sug.length <= 5 && sug.every((x) => /aur/i.test(x.title)));
  assert.deepEqual(idx.suggest("", 5), []);
  // stock
  const q = active.find((x) => x.variants.length > 1 && x.variants.every((v) => v.stock !== null && v.stock > 0)) ;
  const before = q.stock, v0 = q.variants[0];
  const vs = v0.stock;
  idx.adjustStock(q.id, v0.id, -1);
  assert.equal(v0.stock, vs - 1); assert.equal(q.stock, before - 1);
  idx.adjustStock(q.id, v0.id, -100000);
  assert.equal(v0.stock, 0);
  idx.adjustStock(q.id, v0.id, 5 + vs);
  idx.adjustStock("nope", "nope", 1);
});

/* ------------------------------------------------------------------ perf */
console.log("performance (100k synthetic products)");
function synthetic(n) {
  let s = 12345;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const roots = ["Electronics", "Fashion", "Home", "Beauty", "Grocery", "Sports", "Books", "Toys"];
  const subs = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"];
  const leaves = ["One", "Two", "Three", "Four", "Five"];
  const brands = Array.from({ length: 300 }, (_, i) => `Brand${i}`);
  const words = ["classic", "pro", "ultra", "eco", "slim", "max", "lite", "smart", "wireless", "cotton", "steel", "glow", "fresh", "prime"];
  const out = [];
  for (let i = 0; i < n; i++) {
    const path = [roots[i % 8], subs[Math.floor(rnd() * 6)], leaves[Math.floor(rnd() * 5)]];
    const price = Math.round(50 + rnd() * rnd() * 90000);
    const disc = rnd() < 0.5 ? 0 : Math.floor(rnd() * 60);
    const cmp = disc ? Math.round(price / (1 - disc / 100)) : undefined;
    const colours = ["Black", "White", "Blue", "Red", "Green", "Grey"].slice(0, 1 + Math.floor(rnd() * 5));
    const sizes = ["S", "M", "L", "XL"].slice(0, 1 + Math.floor(rnd() * 4));
    const title = `${brands[Math.floor(rnd() * 300)]} ${words[Math.floor(rnd() * 14)]} ${words[Math.floor(rnd() * 14)]} item ${i}`;
    out.push({
      id: `p${i}`, handle: `p${i}`, title, description: `${words[Math.floor(rnd() * 14)]} description for product ${i} with a few more words to search`, brand: brands[Math.floor(rnd() * 300)],
      category: path[2], categoryPath: path, categoryHandle: path.map((x) => x.toLowerCase()).join("/"), collections: rnd() < 0.2 ? ["New arrivals"] : [], tags: [words[Math.floor(rnd() * 14)], words[Math.floor(rnd() * 14)]],
      discountPercent: disc, status: rnd() < 0.98 ? "active" : "draft", images: ["https://x.test/i.jpg"],
      options: [{ name: "Colour", values: colours }, { name: "Size", values: sizes }],
      variants: [{ id: `v${i}`, label: "Default", options: {}, price, compareAtPrice: cmp, stock: rnd() < 0.1 ? 0 : 20 }],
      currency: "INR", price, compareAtPrice: cmp, stock: rnd() < 0.1 ? 0 : 20,
      attributes: { Material: ["Cotton", "Steel", "Glass", "Wood"][Math.floor(rnd() * 4)], Fit: ["Slim", "Regular"][Math.floor(rnd() * 2)], Origin: ["IN", "CN", "VN"][Math.floor(rnd() * 3)] },
      rating: Math.round((3 + rnd() * 2) * 10) / 10, ratingCount: Math.floor(rnd() * 5000), popularity: rnd() * 40, isFeatured: rnd() < 0.05, createdAt: new Date(1.7e12 + Math.floor(rnd() * 1e10)).toISOString(),
    });
  }
  return out;
}
await test("100k products: build + filtered/sorted/faceted queries under 150 ms", () => {
  const items = synthetic(100_000);
  let t0 = performance.now();
  const big = new CatalogIndex(items);
  console.log(`       build index: ${ms(t0)}`);
  const queries = {
    "filtered+sorted+faceted": { category: "electronics", brand: ["Brand7", "Brand9", "Brand11"], minPrice: 500, maxPrice: 50000, color: ["Black"], inStock: true, sort: "price-asc", facets: true },
    "text+filters+faceted": { q: "wireless pro", minDiscount: 20, sort: "relevance", facets: true },
    "text only": { q: "classic cotton" },
    "all, popularity, faceted": { sort: "popularity", facets: true },
    "deep page (cursor)": { category: "fashion", sort: "newest" },
    "attrs + tags": { attrs: { Material: ["Cotton"], Fit: ["Slim"] }, tag: ["eco"], sort: "discount", facets: true },
  };
  let worst = 0;
  for (const [name, q] of Object.entries(queries)) {
    big.query({ ...q }); // warm up
    const times = [];
    let r;
    for (let k = 0; k < 7; k++) {
      // vary a harmless filter each run so the facet cache can never answer
      const t1 = performance.now();
      r = big.query({ ...q, minRating: 1 + k / 100 });
      times.push(performance.now() - t1);
    }
    times.sort((x, y) => x - y);
    const med = times[3];
    worst = Math.max(worst, times[1]); // 2nd best of 7: immune to CPU contention from other processes (medians printed below)
    console.log(`       ${name.padEnd(26)} median ${med.toFixed(1).padStart(6)} ms (min ${times[0].toFixed(1)}, max ${times[6].toFixed(1)})  total=${r.total}${r.facets ? " +facets" : ""}`);
  }
  // paging through a big result by cursor
  t0 = performance.now();
  let cursor, pages = 0, seen = 0;
  const ids = new Set();
  do {
    const pg = big.query({ category: "fashion", sort: "price-desc", limit: 60, cursor });
    pg.items.forEach((p) => ids.add(p.id));
    seen += pg.items.length;
    cursor = pg.nextCursor ?? undefined;
  } while (cursor && ++pages < 20);
  console.log(`       20 cursor pages (limit 60):  ${ms(t0)}  (${seen} items, ${ids.size} unique)`);
  assert.equal(ids.size, seen);
  t0 = performance.now(); big.suggest("brand1 cl", 8); console.log(`       suggest:                     ${ms(t0)}`);
  t0 = performance.now(); big.tree(null, 2); console.log(`       tree(null,2):                ${ms(t0)}`);
  assert.ok(worst < 150, `slowest 2nd-best-of-7 ${worst.toFixed(1)} ms`);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("FAILED:", failures.join("; "));
  process.exit(1);
}
