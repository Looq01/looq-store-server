/** Public catalogue endpoints: /api/source, /api/products, categories, /store/* (Medusa-shape mirror) and /img. */
import { z } from "zod";
import type { Category, Product, ProductPage, ProductQuery, ProductSort } from "../contract/index.js";
import type { Ctx, Router } from "../http/router.js";
import { badRequest, notFound } from "../http/errors.js";
import { cachedJson, json } from "../http/respond.js";
import { getCatalog, sourceInfo, type CatalogSnapshot } from "../catalog/service.js";
import { isPrivateHost, parseZ } from "../sources/types.js";
import { listOf } from "../env.js";

/* ------------------------------ query parsing ------------------------------ */
const SORTS = ["relevance", "newest", "price-asc", "price-desc", "discount", "popularity", "featured"] as const;
const str = (max = 200) => z.string().trim().max(max);
const list = z.string().max(2000).transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 50));
const numStr = z.string().trim().max(20).transform((s) => Number(s)).refine((n) => Number.isFinite(n), "must be a number");
const flag = z.string().trim().max(5).transform((s) => /^(1|true|yes|on)$/i.test(s));

const ProductQuerySchema = z.object({
  q: str(200).optional(),
  category: str(300).optional(),
  collection: str(200).optional(),
  brand: list.optional(), color: list.optional(), size: list.optional(), tag: list.optional(),
  gender: str(60).optional(),
  minPrice: numStr.optional(), maxPrice: numStr.optional(), minDiscount: numStr.optional(), minRating: numStr.optional(),
  inStock: flag.optional(),
  ids: list.optional(),
  sort: z.enum(SORTS).optional(),
  limit: numStr.optional(), page: numStr.optional(),
  cursor: str(500).optional(),
  facets: flag.optional(),
});

function parseProductQuery(c: Ctx): ProductQuery {
  const raw: Record<string, string> = {};
  const attrs: Record<string, string[]> = {};
  let attrCount = 0;
  for (const [k, v] of c.url.searchParams) {
    if (k.startsWith("attr.")) {
      const name = k.slice(5).trim().slice(0, 60);
      if (name && attrCount++ < 20) attrs[name] = v.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 50);
    } else if (!(k in raw)) raw[k] = v;
  }
  const p = parseZ(ProductQuerySchema, raw);
  const out: ProductQuery = {
    q: p.q || undefined, category: p.category || undefined, collection: p.collection || undefined,
    brand: p.brand, color: p.color, size: p.size, tag: p.tag, gender: p.gender || undefined,
    attrs: Object.keys(attrs).length ? attrs : undefined,
    minPrice: p.minPrice, maxPrice: p.maxPrice, minDiscount: p.minDiscount, minRating: p.minRating,
    inStock: p.inStock || undefined, ids: p.ids,
    sort: p.sort as ProductSort | undefined,
    cursor: p.cursor || undefined,
    page: p.page && p.page >= 1 ? Math.floor(p.page) : undefined,
    limit: Math.min(60, Math.max(1, Math.floor(p.limit ?? 24))),
    facets: p.facets || undefined,
  };
  return out;
}

/* ------------------------------ helpers ------------------------------ */
const emptyPage = (limit: number, page = 1): ProductPage => ({ items: [], total: 0, page, limit, nextCursor: null, categories: [] });
const isActive = (p: Product) => p.status === "active";

function live(res: Response, snap: CatalogSnapshot): Response {
  if (!snap.live) res.headers.set("X-Catalog-Live", "false");
  if (snap.stale) res.headers.set("X-Catalog-Stale", "true");
  return res;
}

async function snapshot(c: Ctx): Promise<CatalogSnapshot> {
  return getCatalog(c.svc, c.tenant);
}

/** Publicly visible products only, whatever the index returns. */
function publicPage(page: ProductPage): ProductPage {
  return { ...page, items: page.items.filter(isActive) };
}

/** Walk the whole category tree breadth first (capped) for flat /store/product-categories listings. */
function allCategories(snap: CatalogSnapshot, cap = 5000): Category[] {
  const out: Category[] = [];
  const queue: (string | null)[] = [null];
  while (queue.length && out.length < cap) {
    const parent = queue.shift()!;
    for (const ch of snap.index.tree(parent, 0)) {
      out.push(ch);
      if (ch.hasChildren) queue.push(ch.handle);
      if (out.length >= cap) break;
    }
  }
  return out;
}

/* ------------------------------ Medusa shape ------------------------------ */
const iso = (v?: string) => v ?? new Date(0).toISOString();
function medusaCategory(c: Category, withTree: boolean, snap?: CatalogSnapshot): any {
  const o: any = { id: c.id, name: c.name, handle: c.handle, description: "", is_active: true, is_internal: false, rank: c.rank, parent_category_id: c.parentId, metadata: null };
  if (withTree) o.category_children = c.children ?? (snap && c.hasChildren ? snap.index.tree(c.handle, 0).map((x) => medusaCategory(x, true, snap)) : []);
  else o.category_children = [];
  return o;
}
export function toMedusaProduct(p: Product, snap: CatalogSnapshot): any {
  const optionIds = new Map(p.options.map((o, i) => [o.name, `opt_${p.id}_${i}`]));
  const leaf = p.categoryHandle ? p.categoryHandle.split("/") : [];
  const categories = leaf.map((_, i) => {
    const handle = leaf.slice(0, i + 1).join("/");
    return { id: handle, name: p.categoryPath[i] ?? leaf[i], handle, parent_category_id: i ? leaf.slice(0, i).join("/") : null };
  });
  const coll = p.collections[0];
  return {
    id: p.id, title: p.title, subtitle: p.subtitle ?? null, description: p.description ?? p.shortDescription ?? null, handle: p.handle,
    status: "published", thumbnail: p.images[0] ?? null,
    images: p.images.map((url, i) => ({ id: `img_${p.id}_${i}`, url, rank: i })),
    collection_id: coll ? coll.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") : null,
    collection: coll ? { id: coll.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), title: coll, handle: coll.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") } : null,
    categories,
    tags: p.tags.map((t) => ({ id: `tag_${t}`, value: t })),
    type: p.productType ? { id: `type_${p.productType}`, value: p.productType } : null,
    type_id: p.productType ? `type_${p.productType}` : null,
    material: p.material ?? null, origin_country: p.originCountry ?? null,
    weight: null, length: null, height: null, width: null, hs_code: null, mid_code: null,
    is_giftcard: false, discountable: true,
    metadata: { ...p.attributes, ...(p.brand ? { brand: p.brand } : {}), ...(p.sellerName ? { seller_name: p.sellerName } : {}), ...(p.rating != null ? { rating: p.rating } : {}), ...(p.ratingCount != null ? { rating_count: p.ratingCount } : {}), ...(p.gender ? { gender: p.gender } : {}), ...(p.care ? { care: p.care } : {}) },
    options: p.options.map((o) => ({ id: optionIds.get(o.name), title: o.name, product_id: p.id, values: o.values.map((v) => ({ id: `${optionIds.get(o.name)}_${v}`, value: v })) })),
    variants: p.variants.map((v) => ({
      id: v.id, title: v.label, sku: v.sku ?? null, barcode: null, product_id: p.id,
      manage_inventory: v.stock != null, allow_backorder: false,
      inventory_quantity: v.stock ?? 999999,
      options: Object.entries(v.options).map(([name, value]) => ({ id: `${optionIds.get(name)}_${value}`, value, option_id: optionIds.get(name), option: { id: optionIds.get(name), title: name } })),
      calculated_price: {
        calculated_amount: v.price, original_amount: v.compareAtPrice ?? v.price, currency_code: p.currency.toLowerCase(), is_calculated_price_tax_inclusive: true,
        calculated_price: { price_list_type: null }, original_price: { price_list_type: null },
      },
      metadata: null,
    })),
    created_at: iso(p.createdAt), updated_at: iso(p.updatedAt ?? p.createdAt),
  };
}

const REGION_COUNTRIES: Record<string, string[]> = { INR: ["in"], USD: ["us"], GBP: ["gb"], EUR: ["de", "fr", "es", "it", "nl"], AUD: ["au"], CAD: ["ca"], AED: ["ae"], SGD: ["sg"] };

/** Collect `offset+limit` products by paging the index (it caps pages at 60). */
function window(snap: CatalogSnapshot, q: ProductQuery, offset: number, limit: number): { items: Product[]; total: number } {
  const items: Product[] = [];
  let total = 0;
  let cursor: string | undefined;
  for (let guard = 0; guard < 100 && items.length < offset + limit; guard++) {
    const page = snap.index.query({ ...q, limit: 60, cursor, page: cursor ? undefined : 1, facets: false });
    total = page.total;
    items.push(...page.items.filter(isActive));
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return { items: items.slice(offset, offset + limit), total };
}

/* ------------------------------ image proxy ------------------------------ */
const DEFAULT_IMG_HOSTS = ["images.unsplash.com", "picsum.photos", "res.cloudinary.com", "cdn.shopify.com"]; // no *.imgix.net: anyone can make one, which would turn /img into an open redirect
const IMG_MAX_BYTES = 5 * 1024 * 1024;

export function imageHostAllowed(host: string, list: string[]): boolean {
  const h = host.toLowerCase();
  return list.some((pat) => {
    const p = pat.toLowerCase();
    return p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p;
  });
}

export function transformImageUrl(u: URL, w: number | undefined, q: number, fmt: string): URL | null {
  const host = u.hostname.toLowerCase();
  const out = new URL(u.toString());
  if (host === "images.unsplash.com" || host.endsWith(".imgix.net")) {
    if (w) out.searchParams.set("w", String(w));
    out.searchParams.set("q", String(q));
    if (fmt === "auto") out.searchParams.set("auto", "format"); else out.searchParams.set("fm", fmt === "jpeg" ? "jpg" : fmt);
    if (host === "images.unsplash.com" && !out.searchParams.has("fit")) out.searchParams.set("fit", "max");
    return out;
  }
  if (host === "picsum.photos") {
    const m = /^(.*\/)(\d+)\/(\d+)$/.exec(out.pathname);
    if (m && w) {
      const ow = Number(m[2]), oh = Number(m[3]);
      out.pathname = `${m[1]}${w}/${Math.max(1, Math.round((oh * w) / ow))}`;
    }
    if (fmt === "webp") out.pathname += ".webp"; else if (fmt === "jpeg") out.pathname += ".jpg";
    return out;
  }
  if (host === "res.cloudinary.com") {
    const i = out.pathname.indexOf("/upload/");
    if (i < 0) return null;
    const tr = [fmt === "auto" ? "f_auto" : `f_${fmt === "jpeg" ? "jpg" : fmt}`, `q_${q}`, ...(w ? [`w_${w}`, "c_limit"] : [])].join(",");
    out.pathname = `${out.pathname.slice(0, i + 8)}${tr}/${out.pathname.slice(i + 8)}`;
    return out;
  }
  if (host === "cdn.shopify.com") {
    if (w) out.searchParams.set("width", String(w));
    if (fmt === "webp" || fmt === "jpeg") out.searchParams.set("format", fmt === "jpeg" ? "jpg" : "webp");
    return out;
  }
  return null;
}

async function readImage(res: Response): Promise<Uint8Array> {
  if (Number(res.headers.get("content-length") ?? 0) > IMG_MAX_BYTES) throw badRequest("image_too_large", "Image is larger than 5 MB");
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > IMG_MAX_BYTES) { await reader.cancel(); throw badRequest("image_too_large", "Image is larger than 5 MB"); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const ch of chunks) { out.set(ch, o); o += ch.length; }
  return out;
}

async function imageHandler(c: Ctx): Promise<Response> {
  const raw = c.query("url");
  if (!raw || raw.length > 2048) throw badRequest("bad_image_url", "url is required");
  let u: URL;
  try { u = new URL(raw); } catch { throw badRequest("bad_image_url", "url is not valid"); }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) throw badRequest("bad_image_url", "Only plain https image URLs are allowed");
  if (isPrivateHost(u.hostname)) throw badRequest("bad_image_url", "That host is not allowed");
  const allow = listOf(c.svc.env.IMAGE_HOST_ALLOWLIST);
  if (!imageHostAllowed(u.hostname, allow.length ? allow : DEFAULT_IMG_HOSTS)) throw badRequest("image_host_not_allowed", "Images from this host are not allowed");
  const wRaw = Number(c.query("w"));
  const w = Number.isFinite(wRaw) && wRaw > 0 ? Math.min(2400, Math.max(16, Math.round(wRaw))) : undefined;
  const qRaw = Number(c.query("q"));
  const quality = Number.isFinite(qRaw) && qRaw > 0 ? Math.min(90, Math.max(30, Math.round(qRaw))) : 75;
  const fmtRaw = (c.query("fmt") ?? "auto").toLowerCase();
  const fmt = ["auto", "webp", "avif", "jpeg"].includes(fmtRaw) ? fmtRaw : "auto";
  const t = transformImageUrl(u, w, quality, fmt);
  if (t) return new Response(null, { status: 302, headers: { location: t.toString(), "cache-control": "public, max-age=86400" } });

  // unknown (but allow-listed) host: proxy the original, re-validating every redirect hop
  let target = u;
  let res: Response | null = null;
  for (let hop = 0; hop < 3; hop++) {
    try { res = await fetch(target, { redirect: "manual", headers: { accept: "image/*" }, signal: AbortSignal.timeout(15_000) }); }
    catch { throw badRequest("image_unreachable", "Could not fetch the image"); }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      let next: URL;
      try { next = new URL(res.headers.get("location")!, target); } catch { throw badRequest("image_unreachable", "Bad redirect"); }
      if (next.protocol !== "https:" || isPrivateHost(next.hostname) || !imageHostAllowed(next.hostname, allow.length ? allow : DEFAULT_IMG_HOSTS)) throw badRequest("bad_image_url", "Redirect target not allowed");
      target = next;
      res = null;
      continue;
    }
    break;
  }
  if (!res || !res.ok) throw notFound("image_not_found", "Image not found");
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!type.startsWith("image/") || type === "image/svg+xml") throw badRequest("not_an_image", "That URL is not a raster image");
  const bytes = await readImage(res);
  return new Response(bytes as BodyInit, { status: 200, headers: { "content-type": type, "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" } });
}

/* ------------------------------ routes ------------------------------ */
export function register(r: Router): void {
  r.get("/api/source", async (c) => cachedJson(c.req, await sourceInfo(c.svc, c.tenant), "public, max-age=10, stale-while-revalidate=30"));

  r.get("/api/products", async (c) => {
    const q = parseProductQuery(c);
    const snap = await snapshot(c);
    if (!snap.live) return live(cachedJson(c.req, emptyPage(q.limit ?? 24, q.page ?? 1)), snap);
    const page = publicPage(snap.index.query({ ...q, includeInactive: false }));
    return live(cachedJson(c.req, page), snap);
  });

  r.get("/api/products/:idOrHandle", async (c) => {
    const snap = await snapshot(c);
    const p = snap.live ? snap.index.get(c.params.idOrHandle) : undefined;
    if (!p || !isActive(p)) throw notFound("product_not_found", "Product not found");
    return live(cachedJson(c.req, p), snap);
  });

  r.get("/api/products/:idOrHandle/related", async (c) => {
    const snap = await snapshot(c);
    const limit = Math.min(24, Math.max(1, Number(c.query("limit")) || 12));
    const p = snap.live ? snap.index.get(c.params.idOrHandle) : undefined;
    if (!p || !isActive(p)) throw notFound("product_not_found", "Product not found");
    return live(cachedJson(c.req, { items: snap.index.related(p, limit).filter(isActive) }), snap);
  });

  r.get("/api/search/suggest", async (c) => {
    const snap = await snapshot(c);
    const q = (c.query("q") ?? "").trim().slice(0, 100);
    if (!snap.live || q.length < 1) return live(cachedJson(c.req, { items: [] }), snap);
    const items = snap.index.suggest(q, 6).filter(isActive).slice(0, 6).map((p) => ({ id: p.id, handle: p.handle, title: p.title, images: p.images.slice(0, 1), price: p.price, currency: p.currency }));
    return live(cachedJson(c.req, { items }), snap);
  });

  r.get("/api/categories", async (c) => {
    const snap = await snapshot(c);
    const parent = c.query("parent");
    const depth = Math.min(3, Math.max(0, Math.floor(Number(c.query("depth") ?? 1)) || 0));
    const items = snap.live ? snap.index.tree(!parent || parent === "root" ? null : parent.slice(0, 300), Math.max(0, depth - 1)) : [];
    return live(cachedJson(c.req, { items }, "public, max-age=60, stale-while-revalidate=300"), snap);
  });
  r.get("/api/categories/tree", async (c) => {
    const snap = await snapshot(c);
    const depth = Math.min(3, Math.max(0, Math.floor(Number(c.query("depth") ?? 2)) || 0));
    return live(cachedJson(c.req, { items: snap.live ? snap.index.tree(null, depth) : [] }, "public, max-age=60, stale-while-revalidate=300"), snap);
  });
  r.get("/api/categories/search", async (c) => {
    const snap = await snapshot(c);
    const q = (c.query("q") ?? "").trim().slice(0, 100);
    const limit = Math.min(50, Math.max(1, Number(c.query("limit")) || 20));
    return live(cachedJson(c.req, { items: snap.live && q ? snap.index.searchCategories(q, limit) : [] }), snap);
  });
  r.get("/api/category", async (c) => {
    const snap = await snapshot(c);
    const handle = (c.query("handle") ?? "").trim().replace(/^\/+|\/+$/g, "").slice(0, 300);
    if (!handle || !snap.live) throw notFound("category_not_found", "Category not found");
    const parts = handle.split("/");
    const breadcrumb: { name: string; handle: string }[] = [];
    let category: Category | undefined;
    for (let i = 0; i < parts.length; i++) {
      const h = parts.slice(0, i + 1).join("/");
      const sibling = snap.index.tree(i ? parts.slice(0, i).join("/") : null, 0).find((x) => x.handle === h);
      if (!sibling) throw notFound("category_not_found", "Category not found");
      breadcrumb.push({ name: sibling.name, handle: sibling.handle });
      category = sibling;
    }
    return live(cachedJson(c.req, { category, breadcrumb, children: snap.index.tree(handle, 0) }, "public, max-age=60, stale-while-revalidate=300"), snap);
  });
  r.get("/api/collections", async (c) => {
    const snap = await snapshot(c);
    return live(cachedJson(c.req, { items: snap.live ? snap.index.collections() : [] }, "public, max-age=60, stale-while-revalidate=300"), snap);
  });

  /* ---- Medusa v2 Store API read-only mirror ---- */
  r.get("/store/products", async (c) => {
    const snap = await snapshot(c);
    const limit = Math.min(100, Math.max(1, Math.floor(Number(c.query("limit")) || 50)));
    const offset = Math.max(0, Math.floor(Number(c.query("offset")) || 0));
    const sp = c.url.searchParams;
    const cats = [...sp.getAll("category_id[]"), ...sp.getAll("category_id")].flatMap((x) => x.split(",")).filter(Boolean);
    const colls = [...sp.getAll("collection_id[]"), ...sp.getAll("collection_id")].flatMap((x) => x.split(",")).filter(Boolean);
    const order = (sp.get("order") ?? "").replace(/^-/, "");
    const sort: ProductSort = order === "title" ? "relevance" : "newest";
    const q: ProductQuery = { q: (sp.get("q") ?? "").trim().slice(0, 200) || undefined, category: cats[0]?.slice(0, 300), collection: colls[0]?.slice(0, 200), sort, ids: sp.getAll("id[]").concat(sp.getAll("id")).flatMap((x) => x.split(",")).filter(Boolean).slice(0, 50) };
    if (!q.ids?.length) delete q.ids;
    if (!snap.live) return live(cachedJson(c.req, { products: [], count: 0, offset, limit }), snap);
    const { items, total } = window(snap, q, offset, limit);
    return live(cachedJson(c.req, { products: items.map((p) => toMedusaProduct(p, snap)), count: total, offset, limit }), snap);
  });
  r.get("/store/products/:id", async (c) => {
    const snap = await snapshot(c);
    const p = snap.live ? snap.index.get(c.params.id) : undefined;
    if (!p || !isActive(p)) throw notFound("not_found", `Product with id: ${c.params.id} was not found`);
    return live(cachedJson(c.req, { product: toMedusaProduct(p, snap) }), snap);
  });
  r.get("/store/product-categories", async (c) => {
    const snap = await snapshot(c);
    const limit = Math.min(1000, Math.max(1, Math.floor(Number(c.query("limit")) || 100)));
    const offset = Math.max(0, Math.floor(Number(c.query("offset")) || 0));
    const tree = /^(1|true)$/i.test(c.query("include_descendants_tree") ?? "");
    const hasParent = c.url.searchParams.has("parent_category_id");
    const parentRaw = c.query("parent_category_id");
    let cats: Category[] = [];
    if (snap.live) {
      if (hasParent) cats = snap.index.tree(!parentRaw || parentRaw === "null" ? null : parentRaw.slice(0, 300), tree ? 3 : 0);
      else cats = tree ? snap.index.tree(null, 3) : allCategories(snap);
      const handle = c.query("handle");
      if (handle) cats = allCategories(snap).filter((x) => x.handle === handle);
      const qs = (c.query("q") ?? "").trim().toLowerCase();
      if (qs) cats = cats.filter((x) => x.name.toLowerCase().includes(qs));
    }
    return live(cachedJson(c.req, { product_categories: cats.slice(offset, offset + limit).map((x) => medusaCategory(x, tree, snap)), count: cats.length, offset, limit }, "public, max-age=60, stale-while-revalidate=300"), snap);
  });
  r.get("/store/product-categories/*id", async (c) => {
    const snap = await snapshot(c);
    const id = (c.params.id ?? "").replace(/^\/+|\/+$/g, "");
    const parts = id.split("/");
    let found: Category | undefined;
    if (snap.live && id) found = snap.index.tree(parts.length > 1 ? parts.slice(0, -1).join("/") : null, 0).find((x) => x.handle === id);
    if (!found) throw notFound("not_found", `Product category with id: ${id} was not found`);
    const tree = /^(1|true)$/i.test(c.query("include_descendants_tree") ?? "");
    return live(cachedJson(c.req, { product_category: medusaCategory(found, tree, snap) }, "public, max-age=60, stale-while-revalidate=300"), snap);
  });
  r.get("/store/collections", async (c) => {
    const snap = await snapshot(c);
    const limit = Math.min(100, Math.max(1, Math.floor(Number(c.query("limit")) || 50)));
    const offset = Math.max(0, Math.floor(Number(c.query("offset")) || 0));
    const all = snap.live ? snap.index.collections() : [];
    const collections = all.slice(offset, offset + limit).map((x) => ({ id: x.handle, title: x.name, handle: x.handle, metadata: null, created_at: iso(), updated_at: iso() }));
    return live(cachedJson(c.req, { collections, count: all.length, offset, limit }, "public, max-age=60, stale-while-revalidate=300"), snap);
  });
  r.get("/store/regions", async (c) => {
    const cur = c.tenant.config.currency;
    return cachedJson(c.req, {
      regions: [{ id: `reg_${c.tenant.slug}`, name: c.tenant.name, currency_code: cur.toLowerCase(), automatic_taxes: false, countries: (REGION_COUNTRIES[cur] ?? []).map((iso_2) => ({ iso_2, display_name: iso_2.toUpperCase() })), created_at: iso(), updated_at: iso() }],
      count: 1, offset: 0, limit: 50,
    }, "public, max-age=300");
  });

  r.get("/img", imageHandler, { rate: { limit: 600, windowSec: 60, name: "img" } });
  void json;
}
