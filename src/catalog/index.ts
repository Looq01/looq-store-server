/**
 * In-memory catalogue index: filtering, Amazon-style facets, sorting, cursor paging, category tree.
 * Built once from Product[]; every query is a single typed pass over the products (early exit once a product
 * fails two filter groups, because it can then contribute to no facet), so 100k products stay in the low milliseconds.
 */
import type { Category, Facets, FacetValue, Product, ProductPage, ProductQuery, ProductSort } from "../contract/index.js";
import { slugify } from "../contract/money.js";
import { normalizeHandle } from "./categories.js";

/* ------------------------------------------------------------------ helpers */
const NON_ASCII = /[^\x00-\x7f]/;
/** lowercase + strip diacritics */
function norm(s: string | undefined | null): string {
  if (!s) return "";
  let t = String(s).toLowerCase();
  if (NON_ASCII.test(t)) t = t.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return t;
}
const tokenize = (q: string): string[] => {
  const out: string[] = [];
  for (const t of norm(q).split(/[^\p{L}\p{N}]+/u)) if (t && !out.includes(t)) out.push(t);
  return out.slice(0, 8);
};
const isAlnumCode = (c: number) => (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || c > 127;

/** true when `tok` starts a word in `hay`. */
function wordPrefix(hay: string, tok: string): boolean {
  let from = 0;
  for (;;) {
    const at = hay.indexOf(tok, from);
    if (at < 0) return false;
    if (at === 0 || !isAlnumCode(hay.charCodeAt(at - 1))) return true;
    from = at + 1;
  }
}

function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
function b64u(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64u(s: string): string {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

const COLOR_OPT = /^colou?rs?$/i;
const SIZE_OPT = /^sizes?$/i;
const EMPTY: number[] = [];

class Dict {
  ids = new Map<string, number>();
  display: string[] = [];
  /** returns the id; display text is the first spelling seen */
  add(value: string): number {
    const k = value.toLowerCase();
    let id = this.ids.get(k);
    if (id === undefined) {
      id = this.display.length;
      this.ids.set(k, id);
      this.display.push(value);
    }
    return id;
  }
  find(value: string): number | undefined {
    return this.ids.get(value.toLowerCase());
  }
  get size() {
    return this.display.length;
  }
}

interface CatNode {
  idx: number;
  handle: string;
  name: string;
  parent: CatNode | null;
  depth: number;
  children: CatNode[];
  count: number;
  pre: number;
  post: number;
  rank: number;
}

/** Subset of Product a product card needs (list responses may use this to stay small). */
export interface ProductCard {
  id: string;
  handle: string;
  title: string;
  brand?: string;
  category: string;
  categoryHandle: string;
  price: number;
  compareAtPrice?: number;
  discountPercent: number;
  currency: string;
  image?: string;
  images: string[];
  rating?: number;
  ratingCount?: number;
  stock: number | null;
  status: Product["status"];
  isFeatured?: boolean;
  sponsored?: boolean;
  options: Product["options"];
}
export function projectCard(p: Product): ProductCard {
  const c: ProductCard = {
    id: p.id,
    handle: p.handle,
    title: p.title,
    category: p.category,
    categoryHandle: p.categoryHandle,
    price: p.price,
    discountPercent: p.discountPercent,
    currency: p.currency,
    images: p.images.slice(0, 2),
    stock: p.stock,
    status: p.status,
    options: p.options,
  };
  if (p.brand) c.brand = p.brand;
  if (p.compareAtPrice) c.compareAtPrice = p.compareAtPrice;
  if (p.images[0]) c.image = p.images[0];
  if (p.rating !== undefined) c.rating = p.rating;
  if (p.ratingCount !== undefined) c.ratingCount = p.ratingCount;
  if (p.isFeatured) c.isFeatured = true;
  if (p.sponsored) c.sponsored = true;
  return c;
}

// filter-group bits (a product failing exactly one group still counts in that group's facet)
const B_CAT = 1, B_BRAND = 2, B_COLOR = 4, B_SIZE = 8, B_TAG = 16, B_PRICE = 32, B_DISC = 64, B_RATING = 128, B_STOCK = 256;
const ATTR_BIT0 = 9; // attr filters use bits 9..29
const DISC_STEPS = [10, 20, 30, 40, 50, 60];
const RATING_STEPS = [4, 3, 2, 1];
const SIZE_ORDER = ["xxxs", "xxs", "xs", "s", "m", "l", "xl", "xxl", "xxxl", "2xl", "3xl", "4xl", "5xl", "free size", "one size", "free", "os"];
const SORTS: ProductSort[] = ["relevance", "newest", "price-asc", "price-desc", "discount", "popularity", "featured"];

interface Compiled {
  tokens: string[];
  phrase: string;
  cat: CatNode | null | undefined; // undefined = no filter, null = unknown category (matches nothing)
  collection: string;
  gender: string;
  brand: Set<number> | null;
  color: Set<number> | null;
  size: Set<number> | null;
  tag: Set<number> | null;
  attrs: { bit: number; keyId: number; pairs: Set<number> }[];
  attrBitByKey: Map<number, number>;
  minPrice: number;
  maxPrice: number;
  minDisc: number;
  minRating: number;
  inStock: boolean;
  ids: Map<number, number> | null; // product idx -> request order
  includeInactive: boolean;
}

interface Scan {
  res: Int32Array;
  n: number;
  score: Float64Array | null;
  categories: { name: string; count: number }[];
  facets?: Facets;
}

export class CatalogIndex {
  private readonly products: Product[];
  private readonly N: number;
  private readonly byKey = new Map<string, number>();

  // typed columns
  private price: Float64Array;
  private disc: Int16Array;
  private rating: Float32Array;
  private inStockA: Uint8Array;
  private active: Uint8Array;
  private created: Float64Array;
  private pop: Float64Array;
  private feat: Uint8Array;
  private idRank: Int32Array;
  private leaf: Int32Array;
  private leafPre: Int32Array;
  private rootOf: Int32Array;
  private brandId: Int32Array;

  // search text
  private tTitle: string[];
  private tBrand: string[];
  private tCat: string[];
  private tTags: string[];
  private tDesc: string[];
  private collSlugs: string[][];
  private genderN: string[];

  // dictionaries
  private brands = new Dict();
  private colors = new Dict();
  private sizes = new Dict();
  private tags = new Dict();
  private attrKeys = new Dict();
  private attrPairs: { key: number; value: string }[] = [];
  private attrPairIds = new Map<string, number>();
  private pColor: number[][];
  private pSize: number[][];
  private pTag: number[][];
  private pAttr: number[][];

  // categories
  private nodes: CatNode[] = [];
  private nodeByHandle = new Map<string, CatNode>();
  private roots: CatNode[] = [];
  private byPre: Int32Array = new Int32Array(0); // products ordered by leaf pre-order
  private nodeStart = new Int32Array(0);
  private nodeEnd = new Int32Array(0);

  // lazies
  private popOrder: Int32Array | null = null;
  private collCache: { handle: string; name: string; count: number }[] | null = null;
  private byBrand: Map<number, number[]> | null = null;
  private facetCache = new Map<string, { at: number; value: Facets }>();
  private resBuf: Int32Array;
  private scoreBuf: Float64Array;
  private keyBuf: Float64Array;

  constructor(products: Product[]) {
    this.products = products;
    const N = (this.N = products.length);
    this.price = new Float64Array(N);
    this.disc = new Int16Array(N);
    this.rating = new Float32Array(N).fill(-1);
    this.inStockA = new Uint8Array(N);
    this.active = new Uint8Array(N);
    this.created = new Float64Array(N);
    this.pop = new Float64Array(N);
    this.feat = new Uint8Array(N);
    this.leaf = new Int32Array(N);
    this.leafPre = new Int32Array(N);
    this.rootOf = new Int32Array(N);
    this.brandId = new Int32Array(N).fill(-1);
    this.tTitle = new Array(N);
    this.tBrand = new Array(N);
    this.tCat = new Array(N);
    this.tTags = new Array(N);
    this.tDesc = new Array(N);
    this.collSlugs = new Array(N);
    this.genderN = new Array(N);
    this.pColor = new Array(N);
    this.pSize = new Array(N);
    this.pTag = new Array(N);
    this.pAttr = new Array(N);
    this.resBuf = new Int32Array(N);
    this.scoreBuf = new Float64Array(N);
    this.keyBuf = new Float64Array(N);

    for (let i = 0; i < N; i++) {
      const p = products[i];
      this.byKey.set(p.id, i);
      if (!this.byKey.has(p.handle)) this.byKey.set(p.handle, i);
      this.price[i] = Number.isFinite(p.price) ? p.price : 0;
      this.disc[i] = p.discountPercent || 0;
      if (typeof p.rating === "number") this.rating[i] = p.rating;
      this.inStockA[i] = p.stock === null || p.stock > 0 ? 1 : 0;
      this.active[i] = p.status === "active" ? 1 : 0;
      const ts = p.createdAt ? Date.parse(p.createdAt) : NaN;
      this.created[i] = Number.isFinite(ts) ? ts : i;
      this.pop[i] = p.popularity ?? (p.rating ? p.rating * (1 + Math.log10(1 + (p.ratingCount ?? 0))) : 0);
      this.feat[i] = p.isFeatured ? 1 : 0;
      if (p.brand) this.brandId[i] = this.brands.add(p.brand.trim());

      this.tTitle[i] = norm(p.title);
      this.tBrand[i] = norm(p.brand);
      this.tCat[i] = norm(p.categoryPath.join(" ") || p.category);
      const colls = p.collections ?? [];
      this.tTags[i] = norm([...(p.tags ?? []), ...colls].join(" "));
      let d = `${p.subtitle ?? ""} ${p.shortDescription ?? ""}`;
      for (const o of p.options) d += ` ${o.values.join(" ")}`;
      for (const k of Object.keys(p.attributes ?? {})) d += ` ${p.attributes[k]}`;
      for (const v of p.variants) if (v.sku) d += ` ${v.sku}`;
      if (p.description) d += ` ${p.description.slice(0, 400)}`;
      // tDesc holds EVERYTHING searchable: one cheap negative test rejects most products for a token
      this.tDesc[i] = norm(`${p.title} ${p.brand ?? ""} ${p.categoryPath.join(" ")} ${p.tags.join(" ")} ${colls.join(" ")} ${d}`);
      this.collSlugs[i] = colls.map((c) => slugify(c));
      this.genderN[i] = norm(p.gender).trim();

      let colA = EMPTY, sizeA = EMPTY;
      for (const o of p.options) {
        if (COLOR_OPT.test(o.name)) colA = o.values.filter(Boolean).map((v) => this.colors.add(v.trim()));
        else if (SIZE_OPT.test(o.name)) sizeA = o.values.filter(Boolean).map((v) => this.sizes.add(v.trim()));
      }
      this.pColor[i] = colA;
      this.pSize[i] = sizeA;
      this.pTag[i] = p.tags?.length ? [...new Set(p.tags.filter(Boolean).map((t) => this.tags.add(t.trim())))] : EMPTY;
      const attrs = p.attributes ?? {};
      const ak = Object.keys(attrs);
      if (ak.length) {
        const list: number[] = [];
        for (const k of ak) {
          const v = String(attrs[k] ?? "").trim();
          if (!v) continue;
          const kid = this.attrKeys.add(k.trim());
          const pk = `${kid}\u0000${v.toLowerCase()}`;
          let pid = this.attrPairIds.get(pk);
          if (pid === undefined) {
            pid = this.attrPairs.length;
            this.attrPairs.push({ key: kid, value: v });
            this.attrPairIds.set(pk, pid);
          }
          list.push(pid);
        }
        this.pAttr[i] = list;
      } else this.pAttr[i] = EMPTY;
    }

    // id rank (tie-break)
    const idxs = Array.from({ length: N }, (_, i) => i).sort((a, b) => (products[a].id < products[b].id ? -1 : products[a].id > products[b].id ? 1 : a - b));
    this.idRank = new Int32Array(N);
    idxs.forEach((pi, r) => (this.idRank[pi] = r));

    this.buildCategories();
  }

  /* ---------------------------------------------------------------- categories */
  private buildCategories() {
    const { products, N } = this;
    const make = (handle: string, name: string, parent: CatNode | null): CatNode => {
      const n: CatNode = { idx: this.nodes.length, handle, name, parent, depth: parent ? parent.depth + 1 : 1, children: [], count: 0, pre: 0, post: 0, rank: 0 };
      this.nodes.push(n);
      this.nodeByHandle.set(handle, n);
      (parent ? parent.children : this.roots).push(n);
      return n;
    };
    for (let i = 0; i < N; i++) {
      const p = products[i];
      let h = normalizeHandle(p.categoryHandle || p.categoryPath.map((x) => slugify(x)).join("/"));
      if (!h) h = "uncategorized";
      const parts = h.split("/");
      const aligned = p.categoryPath.length === parts.length;
      let node: CatNode | null = null;
      let acc = "";
      for (let d = 0; d < parts.length; d++) {
        acc = acc ? `${acc}/${parts[d]}` : parts[d];
        let n = this.nodeByHandle.get(acc);
        if (!n) n = make(acc, aligned ? p.categoryPath[d] : parts[d].replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()), node);
        node = n;
      }
      this.leaf[i] = node!.idx;
      if (this.active[i]) for (let n: CatNode | null = node; n; n = n.parent) n.count++;
    }
    const byName = (a: CatNode, b: CatNode) => {
      const x = a.name.toLowerCase(), y = b.name.toLowerCase();
      return x < y ? -1 : x > y ? 1 : a.handle < b.handle ? -1 : 1;
    };
    let pre = 0;
    const walk = (list: CatNode[]) => {
      list.sort(byName);
      list.forEach((n, r) => {
        n.rank = r;
        n.pre = pre++;
        walk(n.children);
        n.post = pre - 1;
      });
    };
    walk(this.roots);
    for (let i = 0; i < N; i++) {
      const lf = this.nodes[this.leaf[i]];
      this.leafPre[i] = lf.pre;
      let root = lf;
      while (root.parent) root = root.parent;
      this.rootOf[i] = root.idx;
    }
    // products ordered by leaf pre-order -> every subtree is a contiguous slice
    const order = Array.from({ length: N }, (_, i) => i).sort((a, b) => this.nodes[this.leaf[a]].pre - this.nodes[this.leaf[b]].pre || a - b);
    this.byPre = Int32Array.from(order);
    this.nodeStart = new Int32Array(this.nodes.length);
    this.nodeEnd = new Int32Array(this.nodes.length);
    const preAt = (k: number) => this.nodes[this.leaf[order[k]]].pre;
    const lowerBound = (v: number) => {
      let lo = 0, hi = N;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (preAt(mid) < v) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    for (const n of this.nodes) {
      this.nodeStart[n.idx] = lowerBound(n.pre);
      this.nodeEnd[n.idx] = lowerBound(n.post + 1);
    }
  }

  private imageBest: Int32Array | null = null;
  /** Representative image per category: the most popular active product (with an image) in its subtree. */
  private nodeImage(n: CatNode): string | undefined {
    if (!this.imageBest) {
      const best = new Int32Array(this.nodes.length).fill(-1);
      for (let i = 0; i < this.N; i++) {
        if (!this.active[i] || !this.products[i].images[0]) continue;
        const l = this.leaf[i];
        if (best[l] < 0 || this.pop[i] > this.pop[best[l]]) best[l] = i;
      }
      // children before parents: nodes are created parent-first, so walk backwards
      for (let k = this.nodes.length - 1; k >= 0; k--) {
        const nd = this.nodes[k];
        if (!nd.parent || best[k] < 0) continue;
        const pp = nd.parent.idx;
        if (best[pp] < 0 || this.pop[best[k]] > this.pop[best[pp]]) best[pp] = best[k];
      }
      this.imageBest = best;
    }
    const b = this.imageBest[n.idx];
    return b >= 0 ? this.products[b].images[0] : undefined;
  }

  private toCategory(n: CatNode, depth: number): Category {
    const c: Category = {
      id: n.handle,
      handle: n.handle,
      name: n.name,
      parentId: n.parent ? n.parent.handle : null,
      rank: n.rank,
      productCount: n.count,
      hasChildren: n.children.some((x) => x.count > 0),
    };
    const im = this.nodeImage(n);
    if (im) c.image = im;
    if (depth > 0) c.children = n.children.filter((x) => x.count > 0).map((x) => this.toCategory(x, depth - 1));
    return c;
  }

  /** Category tree: children of `parent` (handle) or the roots, with `children` nested up to `depth` further levels. */
  tree(parent: string | null, depth: number): Category[] {
    const d = Math.max(0, Math.min(6, Math.floor(depth || 0)));
    let list: CatNode[];
    if (!parent) list = this.roots;
    else {
      const n = this.nodeByHandle.get(normalizeHandle(parent));
      if (!n) return [];
      list = n.children;
    }
    return list.filter((n) => n.count > 0).map((n) => this.toCategory(n, d));
  }

  searchCategories(q: string, limit: number): (Category & { path: string[] })[] {
    const toks = tokenize(q);
    if (!toks.length) return [];
    const scored: { n: CatNode; s: number }[] = [];
    for (const n of this.nodes) {
      if (n.count <= 0) continue;
      const name = norm(n.name);
      let s = 0;
      let ok = true;
      for (const t of toks) {
        if (name === t) s += 6;
        else if (wordPrefix(name, t)) s += 4;
        else if (name.includes(t)) s += 1;
        else if (n.parent && wordPrefix(norm(this.pathNames(n).join(" ")), t)) s += 0.5;
        else {
          ok = false;
          break;
        }
      }
      if (ok) scored.push({ n, s: s - n.depth * 0.01 });
    }
    scored.sort((a, b) => b.s - a.s || b.n.count - a.n.count || (a.n.handle < b.n.handle ? -1 : 1));
    return scored.slice(0, Math.max(0, limit)).map(({ n }) => ({ ...this.toCategory(n, 0), path: this.pathNames(n) }));
  }

  private pathNames(n: CatNode): string[] {
    const out: string[] = [];
    for (let x: CatNode | null = n; x; x = x.parent) out.unshift(x.name);
    return out;
  }

  collections(): { handle: string; name: string; count: number }[] {
    if (this.collCache) return this.collCache;
    const m = new Map<string, { handle: string; name: string; count: number }>();
    for (let i = 0; i < this.N; i++) {
      if (!this.active[i]) continue;
      const names = this.products[i].collections ?? [];
      for (let k = 0; k < names.length; k++) {
        const h = this.collSlugs[i][k];
        if (!h) continue;
        const e = m.get(h);
        if (e) e.count++;
        else m.set(h, { handle: h, name: names[k], count: 1 });
      }
    }
    return (this.collCache = [...m.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1)));
  }

  /* ------------------------------------------------------------------- lookups */
  get(idOrHandle: string): Product | undefined {
    const i = this.byKey.get(idOrHandle);
    return i === undefined ? undefined : this.products[i];
  }

  byIds(idsOrHandles: string[]): Product[] {
    const out: Product[] = [];
    for (const k of idsOrHandles) {
      const i = this.byKey.get(k);
      if (i !== undefined) out.push(this.products[i]);
    }
    return out;
  }

  private ensurePopOrder(): Int32Array {
    if (!this.popOrder) {
      // pack (inverted popularity, index) into one double so the native numeric sort can be used
      let mult = 1;
      while (mult < this.N) mult *= 2;
      const keys = new Float64Array(this.N);
      for (let i = 0; i < this.N; i++) {
        const q = Math.max(0, Math.min(1_000_000, Math.round(1_000_000 - (this.pop[i] + this.feat[i] * 50) * 1000)));
        keys[i] = q * mult + i;
      }
      keys.sort();
      const order = new Int32Array(this.N);
      for (let k = 0; k < this.N; k++) order[k] = keys[k] % mult;
      this.popOrder = order;
    }
    return this.popOrder;
  }

  /** Same leaf category, then parent category, then same brand (never the product itself, active only, most popular first). */
  related(p: Product, limit: number): Product[] {
    if (limit <= 0) return [];
    const self = this.byKey.get(p.id);
    const out: number[] = [];
    const seen = new Set<number>();
    if (self !== undefined) seen.add(self);
    const weight = (i: number) => this.pop[i] + this.inStockA[i] * 20;
    const take = (cands: Iterable<number>) => {
      const room = limit - out.length;
      if (room <= 0) return;
      const best: number[] = []; // sorted desc by weight, bounded
      for (const i of cands) {
        if (seen.has(i) || !this.active[i]) continue;
        const w = weight(i);
        if (best.length >= room && w <= weight(best[best.length - 1])) continue;
        let k = best.length;
        best.push(i);
        while (k > 0 && w > weight(best[k - 1])) {
          best[k] = best[k - 1];
          k--;
        }
        best[k] = i;
        if (best.length > room) best.pop();
      }
      for (const i of best) {
        seen.add(i);
        out.push(i);
      }
    };
    const range = function* (idx: CatNode | undefined, self2: CatalogIndex) {
      if (!idx) return;
      for (let k = self2.nodeStart[idx.idx]; k < self2.nodeEnd[idx.idx]; k++) yield self2.byPre[k];
    };
    const leaf = this.nodeByHandle.get(normalizeHandle(p.categoryHandle));
    take(range(leaf, this));
    if (out.length < limit && leaf?.parent) take(range(leaf.parent, this));
    if (out.length < limit && p.brand) {
      const b = this.brands.find(p.brand.trim());
      if (b !== undefined) take(this.brandList(b));
    }
    return out.map((i) => this.products[i]);
  }

  private brandList(b: number): number[] {
    if (!this.byBrand) {
      this.byBrand = new Map();
      for (let i = 0; i < this.N; i++) {
        const id = this.brandId[i];
        if (id < 0) continue;
        const l = this.byBrand.get(id);
        if (l) l.push(i);
        else this.byBrand.set(id, [i]);
      }
    }
    return this.byBrand.get(b) ?? [];
  }

  /** Typeahead: titles starting with the query first, then word-prefix matches in title/brand; most popular first. */
  suggest(q: string, limit: number): Product[] {
    const toks = tokenize(q);
    if (!toks.length || limit <= 0) return [];
    const phrase = toks.join(" ");
    const order = this.ensurePopOrder();
    const tier1: number[] = [];
    const tier2: number[] = [];
    for (let k = 0; k < order.length; k++) {
      const i = order[k];
      if (!this.active[i]) continue;
      const t = this.tTitle[i];
      if (t.startsWith(phrase)) {
        tier1.push(i);
        if (tier1.length >= limit) break;
        continue;
      }
      if (tier2.length >= limit) continue;
      const b = this.tBrand[i];
      let ok = true;
      for (const tok of toks) {
        if (!wordPrefix(t, tok) && !wordPrefix(b, tok)) {
          ok = false;
          break;
        }
      }
      if (ok) tier2.push(i);
    }
    return [...tier1, ...tier2].slice(0, limit).map((i) => this.products[i]);
  }

  adjustStock(productId: string, variantId: string, delta: number): void {
    const i = this.byKey.get(productId);
    if (i === undefined) return;
    const p = this.products[i];
    const v = p.variants.find((x) => x.id === variantId);
    if (!v || v.stock === null) return;
    v.stock = Math.max(0, v.stock + delta);
    p.stock = p.variants.some((x) => x.stock === null) ? null : p.variants.reduce((a, x) => a + (x.stock ?? 0), 0);
    this.inStockA[i] = p.stock === null || p.stock > 0 ? 1 : 0;
    this.facetCache.clear();
  }

  /* ---------------------------------------------------------------------- query */
  private compile(q: ProductQuery): Compiled {
    const tokens = tokenize(q.q ?? "");
    const c: Compiled = {
      tokens,
      phrase: tokens.join(" "),
      cat: undefined,
      collection: q.collection ? slugify(q.collection) : "",
      gender: norm(q.gender).trim(),
      brand: null,
      color: null,
      size: null,
      tag: null,
      attrs: [],
      attrBitByKey: new Map(),
      minPrice: Number.isFinite(q.minPrice as number) ? (q.minPrice as number) : -Infinity,
      maxPrice: Number.isFinite(q.maxPrice as number) ? (q.maxPrice as number) : Infinity,
      minDisc: q.minDiscount && q.minDiscount > 0 ? q.minDiscount : 0,
      minRating: q.minRating && q.minRating > 0 ? q.minRating : 0,
      inStock: !!q.inStock,
      ids: null,
      includeInactive: !!q.includeInactive,
    };
    if (q.category) {
      const h = normalizeHandle(q.category);
      if (h) c.cat = this.nodeByHandle.get(h) ?? null;
    }
    const set = (vals: string[] | undefined, d: Dict): Set<number> | null => {
      const list = (vals ?? []).map((v) => String(v).trim()).filter(Boolean);
      if (!list.length) return null;
      const s = new Set<number>();
      for (const v of list) {
        const id = d.find(v);
        if (id !== undefined) s.add(id);
      }
      return s;
    };
    c.brand = set(q.brand, this.brands);
    c.color = set(q.color, this.colors);
    c.size = set(q.size, this.sizes);
    c.tag = set(q.tag, this.tags);
    if (q.attrs) {
      let bit = ATTR_BIT0;
      for (const [name, vals] of Object.entries(q.attrs)) {
        const list = (vals ?? []).map((v) => String(v).trim().toLowerCase()).filter(Boolean);
        if (!list.length) continue;
        const kid = this.attrKeys.find(name.trim());
        const pairs = new Set<number>();
        if (kid !== undefined) {
          for (const v of list) {
            const pid = this.attrPairIds.get(`${kid}\u0000${v}`);
            if (pid !== undefined) pairs.add(pid);
          }
        }
        const b = 1 << Math.min(bit, 29);
        if (bit < 29) bit++;
        c.attrs.push({ bit: b, keyId: kid ?? -1, pairs });
        if (kid !== undefined) c.attrBitByKey.set(kid, b);
      }
    }
    if (q.ids && q.ids.length) {
      const ids = new Map<number, number>();
      q.ids.forEach((k, r) => {
        const i = this.byKey.get(k);
        if (i !== undefined && !ids.has(i)) ids.set(i, r);
      });
      c.ids = ids;
    }
    return c;
  }

  /** Stable normalised description of the filters (no sort / paging) for the facet cache and cursor validation. */
  private filterKey(q: ProductQuery, c: Compiled): string {
    const arr = (a?: string[]) => (a ?? []).map((x) => String(x).trim().toLowerCase()).filter(Boolean).sort().join(",");
    const attrs = Object.entries(q.attrs ?? {})
      .map(([k, v]) => `${k.trim().toLowerCase()}=${arr(v)}`)
      .filter((x) => !x.endsWith("="))
      .sort()
      .join(";");
    return [
      c.phrase,
      c.cat === undefined ? "" : c.cat === null ? "?" : c.cat.handle,
      c.collection,
      arr(q.brand),
      arr(q.color),
      arr(q.size),
      arr(q.tag),
      c.gender,
      attrs,
      c.minPrice,
      c.maxPrice,
      c.minDisc,
      c.minRating,
      c.inStock ? 1 : 0,
      c.includeInactive ? 1 : 0,
      c.ids ? [...c.ids.keys()].join(",") : "",
    ].join("|");
  }

  private scan(c: Compiled, wantFacets: boolean): Scan {
    const N = this.N;
    const res = this.resBuf;
    const scoreBuf = this.scoreBuf;
    let n = 0;
    const hasText = c.tokens.length > 0;
    const ts = hasText ? this.textScores(c.tokens, c.phrase) : null;

    // facet accumulators
    const brandCnt = wantFacets ? new Int32Array(this.brands.size) : null;
    const colorCnt = wantFacets ? new Int32Array(this.colors.size) : null;
    const sizeCnt = wantFacets ? new Int32Array(this.sizes.size) : null;
    const tagCnt = wantFacets ? new Int32Array(this.tags.size) : null;
    const pairCnt = wantFacets ? new Int32Array(this.attrPairs.length) : null;
    const pairProd = wantFacets ? new Int32Array(this.attrKeys.size) : null; // products having each attribute key
    const prices = wantFacets ? new Float64Array(N) : null;
    let nPrices = 0;
    const discCnt = new Int32Array(DISC_STEPS.length);
    const ratingCnt = new Int32Array(RATING_STEPS.length);
    let inStockN = 0, outStockN = 0;
    const childCnt = new Int32Array(this.nodes.length);
    const rootCnt = new Int32Array(this.nodes.length);
    const curDepth = c.cat ? c.cat.depth : 0;

    for (let i = 0; i < N; i++) {
      if (!c.includeInactive && this.active[i] === 0) continue;
      if (c.ids && !c.ids.has(i)) continue;
      let m = 0;
      if (c.cat !== undefined) {
        if (c.cat === null) m |= B_CAT;
        else {
          const pr = this.leafPre[i];
          if (pr < c.cat.pre || pr > c.cat.post) m |= B_CAT;
        }
      }
      if (c.brand && !c.brand.has(this.brandId[i])) {
        m |= B_BRAND;
        if (m & (m - 1)) continue;
      }
      if (c.color) {
        let ok = false;
        const a = this.pColor[i];
        for (let k = 0; k < a.length; k++) if (c.color.has(a[k])) { ok = true; break; }
        if (!ok) {
          m |= B_COLOR;
          if (m & (m - 1)) continue;
        }
      }
      if (c.size) {
        let ok = false;
        const a = this.pSize[i];
        for (let k = 0; k < a.length; k++) if (c.size.has(a[k])) { ok = true; break; }
        if (!ok) {
          m |= B_SIZE;
          if (m & (m - 1)) continue;
        }
      }
      if (c.tag) {
        let ok = false;
        const a = this.pTag[i];
        for (let k = 0; k < a.length; k++) if (c.tag.has(a[k])) { ok = true; break; }
        if (!ok) {
          m |= B_TAG;
          if (m & (m - 1)) continue;
        }
      }
      const pz = this.price[i];
      if (pz < c.minPrice || pz > c.maxPrice) {
        m |= B_PRICE;
        if (m & (m - 1)) continue;
      }
      if (c.minDisc && this.disc[i] < c.minDisc) {
        m |= B_DISC;
        if (m & (m - 1)) continue;
      }
      if (c.minRating && this.rating[i] < c.minRating) {
        m |= B_RATING;
        if (m & (m - 1)) continue;
      }
      if (c.inStock && this.inStockA[i] === 0) {
        m |= B_STOCK;
        if (m & (m - 1)) continue;
      }
      if (c.attrs.length) {
        const list = this.pAttr[i];
        for (const f of c.attrs) {
          let ok = false;
          for (let k = 0; k < list.length; k++) if (f.pairs.has(list[k])) { ok = true; break; }
          if (!ok) {
            m |= f.bit;
            if (m & (m - 1)) break;
          }
        }
        if (m & (m - 1)) continue;
      }
      // hard filters (not facet groups)
      if (c.collection && !this.collSlugs[i].includes(c.collection)) continue;
      if (c.gender && this.genderN[i] !== c.gender) continue;
      let score = 0;
      if (ts) {
        score = ts[i];
        if (score <= 0) continue;
      }

      if (m === 0) {
        res[n] = i;
        scoreBuf[n] = score;
        n++;
      }
      // top-level category counts (ignore the category filter itself)
      if (m === 0 || m === B_CAT) {
        rootCnt[this.rootOf[i]]++;
      }
      if (!wantFacets) continue;

      if (m === 0 || m === B_BRAND) {
        const b = this.brandId[i];
        if (b >= 0) brandCnt![b]++;
      }
      if (m === 0 || m === B_COLOR) {
        const a = this.pColor[i];
        for (let k = 0; k < a.length; k++) colorCnt![a[k]]++;
      }
      if (m === 0 || m === B_SIZE) {
        const a = this.pSize[i];
        for (let k = 0; k < a.length; k++) sizeCnt![a[k]]++;
      }
      if (m === 0 || m === B_TAG) {
        const a = this.pTag[i];
        for (let k = 0; k < a.length; k++) tagCnt![a[k]]++;
      }
      if (m === 0 || m === B_PRICE) prices![nPrices++] = pz;
      if (m === 0 || m === B_DISC) {
        const d = this.disc[i];
        for (let k = 0; k < DISC_STEPS.length; k++) if (d >= DISC_STEPS[k]) discCnt[k]++;
      }
      if (m === 0 || m === B_RATING) {
        const r = this.rating[i];
        if (r >= 0) for (let k = 0; k < RATING_STEPS.length; k++) if (r >= RATING_STEPS[k]) ratingCnt[k]++;
      }
      if (m === 0 || m === B_STOCK) {
        if (this.inStockA[i]) inStockN++;
        else outStockN++;
      }
      const pa = this.pAttr[i];
      for (let k = 0; k < pa.length; k++) {
        const pair = this.attrPairs[pa[k]];
        const bit = c.attrBitByKey.get(pair.key);
        if (m === 0 || (bit !== undefined && m === bit)) {
          pairCnt![pa[k]]++;
          pairProd![pair.key]++;
        }
      }
      if (m === 0) {
        // direct children of the current category
        let node: CatNode | null = this.nodes[this.leaf[i]];
        while (node && node.depth > curDepth + 1) node = node.parent;
        if (node && node.depth === curDepth + 1) childCnt[node.idx]++;
      }
    }

    const categories: { name: string; count: number }[] = [];
    for (const rt of this.roots) if (rootCnt[rt.idx] > 0) categories.push({ name: rt.name, count: rootCnt[rt.idx] });
    categories.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
    const out: Scan = { res, n, score: hasText ? scoreBuf : null, categories };
    if (!wantFacets) return out;

    const top = (cnt: Int32Array, d: Dict, cap: number, sizes = false): FacetValue[] => {
      const rows: FacetValue[] = [];
      for (let id = 0; id < cnt.length; id++) if (cnt[id] > 0) rows.push({ value: d.display[id], count: cnt[id] });
      rows.sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
      const sliced = rows.slice(0, cap);
      if (sizes) sliced.sort(sizeCompare);
      return sliced;
    };
    let pmin = Infinity, pmax = -Infinity;
    for (let k = 0; k < nPrices; k++) {
      const x = prices![k];
      if (x < pmin) pmin = x;
      if (x > pmax) pmax = x;
    }
    const price = nPrices ? priceBuckets(prices!.subarray(0, nPrices), pmin, pmax) : { min: 0, max: 0, buckets: [] };
    // dynamic attributes: only keys present in the result set, 12 keys x 30 values max
    const keyRows: { kid: number; products: number }[] = [];
    for (let kid = 0; kid < pairProd!.length; kid++) if (pairProd![kid] > 0) keyRows.push({ kid, products: pairProd![kid] });
    keyRows.sort((a, b) => b.products - a.products || (this.attrKeys.display[a.kid] < this.attrKeys.display[b.kid] ? -1 : 1));
    const byKey = new Map<number, FacetValue[]>();
    for (let pid = 0; pid < pairCnt!.length; pid++) {
      if (pairCnt![pid] <= 0) continue;
      const pr = this.attrPairs[pid];
      const fv = { value: pr.value, count: pairCnt![pid] };
      const l = byKey.get(pr.key);
      if (l) l.push(fv);
      else byKey.set(pr.key, [fv]);
    }
    const attributes: Record<string, FacetValue[]> = {};
    for (const { kid } of keyRows.slice(0, 12)) {
      const vals = byKey.get(kid) ?? [];
      vals.sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : 1));
      attributes[this.attrKeys.display[kid]] = vals.slice(0, 30);
    }
    const childRows: { handle: string; name: string; count: number }[] = [];
    for (let k = 0; k < childCnt.length; k++) if (childCnt[k] > 0) childRows.push({ handle: this.nodes[k].handle, name: this.nodes[k].name, count: childCnt[k] });
    childRows.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
    out.facets = {
      categories: childRows,
      brands: top(brandCnt!, this.brands, 50),
      colors: top(colorCnt!, this.colors, 50),
      sizes: top(sizeCnt!, this.sizes, 50, true),
      tags: top(tagCnt!, this.tags, 50),
      price,
      discount: DISC_STEPS.map((min, k) => ({ min, count: discCnt[k] })).filter((x) => x.count > 0),
      rating: RATING_STEPS.map((min, k) => ({ min, count: ratingCnt[k] })).filter((x) => x.count > 0),
      availability: { inStock: inStockN, outOfStock: outStockN },
      attributes,
    };
    return out;
  }

  private textCache = new Map<string, Float32Array>();
  /** Relevance score per product for a search phrase (0 = no match). Cached: paging / filter toggles reuse it. */
  private textScores(toks: string[], phrase: string): Float32Array {
    const hit = this.textCache.get(phrase);
    if (hit) {
      this.textCache.delete(phrase);
      this.textCache.set(phrase, hit);
      return hit;
    }
    const out = new Float32Array(this.N);
    for (let i = 0; i < this.N; i++) out[i] = this.textScore(i, toks, toks.length, phrase);
    this.textCache.set(phrase, out);
    if (this.textCache.size > 6) this.textCache.delete(this.textCache.keys().next().value as string);
    return out;
  }

  private textScore(i: number, toks: string[], nTok: number, phrase: string): number {
    const t = this.tTitle[i], b = this.tBrand[i], c = this.tCat[i], g = this.tTags[i], d = this.tDesc[i];
    let total = 0;
    for (let k = 0; k < nTok; k++) {
      const tok = toks[k];
      if (!wordPrefix(d, tok)) return 0; // AND semantics: every token must match somewhere
      let s = 0;
      if (wordPrefix(t, tok)) s += t.startsWith(tok) ? 14 : 10;
      if (b && wordPrefix(b, tok)) s += 6;
      if (wordPrefix(c, tok)) s += 4;
      if (g && wordPrefix(g, tok)) s += 3;
      if (s === 0) s = 1; // matched only in description / attributes / options
      total += s;
    }
    if (nTok > 1 && t.includes(phrase)) total += 8;
    return total;
  }

  /** Ascending sort key (smaller = earlier). */
  private keyFor(sort: ProductSort, i: number, score: number, hasText: boolean): number {
    switch (sort) {
      case "price-asc": return this.price[i];
      case "price-desc": return -this.price[i];
      case "discount": return -this.disc[i];
      case "newest": return -this.created[i];
      case "popularity": return -this.pop[i];
      case "featured": return -(this.feat[i] * 1e6 + this.pop[i]);
      default: // relevance
        return hasText ? -(score * 1000 + Math.min(this.pop[i], 999)) : -(this.feat[i] * 50 + this.pop[i] + this.inStockA[i] * 0.5);
    }
  }

  query(q: ProductQuery): ProductPage {
    const limit = Math.min(60, Math.max(1, Math.floor(Number(q.limit) || 24)));
    const c = this.compile(q);
    const sort: ProductSort = SORTS.includes(q.sort as ProductSort) ? (q.sort as ProductSort) : "relevance";
    const fkey = this.filterKey(q, c);
    const cursorHash = hash32(`${fkey}#${sort}`);

    // offset from a validated cursor, else from `page`
    let offset = 0;
    if (q.cursor) {
      try {
        const o = JSON.parse(unb64u(q.cursor));
        if (o && Number.isInteger(o.o) && o.o >= 0 && o.o <= 1_000_000 && o.h === cursorHash) offset = o.o;
      } catch {
        /* invalid cursor -> first page */
      }
    } else if (q.page && q.page > 1) offset = (Math.floor(q.page) - 1) * limit;

    // facets are cached per normalised filter set (not per sort/page)
    let cached: Facets | undefined;
    if (q.facets) {
      const hit = this.facetCache.get(fkey);
      if (hit && Date.now() - hit.at < 30_000) {
        cached = hit.value;
        this.facetCache.delete(fkey);
        this.facetCache.set(fkey, hit); // LRU refresh
      } else if (hit) this.facetCache.delete(fkey);
    }
    const sc = this.scan(c, !!q.facets && !cached);
    const total = sc.n;
    let facets = cached;
    if (q.facets && !cached && sc.facets) {
      facets = sc.facets;
      this.facetCache.set(fkey, { at: Date.now(), value: facets });
      if (this.facetCache.size > 200) this.facetCache.delete(this.facetCache.keys().next().value as string);
    }

    // sort (bounded selection when only a small window is needed)
    const res = sc.res;
    const keys = this.keyBuf;
    const hasText = c.tokens.length > 0;
    const byIdsOrder = !!c.ids && !q.sort;
    for (let k = 0; k < total; k++) {
      const i = res[k];
      keys[i] = byIdsOrder ? c.ids!.get(i)! : this.keyFor(sort, i, sc.score ? sc.score[k] : 0, hasText);
    }
    const idRank = this.idRank;
    const cmp = (a: number, b: number) => keys[a] - keys[b] || idRank[a] - idRank[b];
    const need = Math.min(total, offset + limit);
    let page: number[];
    if (offset >= total) page = [];
    else if (need * 4 < total) {
      const heap: number[] = []; // max-heap by cmp (worst on top)
      const down = (k: number) => {
        for (;;) {
          const l = 2 * k + 1, r = l + 1;
          let m = k;
          if (l < heap.length && cmp(heap[l], heap[m]) > 0) m = l;
          if (r < heap.length && cmp(heap[r], heap[m]) > 0) m = r;
          if (m === k) break;
          [heap[k], heap[m]] = [heap[m], heap[k]];
          k = m;
        }
      };
      for (let k = 0; k < total; k++) {
        const i = res[k];
        if (heap.length < need) {
          heap.push(i);
          let j = heap.length - 1;
          while (j > 0) {
            const p = (j - 1) >> 1;
            if (cmp(heap[j], heap[p]) <= 0) break;
            [heap[j], heap[p]] = [heap[p], heap[j]];
            j = p;
          }
        } else if (cmp(i, heap[0]) < 0) {
          heap[0] = i;
          down(0);
        }
      }
      heap.sort(cmp);
      page = heap.slice(offset, offset + limit);
    } else {
      const all = Array.from(res.subarray(0, total));
      all.sort(cmp);
      page = all.slice(offset, offset + limit);
    }

    const items = page.map((i) => this.products[i]);
    const next = offset + items.length;
    const out: ProductPage = {
      items,
      total,
      page: Math.floor(offset / limit) + 1,
      limit,
      nextCursor: items.length > 0 && next < total ? b64u(JSON.stringify({ o: next, h: cursorHash })) : null,
      categories: sc.categories,
    };
    if (facets) out.facets = facets;
    return out;
  }
}

/* -------------------------------------------------------------- facet helpers */
function sizeCompare(a: FacetValue, b: FacetValue): number {
  const rank = (v: FacetValue): [number, number] => {
    const l = v.value.toLowerCase().trim();
    const k = SIZE_ORDER.indexOf(l);
    if (k >= 0) return [0, k];
    const n = parseFloat(l);
    if (Number.isFinite(n) && /^\d/.test(l)) return [1, n];
    return [2, -v.count];
  };
  const ra = rank(a), rb = rank(b);
  if (ra[0] !== rb[0]) return ra[0] - rb[0];
  return ra[1] - rb[1] || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0);
}

function niceStep(raw: number): number {
  if (raw <= 0) return 1;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * mag >= raw) return m * mag;
  return 10 * mag;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function priceBuckets(prices: ArrayLike<number>, min: number, max: number): Facets["price"] {
  const lo = Math.floor(min), hi = Math.ceil(max);
  if (hi <= lo) return { min: lo, max: hi, buckets: [{ from: lo, to: hi, count: prices.length }] };
  const step = niceStep((hi - lo) / 6);
  const from = Math.floor(lo / step) * step;
  const n = Math.max(1, Math.ceil((hi - from) / step));
  const counts = new Array<number>(n).fill(0);
  for (let k = 0; k < prices.length; k++) counts[Math.min(n - 1, Math.max(0, Math.floor((prices[k] - from) / step)))]++;
  return { min: lo, max: hi, buckets: counts.map((count, k) => ({ from: round2(from + k * step), to: round2(from + (k + 1) * step), count })) };
}
