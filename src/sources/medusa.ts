/** Medusa v2 Store API reader (read-only): used for AI grounding and the /store/* mirror. No writes. */
import type { Product, Variant } from "../contract/index.js";
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { categoryFromPath } from "../catalog/categories.js";
import { plain, validUrl } from "../catalog/parse.js";
import { SourceError, assertPublicHttpsUrl, type CatalogSource, type SourceWriteInfo } from "./types.js";

const MAX_PRODUCTS = 5000;
const PAGE = 100;
const TTL_MS = 60_000;
const FIELDS = "*variants,*variants.calculated_price,*variants.options,*variants.options.option,*options,*options.values,*images,*categories,*collection,*tags,*type,metadata";

const cache = new Map<string, { at: number; products: Product[] }>();
export const _resetMedusaCache = () => cache.clear();

const str = (v: unknown): string => (v == null ? "" : String(v));
const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : Number(String(v ?? "").replace(/[, ]/g, ""));
  return Number.isFinite(n) ? n : undefined;
};

async function mget(base: string, key: string, path: string): Promise<any> {
  let res: Response;
  try {
    // redirect: "manual": a Medusa host must not be able to bounce the server to an internal address
    res = await fetch(`${base.replace(/\/+$/, "")}${path}`, { headers: { "x-publishable-api-key": key, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new SourceError("medusa_unreachable", `Could not reach Medusa: ${e instanceof Error ? e.message : "network error"}`, 502);
  }
  if (res.status >= 300 && res.status < 400) throw new SourceError("medusa_redirect", "Medusa answered with a redirect; use its final https address.", 502);
  if (res.status === 401 || res.status === 403) throw new SourceError("medusa_auth", "Medusa rejected the publishable API key.", 502);
  if (!res.ok) throw new SourceError("medusa_error", `Medusa answered ${res.status}`, 502);
  const MAX = 8 * 1024 * 1024; // an owner-chosen host must not be able to exhaust memory
  if (Number(res.headers.get("content-length") ?? 0) > MAX) throw new SourceError("medusa_too_large", "Medusa answered with too much data.", 502);
  const reader = res.body?.getReader(); const parts: Uint8Array[] = []; let total = 0;
  if (reader) for (;;) { const { done, value } = await reader.read(); if (done) break; total += value.byteLength; if (total > MAX) { await reader.cancel(); throw new SourceError("medusa_too_large", "Medusa answered with too much data.", 502); } parts.push(value); }
  const buf = new Uint8Array(total); let o = 0; for (const p of parts) { buf.set(p, o); o += p.byteLength; }
  return JSON.parse(new TextDecoder().decode(buf));
}

type CatNode = { id: string; name: string; handle: string; parent_category_id?: string | null };
async function loadCategoryMap(base: string, key: string): Promise<Map<string, CatNode>> {
  const out = new Map<string, CatNode>();
  try {
    for (let off = 0; off < 5000; off += PAGE) {
      const j = await mget(base, key, `/store/product-categories?limit=${PAGE}&offset=${off}&fields=id,name,handle,parent_category_id`);
      const items = (j.product_categories ?? []) as CatNode[];
      items.forEach((c) => out.set(c.id, c));
      if (items.length < PAGE) break;
    }
  } catch { /* categories are best effort */ }
  return out;
}
function catPath(cats: Map<string, CatNode>, c: CatNode): string[] {
  const path: string[] = [];
  let cur: CatNode | undefined = cats.get(c.id) ?? c;
  for (let i = 0; cur && i < 12; i++) {
    path.unshift(cur.name);
    cur = cur.parent_category_id ? cats.get(cur.parent_category_id) : undefined;
  }
  return path;
}

export function mapMedusaProduct(p: any, currency: string, cats: Map<string, CatNode>): Product {
  const meta = (p.metadata && typeof p.metadata === "object" ? p.metadata : {}) as Record<string, unknown>;
  const optionTitles = new Map<string, string>(((p.options ?? []) as any[]).map((o) => [o.id, str(o.title)]));
  const options = ((p.options ?? []) as any[]).map((o) => ({ name: str(o.title), values: ((o.values ?? []) as any[]).map((v) => str(v.value)) }));
  const variants: Variant[] = ((p.variants ?? []) as any[]).map((v) => {
    const opts: Record<string, string> = {};
    for (const o of (v.options ?? []) as any[]) {
      const name = str(o.option?.title ?? optionTitles.get(o.option_id) ?? "Option");
      opts[name] = str(o.value);
    }
    const cp = v.calculated_price ?? {};
    const price = num(cp.calculated_amount) ?? 0;
    const orig = num(cp.original_amount);
    const tracked = v.manage_inventory !== false && typeof v.inventory_quantity === "number";
    return {
      id: str(v.id), sku: v.sku || undefined,
      label: Object.values(opts).join(" / ") || str(v.title) || "Default",
      options: opts, price, compareAtPrice: orig && orig > price ? orig : undefined,
      stock: tracked ? Math.max(0, v.inventory_quantity) : null,
      weightGrams: num(v.weight),
    };
  });
  const catList = ((p.categories ?? []) as CatNode[]).map((c) => catPath(cats, c)).sort((a, b) => b.length - a.length);
  const path = catList[0] ?? [];
  const ref = categoryFromPath(path);
  const prices = variants.map((v) => v.price);
  const min = prices.length ? Math.min(...prices) : 0;
  const best = variants.find((v) => v.price === min);
  const compare = best?.compareAtPrice;
  const stocks = variants.map((v) => v.stock);
  const handledMeta = new Set(["brand", "seller", "seller_name", "seller_description", "rating", "rating_count", "popularity", "gender", "care", "short_description", "featured", "related_handles"]);
  const attributes: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta)) if (!handledMeta.has(k) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")) attributes[k] = String(v);
  const images = [...((p.images ?? []) as any[]).map((i) => str(i.url)), ...(p.thumbnail ? [str(p.thumbnail)] : [])].filter(Boolean).filter(validUrl);
  return {
    id: str(p.id), handle: str(p.handle || p.id), title: plain(str(p.title), 300),
    description: p.description ? plain(String(p.description)) || undefined : undefined, subtitle: p.subtitle ? plain(String(p.subtitle), 500) || undefined : undefined,
    shortDescription: str(meta.short_description) || undefined,
    brand: str(meta.brand) || undefined,
    sellerName: str(meta.seller_name ?? meta.seller) || undefined,
    sellerDescription: str(meta.seller_description) || undefined,
    originCountry: p.origin_country || undefined,
    relatedHandles: str(meta.related_handles).split(/[|,]/).map((s) => s.trim()).filter(Boolean),
    category: ref.name || "Uncategorised", categoryPath: ref.path, categoryHandle: ref.handle,
    collections: p.collection?.title ? [str(p.collection.title)] : [],
    productType: p.type?.value || undefined,
    gender: str(meta.gender) || undefined,
    rating: num(meta.rating), ratingCount: num(meta.rating_count), popularity: num(meta.popularity),
    discountPercent: compare && compare > min ? Math.round(((compare - min) / compare) * 100) : 0,
    tags: ((p.tags ?? []) as any[]).map((t) => str(t.value)).filter(Boolean),
    status: "active",
    images: [...new Set(images)], options, variants, currency,
    price: min, compareAtPrice: compare,
    stock: stocks.length && !stocks.includes(null) ? (stocks as number[]).reduce((a, b) => a + b, 0) : null,
    material: p.material || undefined, care: str(meta.care) || undefined,
    attributes,
    isFeatured: meta.featured === true || /^(1|true|yes)$/i.test(str(meta.featured)),
    createdAt: p.created_at, updatedAt: p.updated_at,
  };
}

/** `svc` (when given) turns on the public-https-host check outside development; the stored URL was validated on save, this re-checks at use. */
export async function fetchMedusaProducts(tenant: Tenant, force = false, svc?: Services): Promise<Product[]> {
  const m = tenant.config.source.medusa;
  if (!m?.baseUrl || !m.publishableKey) throw new SourceError("medusa_not_configured", "Medusa is not configured (base URL and publishable key are required).", 409);
  if (svc && svc.env.NODE_ENV !== "development") assertPublicHttpsUrl(m.baseUrl, "Medusa URL");
  const key = `${tenant.id}|${m.baseUrl}`;
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < TTL_MS) return hit.products;
  const currency = tenant.config.currency;
  const cats = await loadCategoryMap(m.baseUrl, m.publishableKey);
  const all: Product[] = [];
  for (let off = 0; off < MAX_PRODUCTS; off += PAGE) {
    const j = await mget(m.baseUrl, m.publishableKey, `/store/products?limit=${PAGE}&offset=${off}&fields=${encodeURIComponent(FIELDS)}&currency_code=${encodeURIComponent(currency.toLowerCase())}`);
    const items = (j.products ?? []) as any[];
    for (const p of items) all.push(mapMedusaProduct(p, currency, cats));
    if (items.length < PAGE || (typeof j.count === "number" && off + PAGE >= j.count)) break;
  }
  cache.set(key, { at: Date.now(), products: all });
  return all;
}

export const medusaSource: CatalogSource = {
  kind: "medusa",
  label: "Medusa",
  async capabilities(_svc: Services, tenant: Tenant): Promise<SourceWriteInfo> {
    const ok = !!tenant.config.source.medusa?.baseUrl;
    return {
      capabilities: { read: ok, write: false, realtime: false, catalogEdit: false },
      canWriteOrders: false,
      reason: "This store checks out directly through Medusa.",
    };
  },
  async load(svc, tenant, opts) {
    return { kind: "products", products: await fetchMedusaProducts(tenant, !!opts.force, svc), report: null };
  },
};
