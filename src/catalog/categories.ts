/** Category path helpers + the canonical product <-> grid conversion used for samples/templates. */
import type { Product } from "../contract/index.js";
import { slugify } from "../contract/money.js";

export { slugify };

/** Separators accepted in category path strings. */
const PATH_SPLIT = /\s*(?:>|\/|»|›|→|\\)\s*/;

/** "Electronics > Phones / Android" -> ["Electronics","Phones","Android"] */
export function splitCategoryPath(s: string): string[] {
  return String(s ?? "")
    .split(PATH_SPLIT)
    .map((x) => x.trim())
    .filter(Boolean);
}

export interface CategoryRef {
  path: string[];
  /** slug path joined by "/" */
  handle: string;
  /** leaf display name */
  name: string;
}

export function categoryFromPath(path: string[]): CategoryRef {
  const clean = path.map((x) => x.trim()).filter(Boolean);
  const slugs = clean.map((x) => slugify(x)).filter(Boolean);
  return { path: clean, handle: slugs.join("/"), name: clean[clean.length - 1] ?? "" };
}

/** Parse a category string (path with any accepted separator) into path/handle/name. */
export function parseCategory(s: string): CategoryRef {
  return categoryFromPath(splitCategoryPath(s));
}

/** Handle of every ancestor-or-self: "a/b/c" -> ["a","a/b","a/b/c"]. */
export function handleChain(handle: string): string[] {
  const parts = handle.split("/").filter(Boolean);
  const out: string[] = [];
  for (let i = 1; i <= parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/** Normalise a user-supplied category handle ("/Electronics/Phones/" -> "electronics/phones"). */
export function normalizeHandle(h: string): string {
  if (/^[a-z0-9-]+(\/[a-z0-9-]+)*$/.test(h) && !h.includes("--") && !/(^|\/)-|-(\/|$)/.test(h)) return h;
  return String(h ?? "")
    .split("/")
    .map((x) => slugify(x))
    .filter(Boolean)
    .join("/");
}

/** Canonical grid columns, in the order written to samples/templates. attr:* columns are appended. */
export const GRID_COLUMNS = [
  "handle", "title", "subtitle", "category", "brand", "price", "compare_at_price", "currency", "sku", "inventory_quantity",
  "option1_name", "option1_value", "option2_name", "option2_value", "option3_name", "option3_value",
  "images", "variant_image", "short_description", "description", "tags", "collection", "status", "featured", "gender",
  "material", "care", "origin_country", "seller_name", "seller_description", "rating", "rating_count", "related_handles",
  "weight_grams", "barcode", "seo_title", "seo_description",
] as const;

const num = (n: number | null | undefined) => (n == null ? "" : String(n));

/** One row per variant, Shopify style: product-level fields only on the first row of each product. */
export function productsToGrid(products: Product[]): string[][] {
  const attrNames: string[] = [];
  const seen = new Set<string>();
  for (const p of products)
    for (const k of Object.keys(p.attributes ?? {})) if (!seen.has(k)) { seen.add(k); attrNames.push(k); }
  const header: string[] = [...GRID_COLUMNS, ...attrNames.map((a) => `attr:${a}`)];
  const grid: string[][] = [header];
  for (const p of products) {
    const optNames = p.options.map((o) => o.name);
    const vs = p.variants.length ? p.variants : [undefined];
    vs.forEach((v, i) => {
      const first = i === 0;
      const rec: Record<string, string> = {
        handle: p.handle,
        price: num(v?.price ?? p.price),
        compare_at_price: num(v?.compareAtPrice),
        currency: p.currency,
        sku: v?.sku ?? "",
        inventory_quantity: v ? num(v.stock) : num(p.stock),
        variant_image: v?.image ?? "",
        weight_grams: num(v?.weightGrams),
      };
      for (let k = 0; k < 3; k++) {
        const name = optNames[k];
        rec[`option${k + 1}_name`] = name ?? "";
        rec[`option${k + 1}_value`] = name && v ? v.options[name] ?? "" : "";
      }
      if (first) {
        Object.assign(rec, {
          title: p.title,
          subtitle: p.subtitle ?? "",
          category: p.categoryPath.join(" > "),
          brand: p.brand ?? "",
          images: p.images.join("|"),
          short_description: p.shortDescription ?? "",
          description: p.description ?? "",
          tags: p.tags.join(","),
          collection: p.collections.join(","),
          status: p.status,
          featured: p.isFeatured ? "yes" : "",
          gender: p.gender ?? "",
          material: p.material ?? "",
          care: p.care ?? "",
          origin_country: p.originCountry ?? "",
          seller_name: p.sellerName ?? "",
          seller_description: p.sellerDescription ?? "",
          rating: num(p.rating),
          rating_count: num(p.ratingCount),
          related_handles: (p.relatedHandles ?? []).join("|"),
          seo_title: p.seoTitle ?? "",
          seo_description: p.seoDescription ?? "",
        });
        for (const [k, val] of Object.entries(p.attributes ?? {})) rec[`attr:${k}`] = val;
      }
      grid.push(header.map((h) => rec[h] ?? ""));
    });
  }
  return grid;
}
