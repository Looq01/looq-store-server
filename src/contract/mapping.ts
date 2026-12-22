/**
 * Column mapping: lets store owners keep THEIR column names. Pure functions (no I/O) shared by the server and admin UI.
 * Canonical keys follow Medusa v2 product/variant naming where one exists (handle, title, subtitle, description,
 * images, status, collection, type, material, origin_country, weight, sku, barcode, inventory_quantity, option
 * names/values, price/currency) plus store extras (brand, seller*, rating, seo_*, related_handles, attr:*).
 */

export type SchemaFieldKind = "text" | "number" | "list" | "url" | "enum" | "flag";
export interface SchemaField {
  key: string;
  label: string;
  required: boolean;
  level: "product" | "variant";
  kind: SchemaFieldKind;
  hint: string;
  /** Normalised synonyms (see normalizeHeader). The canonical key itself always matches. */
  synonyms: string[];
}

const f = (key: string, label: string, level: SchemaField["level"], kind: SchemaFieldKind, required: boolean, hint: string, synonyms: string[]): SchemaField =>
  ({ key, label, level, kind, required, hint, synonyms });

export const SCHEMA_FIELDS: SchemaField[] = [
  f("handle", "Product ID", "product", "text", true, "A code that is different for every product, like an item code. Rows with the same ID are sizes or colours of one product", ["handle", "slug", "productid", "productcode", "itemid", "id", "urlkey", "permalink", "externalid"]),
  f("title", "Title", "product", "text", true, "Product name", ["title", "name", "productname", "producttitle", "itemname", "product"]),
  f("category", "Category", "product", "list", true, "Category or path like Electronics > Phones > Android", ["category", "categories", "categorypath", "department", "productcategory", "type", "categoryname", "cat"]),
  f("price", "Price", "variant", "number", true, "Selling price of the variant", ["price", "sellingprice", "saleprice", "variantprice", "amount", "offerprice", "cost", "rate", "unitprice", "priceinr", "priceusd"]),
  f("subtitle", "Subtitle", "product", "text", false, "Short tagline", ["subtitle", "tagline", "subheading"]),
  f("short_description", "Short description", "product", "text", false, "One-line summary", ["shortdescription", "summary", "shortdesc", "highlights", "blurb", "excerpt"]),
  f("description", "Long description", "product", "text", false, "Full product description", ["description", "longdescription", "details", "productdescription", "desc", "about", "body", "bodyhtml", "content", "overview"]),
  f("brand", "Brand", "product", "text", false, "Brand / manufacturer", ["brand", "brandname", "manufacturer", "make", "vendor", "label"]),
  f("seller_name", "Seller name", "product", "text", false, "Who sells it", ["sellername", "seller", "soldby", "merchant", "supplier", "shopname"]),
  f("seller_description", "Seller description", "product", "text", false, "About the seller", ["sellerdescription", "aboutseller", "sellerinfo", "merchantdescription", "sellerdetails"]),
  f("subcategory", "Sub-category", "product", "text", false, "Optional second level if not using a path", ["subcategory", "subcat", "subtype", "subcategoryname"]),
  f("product_type", "Product type", "product", "text", false, "Type of product, e.g. Kurta", ["producttype", "kind", "itemtype", "typeofproduct"]),
  f("collection", "Collection", "product", "list", false, "Collection(s), comma separated", ["collection", "collections", "range", "series", "line", "group"]),
  f("tags", "Tags", "product", "list", false, "Comma separated tags", ["tags", "tag", "keywords", "labels"]),
  f("status", "Status", "product", "enum", false, "active, draft or archived", ["status", "state", "published", "visibility", "active", "isactive", "enabled"]),
  f("images", "Images", "product", "list", false, "Links to photos. For more than one, separate them with |", ["images", "imageurl", "image", "img", "photo", "photos", "picture", "pictures", "imagelink", "imagesrc", "thumbnail", "imageurls", "imagelinks", "mainimage", "image1"]),
  f("gender", "Audience", "product", "text", false, "e.g. men, women, kids, unisex", ["gender", "audience", "targetgroup", "sex"]),
  f("material", "Material", "product", "text", false, "Material / composition", ["material", "materials", "fabric", "composition"]),
  f("care", "Care / usage", "product", "text", false, "Care or usage instructions", ["care", "careinstructions", "washcare", "howtouse", "usage"]),
  f("origin_country", "Country of origin", "product", "text", false, "Country name or code, e.g. India", ["origincountry", "countryoforigin", "origin", "madein"]),
  f("featured", "Featured", "product", "flag", false, "yes/no", ["featured", "isfeatured", "highlight", "bestseller"]),
  f("rating", "Rating (0-5)", "product", "number", false, "Average rating", ["rating", "avgrating", "averagerating", "stars", "score"]),
  f("rating_count", "Rating count", "product", "number", false, "Number of ratings", ["ratingcount", "reviews", "reviewcount", "numreviews", "ratings", "votes"]),
  f("related_handles", "Goes well with", "product", "list", false, "Product IDs of items that pair with this one, separated by |", ["relatedhandles", "goeswellwith", "pairswith", "relatedproducts", "crosssell", "upsell", "complementary", "accessories"]),
  f("seo_title", "Title on Google", "product", "text", false, "Leave empty to use the product name", ["seotitle", "metatitle", "pagetitle"]),
  f("seo_description", "Description on Google", "product", "text", false, "Shown under the title in search results", ["seodescription", "metadescription"]),
  f("sku", "Stock code (SKU)", "variant", "text", false, "Different for every size or colour", ["sku", "variantsku", "code", "itemcode", "stockcode", "articlenumber", "partnumber", "mpn"]),
  f("barcode", "Barcode (EAN/UPC)", "variant", "text", false, "", ["barcode", "ean", "upc", "gtin", "isbn"]),
  f("compare_at_price", "Compare-at / MRP", "variant", "number", false, "Original price shown struck through", ["compareatprice", "mrp", "listprice", "originalprice", "regularprice", "msrp", "wasprice", "oldprice", "maxretailprice"]),
  f("currency", "Currency", "variant", "text", false, "Like INR or USD", ["currency", "currencycode"]),
  f("inventory_quantity", "Stock quantity", "variant", "number", false, "How many you have. Leave empty if you don't count stock", ["inventoryquantity", "stock", "qty", "quantity", "inventory", "onhand", "available", "stockqty", "unitsinstock", "stocklevel"]),
  f("weight_grams", "Weight (grams)", "variant", "number", false, "", ["weightgrams", "weight", "weightg", "grams"]),
  f("variant_image", "Variant image", "variant", "url", false, "", ["variantimage", "variantimageurl"]),
  f("option1_name", "Option 1 name", "variant", "text", false, "e.g. Size, Colour, Storage", ["option1name", "option1"]),
  f("option1_value", "Option 1 value", "variant", "text", false, "", ["option1value", "variantoption1", "size", "option1val"]),
  f("option2_name", "Option 2 name", "variant", "text", false, "", ["option2name"]),
  f("option2_value", "Option 2 value", "variant", "text", false, "", ["option2value", "colour", "color", "option2val", "variantoption2"]),
  f("option3_name", "Option 3 name", "variant", "text", false, "", ["option3name"]),
  f("option3_value", "Option 3 value", "variant", "text", false, "", ["option3value", "option3val", "variantoption3"]),
];

export const SCHEMA_BY_KEY: Record<string, SchemaField> = Object.fromEntries(SCHEMA_FIELDS.map((x) => [x.key, x]));
export const REQUIRED_KEYS = SCHEMA_FIELDS.filter((x) => x.required).map((x) => x.key);

/** lowercase, strip everything except letters/digits: "Image URL" -> "imageurl", "image_url" -> "imageurl". */
export function normalizeHeader(h: string): string {
  return String(h ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export interface ColumnMap {
  /** Increments on every save. */
  version: number;
  updatedAt: string;
  /** schema key -> exact sheet header (null/absent when unmapped). */
  mappings: Record<string, string | null>;
  /** Sheet headers deliberately kept as custom attributes (become attr:<header>). */
  custom: string[];
  /** Sheet headers deliberately ignored. */
  ignored: string[];
  /** Header row when saved, to detect added/removed columns later. */
  sheetHeaders: string[];
  /** Owner confirmed it, or it was auto-confirmed (all required fields mapped with high confidence). */
  confirmed: boolean;
  autoConfirmed?: boolean;
}

export interface MappingSuggestion {
  field: string;
  header: string | null;
  confidence: number; // 0..1
  level: "exact" | "high" | "medium" | "low" | "none";
  samples: string[];
  alternatives: { header: string; confidence: number }[];
}

export interface MappingSuggestionResult {
  suggestions: MappingSuggestion[];
  unusedHeaders: string[];
  missingRequired: string[];
  /** every required field mapped with confidence >= 0.85 */
  autoConfirmable: boolean;
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  if (s.length === 1) out.add(s);
  return out;
}
/** Dice coefficient on bigrams (0..1). */
export function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams(a), B = bigrams(b);
  let inter = 0;
  A.forEach((g) => B.has(g) && inter++);
  return (2 * inter) / (A.size + B.size);
}

export function scoreHeader(header: string, field: SchemaField): number {
  const n = normalizeHeader(header);
  if (!n) return 0;
  if (n === normalizeHeader(field.key)) return 1;
  if (field.synonyms.includes(n)) return 0.93;
  let best = 0;
  for (const syn of field.synonyms) {
    if (syn.length >= 4 && n.length >= 4 && (n.includes(syn) || syn.includes(n))) best = Math.max(best, 0.72);
    best = Math.max(best, similarity(n, syn) * 0.85);
  }
  return Math.min(best, 0.89);
}

const round = (n: number) => Math.round(n * 100) / 100;
const levelOf = (c: number): MappingSuggestion["level"] => (c >= 0.999 ? "exact" : c >= 0.85 ? "high" : c >= 0.6 ? "medium" : c > 0 ? "low" : "none");

/** Suggest a mapping for a sheet's headers (greedy by descending score; each header is used once). */
export function suggestMapping(headers: string[], rows: string[][] = []): MappingSuggestionResult {
  const clean = headers.map((h) => String(h ?? "").trim());
  const candidates: { field: SchemaField; hi: number; score: number }[] = [];
  SCHEMA_FIELDS.forEach((field) =>
    clean.forEach((h, hi) => {
      if (!h || /^attr:/i.test(h)) return;
      let score = scoreHeader(h, field);
      if (score > 0 && rows.length) {
        const col = rows.map((r) => String(r[hi] ?? "").trim()).filter(Boolean);
        if (col.length) {
          const urls = col.filter((v) => /^https?:\/\//i.test(v)).length / col.length;
          const nums = col.filter((v) => /^\D{0,3}[\d,]+(\.\d+)?$/.test(v)).length / col.length;
          if (field.key === "images" && urls > 0.6) score = Math.min(1, score + 0.1);
          if (field.key === "images" && urls < 0.2 && score < 0.99) score *= 0.6;
          if ((field.key === "price" || field.key === "compare_at_price" || field.key === "inventory_quantity") && nums < 0.5 && score < 0.99) score *= 0.5;
        }
      }
      if (score >= 0.45) candidates.push({ field, hi, score });
    })
  );
  candidates.sort((a, b) => b.score - a.score || (a.field.required === b.field.required ? 0 : a.field.required ? -1 : 1));
  const fieldTaken = new Map<string, { hi: number; score: number }>();
  const headerTaken = new Set<number>();
  for (const c of candidates) {
    if (fieldTaken.has(c.field.key) || headerTaken.has(c.hi)) continue;
    fieldTaken.set(c.field.key, { hi: c.hi, score: c.score });
    headerTaken.add(c.hi);
  }
  const suggestions: MappingSuggestion[] = SCHEMA_FIELDS.map((field) => {
    const hit = fieldTaken.get(field.key);
    const alts = candidates
      .filter((c) => c.field.key === field.key && (!hit || c.hi !== hit.hi))
      .slice(0, 3)
      .map((c) => ({ header: clean[c.hi], confidence: round(c.score) }));
    return {
      field: field.key,
      header: hit ? clean[hit.hi] : null,
      confidence: hit ? round(hit.score) : 0,
      level: hit ? levelOf(hit.score) : "none",
      samples: hit ? rows.map((r) => String(r[hit.hi] ?? "").trim()).filter(Boolean).slice(0, 3) : [],
      alternatives: alts,
    };
  });
  const unusedHeaders = clean.filter((h, i) => h && !headerTaken.has(i) && !/^attr:/i.test(h));
  const missingRequired = suggestions.filter((s) => SCHEMA_BY_KEY[s.field].required && !s.header).map((s) => s.field);
  const autoConfirmable = missingRequired.length === 0 && suggestions.filter((s) => SCHEMA_BY_KEY[s.field].required).every((s) => s.confidence >= 0.85);
  return { suggestions, unusedHeaders, missingRequired, autoConfirmable };
}

/** Build a ColumnMap from suggestions (what "Confirm suggestions" saves). */
export function mapFromSuggestions(headers: string[], res: MappingSuggestionResult, prev?: ColumnMap | null, opts: { custom?: string[]; confirmed?: boolean; auto?: boolean } = {}): ColumnMap {
  const mappings: Record<string, string | null> = {};
  res.suggestions.forEach((s) => (mappings[s.field] = s.header));
  return {
    version: (prev?.version ?? 0) + 1,
    updatedAt: new Date().toISOString(),
    mappings,
    custom: opts.custom ?? res.unusedHeaders,
    ignored: [],
    sheetHeaders: headers.map((h) => String(h ?? "").trim()),
    confirmed: opts.confirmed ?? false,
    autoConfirmed: opts.auto,
  };
}

/**
 * Rewrite a raw grid (row 0 = headers) into canonical headers using the map. Unmapped/ignored columns are dropped;
 * `custom` headers become `attr:<header>`; headers already starting with `attr:` are kept.
 * Row positions are preserved so validation can still say "row 14".
 */
export function applyMapping(grid: string[][], map: ColumnMap): string[][] {
  if (!grid.length) return grid;
  const headers = grid[0].map((h) => String(h ?? "").trim());
  const pick: { out: string; idx: number }[] = [];
  const used = new Set<number>();
  for (const [key, header] of Object.entries(map.mappings)) {
    if (!header) continue;
    const idx = headers.indexOf(header);
    if (idx >= 0 && !used.has(idx)) { pick.push({ out: key, idx }); used.add(idx); }
  }
  headers.forEach((h, idx) => {
    if (used.has(idx) || !h) return;
    if (/^attr:/i.test(h)) pick.push({ out: h, idx });
    else if (map.custom.includes(h)) pick.push({ out: `attr:${h}`, idx });
  });
  return grid.map((row, r) => (r === 0 ? pick.map((p) => p.out) : pick.map((p) => String(row[p.idx] ?? ""))));
}

export type MappingIssueCode = "required_unmapped" | "mapped_column_removed" | "new_column" | "low_confidence" | "no_mapping_saved" | "row_issue";
export interface MappingIssue {
  code: MappingIssueCode;
  severity: "error" | "warning" | "info";
  message: string;
  /** What the one-click "fix" button does in the UI. */
  fix?: { action: "map_field" | "keep_as_attribute" | "ignore_column" | "open_rows"; field?: string; header?: string; rows?: number[] };
}

/** Compare a saved map with the current sheet headers (call on every refresh). */
export function diffMapping(map: ColumnMap, headers: string[]): MappingIssue[] {
  const issues: MappingIssue[] = [];
  const cur = new Set(headers.map((h) => String(h ?? "").trim()).filter(Boolean));
  for (const [key, header] of Object.entries(map.mappings)) {
    const fld = SCHEMA_BY_KEY[key];
    if (header && !cur.has(header)) {
      issues.push({ code: "mapped_column_removed", severity: fld?.required ? "error" : "warning", message: `Mapped column '${header}' (for ${fld?.label ?? key}) was removed or renamed in the sheet`, fix: { action: "map_field", field: key, header } });
    } else if (!header && fld?.required) {
      issues.push({ code: "required_unmapped", severity: "error", message: `Required field '${fld.label}' is not mapped to any column`, fix: { action: "map_field", field: key } });
    }
  }
  const known = new Set<string>([...(Object.values(map.mappings).filter(Boolean) as string[]), ...map.custom, ...map.ignored, ...map.sheetHeaders]);
  cur.forEach((h) => {
    if (!known.has(h) && !/^attr:/i.test(h)) issues.push({ code: "new_column", severity: "info", message: `New column '${h}' appeared in the sheet`, fix: { action: "keep_as_attribute", header: h } });
  });
  return issues;
}

/** True when the headers already use our canonical keys for every required field (no mapping step needed). */
export function headersAreCanonical(headers: string[]): boolean {
  const n = headers.map((h) => normalizeHeader(h));
  return REQUIRED_KEYS.every((k) => n.includes(normalizeHeader(k)));
}

/** Returned by the server for the self-serve "Map columns" screen. */
export interface MappingStatus {
  state: "ok" | "needs_mapping" | "needs_remap" | "unsupported";
  sheet: string;
  headers: string[];
  sampleRows: string[][];
  suggestions: MappingSuggestionResult;
  mapping: ColumnMap | null;
  /** "Issues & fixes": mapping problems first, then row-level problems from validation. */
  issues: MappingIssue[];
  /** First rows as products will look in the store with the CURRENT (or suggested, when unsaved) mapping. */
  preview: import("./types.js").Product[];
  report: import("./types.js").ValidationReport | null;
  checkedAt: string;
}
