/**
 * Turns a canonical-header grid (row 0 = headers, already passed through applyMapping) into Products + a ValidationReport.
 * Pure function; never throws on bad data (bad rows become issues).
 */
import type { Product, ProductOption, SourceKind, ValidationIssue, ValidationReport, Variant } from "../contract/index.js";
import { SCHEMA_FIELDS, normalizeHeader } from "../contract/mapping.js";
import { parseMoney, percentOff, round2, slugify } from "../contract/money.js";
import { GRID_COLUMNS, parseCategory } from "./categories.js";
import { columnLetter } from "./xlsx.js";

export interface ParseOptions {
  /** Sheet / file name shown in issues. */
  sheet: string;
  /** Default currency when the row has none. */
  currency: string;
  source?: SourceKind;
}

export const REQUIRED_COLUMNS = ["title", "category", "price"] as const;
const MAX_ISSUES = 1000;
const MAX_IMAGES = 20;

/* ------------------------------------------------------------------ headers */
const KEY_BY_NORM = new Map<string, string>();
for (const f of SCHEMA_FIELDS) KEY_BY_NORM.set(normalizeHeader(f.key), f.key);
// a few legacy / Shopify spellings accepted directly
const LEGACY: Record<string, string> = {
  variantsku: "sku",
  variantprice: "price",
  variantcompareatprice: "compare_at_price",
  variantinventoryqty: "inventory_quantity",
  variantgrams: "weight_grams",
  imagesrc: "images",
  imageurl: "images",
  imageurls: "images",
  image: "images",
  bodyhtml: "description",
  vendor: "brand",
  createdat: "created_at",
  producttype: "product_type",
};
const EXTRA_KEYS = new Set(["created_at"]);

function canonicalKey(h: string): string | null {
  const t = h.trim();
  if (!t) return null;
  if (/^attr:/i.test(t)) return `attr:${t.slice(5).trim()}`;
  const n = normalizeHeader(t);
  return KEY_BY_NORM.get(n) ?? LEGACY[n] ?? null;
}

/* ---------------------------------------------------------------- sanitising */
// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\u2028\u2029\uFEFF]/g;

/** Single-line text: no control chars, no HTML, collapsed whitespace. */
function line(s: string | undefined, max = 500): string {
  return plain(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Multi-line text: HTML is flattened to plain text (the storefront never renders HTML from sheets). */
export function plain(s: string, max = 20000): string {
  let t = String(s ?? "").replace(CTRL, "");
  if (t.includes("<")) {
    t = t
      .replace(/<\s*(script|style)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
      .replace(/<\s*br\s*\/?>|<\/\s*(p|div|li|h[1-6]|tr)\s*>/gi, "\n")
      .replace(/<\s*li\b[^>]*>/gi, "• ")
      .replace(/<[^>]*>/g, "")
      .replace(/<(?=[a-zA-Z\/!?])/g, "");
  }
  t = t.replace(/&nbsp;/gi, " ").replace(/&quot;/gi, '"').replace(/&#0*39;/g, "'").replace(/&amp;/gi, "&");
  return t.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, max);
}

const splitList = (s: string): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(s ?? "").split(/[,|;\n]/)) {
    const v = line(part, 120);
    const k = v.toLowerCase();
    if (v && !seen.has(k)) {
      seen.add(k);
      out.push(v);
    }
  }
  return out;
};

/** Tolerant number: "₹1,299.50", "Rs. 499/-", "1.299,50". null = empty, NaN = not a number. */
export function parseNumber(raw: string): number | null {
  const s = String(raw ?? "").replace(/[\s\u00a0]/g, "");
  if (s === "") return null;
  const run = /\d[\d,.]*/.exec(s);
  if (!run) return NaN;
  const rest = s.replace(run[0], "");
  if (/[\d.]/.test(rest)) return NaN;
  const neg = /^[^\d.]*-/.test(s);
  let num = run[0].replace(/[.,]+$/, "");
  const hasComma = num.includes(","), hasDot = num.includes(".");
  if (hasComma && hasDot) {
    if (num.lastIndexOf(",") > num.lastIndexOf(".")) num = num.replace(/\./g, "").replace(",", ".");
    else num = num.replace(/,/g, "");
  } else if (hasComma) {
    if (/^\d{1,3}(,\d{2,3})+$/.test(num)) num = num.replace(/,/g, "");
    else if (/^\d+,\d{1,2}$/.test(num)) num = num.replace(",", ".");
    else num = num.replace(/,/g, "");
  }
  const n = Number(num);
  return Number.isFinite(n) ? (neg ? -n : n) : NaN;
}

/** Popularity score derived from rating (0-5) and rating count; shared with the demo catalogue. */
export function popularityOf(rating?: number, count?: number): number {
  return Math.round((rating ?? 3) * (1 + Math.log10(1 + (count ?? 0))) * 100) / 100;
}

const truthy = (s: string) => /^(1|true|yes|y|x|✓|✔|featured|on)$/i.test(s.trim());

function parseStatus(s: string): Product["status"] | null {
  const v = s.trim().toLowerCase();
  if (!v || /^(active|published|true|yes|y|1|live|enabled|on|visible)$/.test(v)) return "active";
  if (/^(draft|unpublished|false|no|n|0|disabled|inactive|hidden|off|private)$/.test(v)) return "draft";
  if (/^(archived|archive|deleted|discontinued)$/.test(v)) return "archived";
  return null;
}

export function validUrl(u: string): boolean {
  if (!/^https?:\/\//i.test(u) || u.length > 2000) return false;
  try {
    const x = new URL(u);
    return (x.protocol === "http:" || x.protocol === "https:") && !!x.hostname && !/\s/.test(u);
  } catch {
    return false;
  }
}

function splitImages(s: string): string[] {
  const t = String(s ?? "").replace(CTRL, "").trim();
  if (!t) return [];
  let parts: string[];
  if (t.includes("|")) parts = t.split("|");
  else if (t.includes("\n")) parts = t.split("\n");
  else if (t.includes(",") && /,\s*https?:\/\//i.test(t)) parts = t.split(/,(?=\s*https?:\/\/)/i);
  else parts = [t];
  return parts.map((x) => x.trim()).filter(Boolean);
}

/* ------------------------------------------------------------------- parser */
interface Acc {
  key: string;
  firstRow: number;
  fields: Record<string, string>;
  /** option slot -> name */
  optNames: string[];
  variants: (Variant & { _row: number })[];
  images: string[];
  currency: string;
  warnedDupHandle?: boolean;
}

export function parseProducts(grid: string[][], opts: ParseOptions): { products: Product[]; report: ValidationReport } {
  const sheet = opts.sheet;
  const issues: ValidationIssue[] = [];
  let errorCount = 0;
  let warnCount = 0;
  const add = (severity: "error" | "warning", code: string, message: string, row?: number, column?: string) => {
    if (severity === "error") errorCount++;
    else warnCount++;
    if (issues.length < MAX_ISSUES) issues.push({ severity, code, message, sheet, ...(row ? { row } : {}), ...(column ? { column } : {}) });
  };

  const headerRow = (grid[0] ?? []).map((h) => String(h ?? ""));
  const col = new Map<string, number>(); // canonical key -> column index
  const attrCols: { name: string; idx: number }[] = [];
  const unknown: string[] = [];
  headerRow.forEach((h, idx) => {
    const k = canonicalKey(h);
    if (k === null) {
      if (h.trim()) {
        unknown.push(h.trim());
        add("warning", "unknown_column", `Column "${h.trim()}" (${columnLetter(idx)}) is not recognised and will be ignored`, 1, `${h.trim()} (${columnLetter(idx)})`);
      }
      return;
    }
    if (k.startsWith("attr:")) {
      const name = k.slice(5);
      if (name && !attrCols.some((a) => a.name.toLowerCase() === name.toLowerCase())) attrCols.push({ name, idx });
      return;
    }
    if (col.has(k)) {
      add("warning", "duplicate_column", `Column "${h.trim()}" (${columnLetter(idx)}) duplicates "${k}" and is ignored`, 1, `${k} (${columnLetter(idx)})`);
      return;
    }
    col.set(k, idx);
  });
  const columnsFound = [...col.keys(), ...attrCols.map((a) => `attr:${a.name}`)];
  const missingRequired = REQUIRED_COLUMNS.filter((k) => !col.has(k)) as string[];
  const live = missingRequired.length === 0;
  for (const m of missingRequired) add("error", "missing_column", `Required column "${m}" is missing`, 1, m);

  const colRef = (key: string) => `${key} (${columnLetter(col.get(key) ?? 0)})`;
  const base = (): ValidationReport => ({
    ok: errorCount === 0,
    live,
    source: opts.source ?? "csv",
    rowCount: 0,
    productCount: 0,
    variantCount: 0,
    columnsFound,
    missingRequired,
    unknownColumns: unknown,
    issues,
  });
  if (!live || grid.length < 2) {
    if (live && grid.length < 2) add("warning", "empty", "The sheet has a header row but no products");
    const rep = base();
    rep.ok = errorCount === 0;
    return { products: [], report: rep };
  }

  const cell = (r: string[], key: string): string => {
    const i = col.get(key);
    return i === undefined ? "" : String(r[i] ?? "");
  };

  const groups = new Map<string, Acc>();
  const order: Acc[] = [];
  const skuRows = new Map<string, number>();
  let rowCount = 0;
  let lastKey = "";

  for (let ri = 1; ri < grid.length; ri++) {
    const r = grid[ri] ?? [];
    if (!r.some((c) => String(c ?? "").trim() !== "")) continue;
    rowCount++;
    const rowNo = ri + 1;

    /* --- which product does this row belong to? --- */
    const rawHandle = line(cell(r, "handle"), 200);
    const title = line(cell(r, "title"), 300);
    let key = rawHandle ? slugify(rawHandle) : "";
    let continuation = false;
    if (!key && title) key = slugify(title);
    if (!key && !title && lastKey) {
      key = lastKey;
      continuation = true;
    }
    let acc = key ? groups.get(key) : undefined;
    if (!key) {
      add("error", "missing_title", `Row ${rowNo}: title is missing (and there is no product above to attach this row to)`, rowNo, colRef("title"));
      continue;
    }
    if (acc && !continuation && key !== lastKey && !acc.warnedDupHandle) {
      acc.warnedDupHandle = true;
      add("warning", "duplicate_handle", `Row ${rowNo}: handle "${key}" already appeared in row ${acc.firstRow} but not on the rows directly above; rows were merged as variants. Keep a product's rows together`, rowNo, col.has("handle") ? colRef("handle") : colRef("title"));
    }
    const isFirst = !acc;
    if (isFirst && !title) {
      add("error", "missing_title", `Row ${rowNo}: title is missing for handle "${rawHandle}"`, rowNo, colRef("title"));
      lastKey = key;
      continue;
    }

    /* --- variant fields --- */
    let bad = false;
    const priceRaw = cell(r, "price").trim();
    const priceN = parseNumber(priceRaw);
    let price = 0;
    if (priceN === null) {
      add("error", "missing_price", `Row ${rowNo}: price is empty`, rowNo, colRef("price"));
      bad = true;
    } else if (Number.isNaN(priceN)) {
      add("error", "bad_price", `Row ${rowNo}: price "${priceRaw.slice(0, 40)}" is not a number`, rowNo, colRef("price"));
      bad = true;
    } else if (priceN < 0) {
      add("error", "negative_price", `Row ${rowNo}: price ${priceN} is negative`, rowNo, colRef("price"));
      bad = true;
    } else price = round2(priceN);

    let stock: number | null = null;
    if (col.has("inventory_quantity")) {
      const raw = cell(r, "inventory_quantity").trim();
      const n = parseNumber(raw);
      if (n === null) stock = null;
      else if (Number.isNaN(n) || n < 0 || !Number.isInteger(n)) {
        add("error", "bad_stock", `Row ${rowNo}: stock "${raw.slice(0, 40)}" must be a whole number, 0 or more (leave empty for untracked)`, rowNo, colRef("inventory_quantity"));
        bad = true;
      } else stock = n;
    }

    let sku = line(cell(r, "sku"), 100);
    if (sku) {
      const prev = skuRows.get(sku.toLowerCase());
      if (prev !== undefined) {
        add("error", "duplicate_sku", `Row ${rowNo}: SKU "${sku}" is already used in row ${prev}`, rowNo, colRef("sku"));
        bad = true;
      }
    }
    if (bad) {
      lastKey = key;
      continue;
    }

    let compareAt: number | undefined;
    if (col.has("compare_at_price")) {
      const raw = cell(r, "compare_at_price").trim();
      const n = parseNumber(raw);
      if (n === null) compareAt = undefined;
      else if (Number.isNaN(n) || n < 0) add("warning", "bad_compare_at", `Row ${rowNo}: compare-at price "${raw.slice(0, 40)}" is not valid and is ignored`, rowNo, colRef("compare_at_price"));
      else if (n < price) add("warning", "compare_at_lower", `Row ${rowNo}: compare-at price ${n} is lower than the price ${price}; no discount shown`, rowNo, colRef("compare_at_price"));
      else if (n > price) compareAt = round2(n);
    }

    let weight: number | undefined;
    if (col.has("weight_grams")) {
      const raw = cell(r, "weight_grams").trim();
      const n = parseNumber(raw);
      if (n !== null) {
        if (Number.isNaN(n) || n < 0) add("warning", "bad_weight", `Row ${rowNo}: weight "${raw.slice(0, 40)}" is not valid and is ignored`, rowNo, colRef("weight_grams"));
        else weight = Math.round(n);
      }
    }

    let vImage: string | undefined;
    const vImgRaw = cell(r, "variant_image").trim();
    if (vImgRaw) {
      if (validUrl(vImgRaw)) vImage = vImgRaw;
      else add("warning", "bad_image", `Row ${rowNo}: variant image "${vImgRaw.slice(0, 60)}" is not a valid http(s) URL and is ignored`, rowNo, colRef("variant_image"));
    }

    /* --- create / extend the group --- */
    if (!acc) {
      acc = { key, firstRow: rowNo, fields: {}, optNames: [], variants: [], images: [], currency: "" };
      groups.set(key, acc);
      order.push(acc);
    }
    lastKey = key;
    if (sku) skuRows.set(sku.toLowerCase(), rowNo);

    // product-level fields: first non-empty value in the group wins
    for (const f of SCHEMA_FIELDS) {
      if (f.level !== "product" || f.key === "handle" || f.key === "images") continue;
      if (!col.has(f.key)) continue;
      if (!acc.fields[f.key]?.trim()) {
        const v = cell(r, f.key);
        if (v.trim()) acc.fields[f.key] = v;
      }
    }
    if (col.has("created_at") && !acc.fields.created_at) acc.fields.created_at = cell(r, "created_at");
    for (const a of attrCols) {
      const k = `attr:${a.name}`;
      if (!acc.fields[k]?.trim()) {
        const v = String(r[a.idx] ?? "");
        if (v.trim()) acc.fields[k] = v;
      }
    }
    if (!acc.fields.title) acc.fields.title = title;
    if (!acc.fields.handle && rawHandle) acc.fields.handle = rawHandle;
    if (col.has("images") && acc.images.length === 0) {
      const raw = cell(r, "images");
      for (const u of splitImages(raw)) {
        if (validUrl(u)) {
          if (!acc.images.includes(u) && acc.images.length < MAX_IMAGES) acc.images.push(u);
        } else add("warning", "bad_image", `Row ${rowNo}: image "${u.slice(0, 60)}" is not a valid http(s) URL and is ignored`, rowNo, colRef("images"));
      }
    }
    const cur = line(cell(r, "currency"), 8).toUpperCase();
    if (!acc.currency) acc.currency = /^[A-Z]{3}$/.test(cur) ? cur : "";

    // options
    const optionsMap: Record<string, string> = {};
    const labelParts: string[] = [];
    const defaults = ["Size", "Colour", "Option 3"];
    for (let k = 0; k < 3; k++) {
      const val = line(cell(r, `option${k + 1}_value`), 120);
      if (!val) continue;
      let name = line(cell(r, `option${k + 1}_name`), 60);
      if (!name) name = acc.optNames[k] || defaults[k];
      if (!acc.optNames[k]) acc.optNames[k] = name;
      else if (acc.optNames[k].toLowerCase() !== name.toLowerCase() && cell(r, `option${k + 1}_name`).trim())
        add("warning", "option_name_mismatch", `Row ${rowNo}: option ${k + 1} is called "${name}" here but "${acc.optNames[k]}" earlier in this product; using "${acc.optNames[k]}"`, rowNo, colRef(`option${k + 1}_name`));
      optionsMap[acc.optNames[k]] = val;
      labelParts.push(val);
    }
    const label = labelParts.length ? labelParts.join(" / ") : "Default";
    const sig = label.toLowerCase();
    const dupIdx = acc.variants.findIndex((v) => v.label.toLowerCase() === sig);
    if (dupIdx >= 0)
      add("warning", "duplicate_variant", `Row ${rowNo}: option combination "${label}" is repeated in this product (also row ${acc.variants[dupIdx]._row})`, rowNo, colRef(col.has("option1_value") ? "option1_value" : "price"));
    let vid = `${acc.key}--${slugify(label) || "default"}`;
    if (acc.variants.some((v) => v.id === vid)) vid += `-${acc.variants.length + 1}`;

    const v: Variant & { _row: number } = { id: vid, label, options: optionsMap, price, stock, _row: rowNo };
    if (sku) v.sku = sku;
    if (compareAt !== undefined) v.compareAtPrice = compareAt;
    if (weight !== undefined) v.weightGrams = weight;
    if (vImage) v.image = vImage;
    acc.variants.push(v);
  }

  /* --- build products --- */
  const products: Product[] = [];
  let variantCount = 0;
  order.forEach((acc) => {
    if (!acc.variants.length) return;
    const f = acc.fields;
    const variants = acc.variants.map(({ _row, ...v }) => (void _row, v as Variant));

    // options
    const options: ProductOption[] = [];
    acc.optNames.forEach((name) => {
      if (!name) return;
      const values: string[] = [];
      for (const v of variants) {
        const val = v.options[name];
        if (val && !values.includes(val)) values.push(val);
      }
      if (values.length) options.push({ name, values });
    });

    // category
    const catRaw = line(f.category ?? "", 300);
    let ref = parseCategory(catRaw);
    const sub = line(f.subcategory ?? "", 120);
    if (ref.path.length === 1 && sub) ref = parseCategory(`${ref.path[0]} > ${sub}`);
    if (!ref.path.length) {
      add("warning", "missing_category", `Row ${acc.firstRow}: category is empty; filed under "Uncategorized"`, acc.firstRow, colRef("category"));
      ref = parseCategory("Uncategorized");
    }
    if (!ref.handle) ref = parseCategory("Uncategorized");

    // status
    let status = parseStatus(f.status ?? "");
    if (status === null) {
      add("warning", "bad_status", `Row ${acc.firstRow}: status "${(f.status ?? "").slice(0, 30)}" is not active/draft/archived; treated as active`, acc.firstRow, colRef("status"));
      status = "active";
    }

    // rating
    let rating: number | undefined;
    if (f.rating?.trim()) {
      const n = parseNumber(f.rating);
      if (n === null || Number.isNaN(n) || n < 0 || n > 5) add("warning", "bad_rating", `Row ${acc.firstRow}: rating "${f.rating.slice(0, 20)}" must be between 0 and 5 and is ignored`, acc.firstRow, colRef("rating"));
      else rating = Math.round(n * 10) / 10;
    }
    let ratingCount: number | undefined;
    if (f.rating_count?.trim()) {
      const n = parseNumber(f.rating_count);
      if (n === null || Number.isNaN(n) || n < 0) add("warning", "bad_rating_count", `Row ${acc.firstRow}: rating count "${f.rating_count.slice(0, 20)}" is not valid and is ignored`, acc.firstRow, colRef("rating_count"));
      else ratingCount = Math.round(n);
    }
    const popularity = rating !== undefined || ratingCount !== undefined ? popularityOf(rating, ratingCount) : undefined;

    // derived price
    let cheapest = variants[0];
    for (const v of variants) if (v.price < cheapest.price) cheapest = v;
    const stockUnknown = variants.some((v) => v.stock === null);
    const stock = stockUnknown ? null : variants.reduce((a, v) => a + (v.stock ?? 0), 0);

    let images = acc.images;
    if (!images.length) images = variants.map((v) => v.image).filter((x): x is string => !!x).filter((x, i, a) => a.indexOf(x) === i).slice(0, MAX_IMAGES);

    const attributes: Record<string, string> = {};
    for (const a of attrCols) {
      const val = line(f[`attr:${a.name}`] ?? "", 300);
      if (val) attributes[line(a.name, 60)] = val;
    }

    let createdAt: string | undefined;
    if (f.created_at?.trim()) {
      const t = Date.parse(f.created_at.trim());
      if (Number.isFinite(t)) createdAt = new Date(t).toISOString();
    }

    const p: Product = {
      id: acc.key,
      handle: acc.key,
      title: line(f.title, 300),
      category: ref.name,
      categoryPath: ref.path,
      categoryHandle: ref.handle,
      collections: splitList(f.collection ?? ""),
      discountPercent: percentOff(cheapest.price, cheapest.compareAtPrice),
      tags: splitList(f.tags ?? ""),
      status,
      images,
      options,
      variants,
      currency: acc.currency || (/^[A-Z]{3}$/.test(opts.currency) ? opts.currency : "INR"),
      price: cheapest.price,
      stock,
      attributes,
    };
    if (cheapest.compareAtPrice) p.compareAtPrice = cheapest.compareAtPrice;
    const set = <K extends keyof Product>(k: K, v: Product[K] | undefined | "") => {
      if (v !== undefined && v !== "") p[k] = v as Product[K];
    };
    set("description", plain(f.description ?? ""));
    set("subtitle", line(f.subtitle, 200));
    set("shortDescription", line(f.short_description, 400));
    set("brand", line(f.brand, 120));
    set("sellerName", line(f.seller_name, 120));
    set("sellerDescription", plain(f.seller_description ?? "", 2000));
    set("originCountry", line(f.origin_country, 80));
    set("productType", line(f.product_type, 120));
    set("gender", line(f.gender, 40));
    set("material", line(f.material, 300));
    set("care", line(f.care, 500));
    set("seoTitle", line(f.seo_title, 160));
    set("seoDescription", line(f.seo_description, 320));
    if (sub || ref.path.length >= 2) p.subCategory = sub || ref.path[1];
    const related = splitList(f.related_handles ?? "").map((h) => slugify(h)).filter(Boolean);
    if (related.length) p.relatedHandles = [...new Set(related)].filter((h) => h !== acc.key);
    if (rating !== undefined) p.rating = rating;
    if (ratingCount !== undefined) p.ratingCount = ratingCount;
    if (popularity !== undefined) p.popularity = popularity;
    if (f.featured && truthy(f.featured)) p.isFeatured = true;
    if (createdAt) p.createdAt = createdAt;
    products.push(p);
    variantCount += variants.length;
  });

  const report = base();
  report.rowCount = rowCount;
  report.productCount = products.length;
  report.variantCount = variantCount;
  report.ok = errorCount === 0;
  if (errorCount + warnCount > issues.length)
    issues.push({ severity: "warning", code: "too_many_issues", message: `${errorCount + warnCount - issues.length} more issues not shown`, sheet });
  return { products, report };
}

/* ----------------------------------------------------------------- template */
export const TEMPLATE_HEADERS: string[] = [...GRID_COLUMNS, "attr:Fit", "attr:Colour family", "attr:Warranty"];

export function buildTemplateGrid(): string[][] {
  const row = (rec: Record<string, string>): string[] => TEMPLATE_HEADERS.map((h) => rec[h] ?? "");
  const tee = {
    handle: "classic-cotton-tee",
    title: "Classic Cotton Tee",
    subtitle: "Soft, breathable everyday crew neck",
    category: "Fashion > Men > T-Shirts",
    brand: "Northwind",
    currency: "INR",
    option1_name: "Size",
    option2_name: "Colour",
    images: "https://images.unsplash.com/photo-1521572163474-6864f9cf17ab?auto=format&fit=crop&w=900&q=70|https://images.unsplash.com/photo-1583743814966-8936f5b7be1a?auto=format&fit=crop&w=900&q=70",
    short_description: "180 GSM combed cotton, relaxed fit.",
    description: "A wardrobe staple cut from 180 GSM combed cotton. Pre-shrunk, bio-washed and finished with a ribbed collar that keeps its shape.",
    tags: "cotton,basics,summer",
    collection: "Best sellers",
    status: "active",
    featured: "yes",
    gender: "men",
    material: "100% combed cotton",
    care: "Machine wash cold, tumble dry low",
    origin_country: "India",
    seller_name: "Northwind Apparel",
    rating: "4.4",
    rating_count: "218",
    related_handles: "slim-fit-denim-jeans",
    "attr:Fit": "Regular",
    "attr:Colour family": "Neutrals",
  };
  const earbuds = {
    handle: "pulse-anc-earbuds",
    title: "Pulse ANC Wireless Earbuds",
    category: "Electronics > Audio > Earbuds",
    brand: "Aurion",
    price: "3499",
    compare_at_price: "5999",
    currency: "INR",
    sku: "AUR-PULSE-BLK",
    inventory_quantity: "40",
    images: "https://images.unsplash.com/photo-1590658268037-6bf12165a8df?auto=format&fit=crop&w=900&q=70",
    short_description: "Active noise cancelling, 32 h battery.",
    description: "Hybrid ANC, 10 mm drivers and a 32-hour battery with the case. IPX5 sweat resistance and multipoint Bluetooth 5.3.",
    tags: "earbuds,anc,bluetooth",
    collection: "New arrivals",
    status: "active",
    origin_country: "China",
    seller_name: "Aurion Official",
    rating: "4.2",
    rating_count: "1534",
    weight_grams: "52",
    "attr:Warranty": "12 months",
  };
  const serum = {
    handle: "vitamin-c-face-serum",
    title: "Vitamin C Face Serum",
    category: "Beauty > Skincare > Serums",
    brand: "Glowform",
    price: "649",
    compare_at_price: "799",
    currency: "INR",
    sku: "GF-VC-30",
    inventory_quantity: "",
    images: "https://images.unsplash.com/photo-1620916566398-39f1143ab7be?auto=format&fit=crop&w=900&q=70",
    short_description: "10% vitamin C + hyaluronic acid, 30 ml.",
    description: "A lightweight brightening serum with 10% stabilised vitamin C. Use in the morning under sunscreen.",
    tags: "serum,brightening",
    status: "draft",
    care: "Apply 3-4 drops to clean skin. Patch test first.",
    rating: "4.6",
    rating_count: "87",
  };
  const variantRows: Record<string, string>[] = [
    { ...tee, price: "599", compare_at_price: "799", sku: "NW-TEE-S-WHT", inventory_quantity: "25", option1_value: "S", option2_name: "Colour", option2_value: "White", variant_image: "https://images.unsplash.com/photo-1521572163474-6864f9cf17ab?auto=format&fit=crop&w=900&q=70" },
    { handle: tee.handle, price: "599", compare_at_price: "799", sku: "NW-TEE-M-WHT", inventory_quantity: "12", option1_value: "M", option2_value: "White" },
    { handle: tee.handle, price: "649", compare_at_price: "799", sku: "NW-TEE-L-BLK", inventory_quantity: "0", option1_value: "L", option2_value: "Black" },
  ];
  return [TEMPLATE_HEADERS, ...variantRows.map(row), row(earbuds), row(serum)];
}
