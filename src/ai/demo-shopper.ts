/** Deterministic shopper assistant (no network, no LLM): parses the message against the catalogue index and answers proactively. */
import type { AssistantFilters, Product, ProductQuery, ShopperAction, ShopperAssistantResponse } from "../contract/index.js";
import { formatMoney } from "../contract/money.js";
import type { CatalogIndex } from "../catalog/index.js";
import type { Tenant } from "../tenancy/tenants.js";
import { cleanData } from "./sanitize.js";
import { PAYMENT_REFUSAL_MESSAGE } from "./policy.js";
import { compact, inStock, isActive, runShopperTool, toCard, type ProductCard, type ToolEnv, type UiStep } from "./tools.js";

export type ShopperReply = Omit<ShopperAssistantResponse, "actions"> & { actions?: ShopperAction[]; cards?: ProductCard[]; uiSteps?: UiStep[] };
export interface ShopperCtx { page: string; productId?: string; filters: AssistantFilters; cartItemIds: string[] }

/* ------------------------------------------------------------------ context normalisation */
const SORTS = new Set(["relevance", "newest", "price-asc", "price-desc", "discount", "popularity", "featured"]);
const strList = (v: unknown, n = 6): string[] | undefined => Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, n).map((x) => cleanData(x, 60)).filter(Boolean) : undefined;
const numOr = (v: unknown): number | undefined => (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) && Number.isFinite(Number(v)) ? Number(v) : undefined;
export function sanitizeFilters(raw: unknown): AssistantFilters {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const f: AssistantFilters = {};
  if (typeof r.q === "string") f.q = cleanData(r.q, 120);
  if (typeof r.category === "string") f.category = cleanData(r.category, 120);
  if (typeof r.collection === "string") f.collection = cleanData(r.collection, 80);
  for (const k of ["brand", "color", "size", "tag"] as const) { const l = strList(r[k]); if (l?.length) f[k] = l; }
  for (const k of ["minPrice", "maxPrice", "minDiscount", "minRating"] as const) { const n = numOr(r[k]); if (n != null && n >= 0 && n < 1e9) f[k] = n; }
  if (typeof r.inStock === "boolean") f.inStock = r.inStock;
  if (typeof r.sort === "string" && SORTS.has(r.sort)) f.sort = r.sort as AssistantFilters["sort"];
  return f;
}
export function normalizeContext(raw: any): ShopperCtx {
  const c = raw && typeof raw === "object" ? raw : {};
  return {
    page: cleanData(c.page ?? "other", 30) || "other",
    productId: typeof c.productId === "string" ? cleanData(c.productId, 120) : undefined,
    filters: sanitizeFilters(c.filters),
    cartItemIds: Array.isArray(c.cartItemIds) ? c.cartItemIds.filter((x: unknown) => typeof x === "string").slice(0, 50).map((x: string) => cleanData(x, 120)) : [],
  };
}

/* ------------------------------------------------------------------ parsing */
const STOP = new Set(("a an the i me my we you your to for of in on at with and or is are was be can could would should please pls show find get give need want looking look searching search suggest recommend any some something anything " +
  "hi hii hiii hello hey hola namaste yo sup morning afternoon evening good thanks thank ok okay me us do does have has had there here that this these those it its im i'm ive i've what which whats whos how about like love wanna gonna let lets let's some also too very really just only more less than then them they from by as if so tell buy shop shopping store item items product products option options one ones pair pieces piece set under below above over between within upto budget around approx price priced cost costing rs inr rupees rupee").split(/\s+/));
const SORT_WORDS = /\b(cheapest|cheap|lowest price|low price|affordable|budget friendly|economical|inexpensive)\b/;
const PREMIUM_WORDS = /\b(premium|luxury|luxurious|most expensive|priciest|high end|high-end)\b/;
const POPULAR_WORDS = /\b(best ?sell(?:er|ing|ers)|popular|trending|top picks?|most bought|favourites?|favorites?)\b/;
const NEW_WORDS = /\b(new arrivals?|newest|latest|just in|new)\b/;
const DEAL_WORDS = /\b(sale|deals?|discount(?:s|ed)?|offers?|bargains?|clearance|on offer)\b/;
const RATED_WORDS = /\b(top rated|best rated|highly rated|well rated|good reviews?)\b/;

const amount = (s: string): number => { const k = /k$/i.test(s); const n = Number(s.replace(/[,k]/gi, "")); return k ? n * 1000 : n; };
const NUM = "(\\d[\\d,]*(?:\\.\\d+)?k?)";
export function extractPrice(raw: string): { text: string; min?: number; max?: number } {
  let t = raw.toLowerCase();
  const currencyHit = new RegExp(`(?:₹|\\brs\\.?|\\binr\\b)\\s*${NUM}`).exec(t);
  t = t.replace(/₹/g, " ").replace(/\b(rs|inr)\.?\s*(?=\d)/g, " ");
  let min: number | undefined, max: number | undefined;
  const take = (re: RegExp, fn: (m: RegExpExecArray) => void): boolean => { const m = re.exec(t); if (!m) return false; fn(m); t = t.replace(m[0], " "); return true; };
  const hit =
    take(new RegExp(`\\b(?:between|from)\\s*${NUM}\\s*(?:and|to|-)\\s*${NUM}`), (m) => { min = amount(m[1]); max = amount(m[2]); }) ||
    take(new RegExp(`\\b${NUM}\\s*(?:-|to)\\s*${NUM}\\b`), (m) => { const a = amount(m[1]), b = amount(m[2]); if (b > a) { min = a; max = b; } }) ||
    take(new RegExp(`\\b(?:around|about|approx(?:imately)?|roughly)\\s*${NUM}`), (m) => { const v = amount(m[1]); min = Math.round(v * 0.75); max = Math.round(v * 1.25); });
  if (!hit || max == null) {
    take(new RegExp(`(?:\\b(?:under|below|less than|lesser than|within|upto|up to|max(?:imum)?|budget(?: of| is)?|not more than|cheaper than|at most|no more than)|<=?)\\s*${NUM}`), (m) => { max = amount(m[1]); });
  }
  if (min == null) take(new RegExp(`(?:\\b(?:above|over|more than|at least|min(?:imum)?|greater than|starting (?:from|at))|>=?)\\s*${NUM}`), (m) => { min = amount(m[1]); });
  if (min == null && max == null && currencyHit) { max = amount(currencyHit[1]); t = t.replace(new RegExp(NUM), " "); }
  if (min != null && max != null && min > max) [min, max] = [max, min];
  return { text: t, min, max };
}

const singulars = (w: string): string[] => { const out = [w]; if (w.endsWith("ies")) out.push(w.slice(0, -3) + "y"); if (w.endsWith("es")) out.push(w.slice(0, -2)); if (w.endsWith("s")) out.push(w.slice(0, -1)); return out; };
const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

export interface Parsed {
  rawText: string;
  tokens: string[];
  filters: ProductQuery;
  categoryName?: string;
  hasConstraint: boolean;
  /** Which constraint groups the user actually asked for (used for honest "relaxed" notes). */
  asked: { price: boolean; color: boolean; category: boolean; q: boolean };
}

export function parseShopperText(index: CatalogIndex, text: string): Parsed {
  const price = extractPrice(text);
  let t = price.text;
  const f: ProductQuery = {};
  if (price.min != null) f.minPrice = price.min;
  if (price.max != null) f.maxPrice = price.max;
  const disc = /(\d{1,2})\s*%\s*(?:off|discount)/.exec(t);
  if (disc) { f.minDiscount = Number(disc[1]); t = t.replace(disc[0], " "); }
  if (RATED_WORDS.test(t)) { f.minRating = 4; f.sort = "popularity"; t = t.replace(RATED_WORDS, " "); }
  if (DEAL_WORDS.test(t)) { f.sort ??= "discount"; t = t.replace(DEAL_WORDS, " "); }
  if (POPULAR_WORDS.test(t)) { f.sort ??= "popularity"; t = t.replace(POPULAR_WORDS, " "); }
  if (SORT_WORDS.test(t)) { f.sort ??= "price-asc"; t = t.replace(SORT_WORDS, " "); }
  if (PREMIUM_WORDS.test(t)) { f.sort ??= "price-desc"; t = t.replace(PREMIUM_WORDS, " "); }
  if (NEW_WORDS.test(t)) { f.sort ??= "newest"; t = t.replace(NEW_WORDS, " "); }
  // colours come from the real catalogue facets (grounded)
  const colors = index.query({ limit: 1, facets: true }).facets?.colors ?? [];
  const words = norm(t).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const wantColors: string[] = [];
  const colorWords = new Set<string>();
  for (const c of colors) {
    const cn = norm(c.value);
    if (!cn) continue;
    if (words.includes(cn)) { wantColors.push(c.value); colorWords.add(cn); continue; }
    const hit = cn.split(/[^a-z0-9]+/).find((w) => w.length >= 3 && words.includes(w)); // "red" matches "Coral Red"
    if (hit) { wantColors.push(c.value); colorWords.add(hit); }
  }
  if (wantColors.length) f.color = wantColors.slice(0, 3);
  let tokens = words.filter((w) => !STOP.has(w) && !colorWords.has(w) && !/^\d+$/.test(w) && w.length > 1);
  let categoryName: string | undefined;
  if (tokens.length) {
    const tryCat = (q: string) => index.searchCategories(q, 1)[0];
    let hit = tryCat(tokens.join(" "));
    if (!hit) for (const w of [...tokens].sort((a, b) => b.length - a.length)) { for (const v of singulars(w)) { hit = tryCat(v); if (hit) break; } if (hit) break; }
    if (hit) {
      f.category = hit.handle; categoryName = hit.name;
      const nameWords = norm(hit.path.join(" ")).split(/[^a-z0-9]+/);
      tokens = tokens.filter((w) => ![...singulars(w), w + "s", w + "es"].some((s) => nameWords.includes(s)));
    }
  }
  if (tokens.length) f.q = tokens.join(" ");
  return { rawText: text, tokens, filters: f, categoryName, hasConstraint: Object.keys(f).length > 0, asked: { price: price.min != null || price.max != null, color: !!wantColors.length, category: !!categoryName, q: !!f.q } };
}

export interface SearchOutcome { items: Product[]; total: number; used: ProductQuery; relaxed: string[] }
/** Query with progressive relaxation so the shopper always gets something useful; records what was dropped so we can say so. */
export function searchWithRelax(index: CatalogIndex, f: ProductQuery, limit = 6): SearchOutcome {
  const run = (q: ProductQuery) => { const r = index.query({ ...q, limit }); return { items: r.items.filter(isActive), total: r.total }; };
  const steps: { drop: string[]; q: ProductQuery }[] = [];
  const cur: ProductQuery = { ...f };
  const dropped: string[] = [];
  steps.push({ drop: [], q: { ...cur, inStock: true } });
  steps.push({ drop: [], q: { ...cur } });
  if (f.q && (f.category || f.color || f.minPrice != null || f.maxPrice != null)) { delete cur.q; dropped.push("keywords"); steps.push({ drop: [...dropped], q: { ...cur } }); }
  if (f.color) { delete cur.color; dropped.push("colour"); steps.push({ drop: [...dropped], q: { ...cur } }); }
  if (f.minPrice != null || f.maxPrice != null) { delete cur.minPrice; delete cur.maxPrice; delete cur.minDiscount; delete cur.minRating; dropped.push("price"); steps.push({ drop: [...dropped], q: { ...cur } }); }
  for (const s of steps) { const r = run(s.q); if (r.items.length) return { ...r, used: s.q, relaxed: s.drop }; }
  if (f.q) { const r = index.suggest(f.q, limit).filter(isActive); if (r.length) return { items: r, total: r.length, used: { q: f.q }, relaxed: ["filters"] }; }
  return { items: [], total: 0, used: f, relaxed: [] };
}

/* ------------------------------------------------------------------ reply helpers */
const money = (p: Product) => formatMoney(p.price, p.currency);
const label = (p: Product) => cleanData(p.title, 70);
const bullet = (p: Product) => `• ${label(p)} — ${money(p)}${p.discountPercent >= 5 ? ` (${p.discountPercent}% off)` : ""}${p.rating ? ` ★${p.rating.toFixed(1)}` : ""}`;
const round = (n: number) => (n >= 5000 ? Math.round(n / 1000) * 1000 : n >= 1000 ? Math.round(n / 500) * 500 : n >= 200 ? Math.round(n / 100) * 100 : Math.max(10, Math.round(n / 10) * 10));
const clip = (s: string) => (s.length > 78 ? s.slice(0, 77) + "…" : s);
const pickBy = <T,>(seed: string, a: T[]): T => a[[...seed].reduce((x, c) => x + c.charCodeAt(0), 0) % a.length];

function filterAction(used: ProductQuery, ctx: ShopperCtx): ShopperAction | null {
  const p: AssistantFilters = {};
  if (used.q) p.q = used.q;
  if (used.category) p.category = used.category;
  if (used.color) p.color = used.color;
  if (used.minPrice != null) p.minPrice = used.minPrice;
  if (used.maxPrice != null) p.maxPrice = used.maxPrice;
  if (used.minDiscount != null) p.minDiscount = used.minDiscount;
  if (used.minRating != null) p.minRating = used.minRating;
  if (used.inStock) p.inStock = true;
  if (used.sort) p.sort = used.sort;
  if (!Object.keys(p).length) return null;
  void ctx;
  return { type: "apply_filters", payload: p, label: "Show these in the store" };
}

function chipsFor(items: Product[], catName: string | undefined, used: ProductQuery): string[] {
  const chips: string[] = [];
  const what = catName ?? (used.q ? cleanData(used.q, 30) : "");
  const sub = what ? `${what} ` : "Best picks ";
  if (used.maxPrice == null && items.length) {
    const sorted = items.map((p) => p.price).sort((a, b) => a - b);
    chips.push(`${sub}under ${formatMoney(round(sorted[Math.floor(sorted.length / 2)]), items[0].currency)}`.trim());
  }
  if (!used.color) { const cs = [...new Set(items.flatMap((p) => p.options.filter((o) => /^colou?rs?$/i.test(o.name)).flatMap((o) => o.values)))].slice(0, 2); for (const c of cs) chips.push(clip(`${what || "Options"} in ${c}`)); }
  if (used.sort !== "price-asc") chips.push(clip(`Cheapest ${what || "picks"}`));
  if (items.length >= 2) chips.push("Compare the top 2");
  return chips.map(clip).slice(0, 4);
}

const base = (reply: string, extra: Partial<ShopperReply> = {}): ShopperReply => ({ reply, mode: "demo", ...extra });

/* ------------------------------------------------------------------ intents */
const RE = {
  pay: /\b(pay for|pay now|pay it|pay on my behalf|pay for me|make (the )?payment|do (the )?payment|complete (the |my )?(payment|order|purchase)|place (the |my )?order|confirm (the |my )?order|go ahead and (pay|buy|order)|buy (it )?now|charge (my|the) card|proceed to pay)\b|^\s*pay\W*$/i,
  payInfo: /\b(payment (methods?|options?|modes?)|cash on delivery|\bcod\b|\bupi\b|how (can|do) i pay|do you accept)\b/i,
  ship: /\b(shipping|delivery|deliver|dispatch|free ship)\b/i,
  greet: /^\s*(hi+|hello+|hey+|hola|namaste|yo|good (morning|afternoon|evening)|sup)\b/i,
  checkout: /\b(check ?out|my cart|view cart|go to cart|proceed)\b/i,
  add: /\b(add|put|i('ll| will) take|buy)\b/i,
  compare: /\b(compare|comparison|versus|vs\.?|difference between|which (one )?is better)\b/i,
  similar: /\b(similar|alternatives?|goes? (well )?with|pairs? with|match(es|ing)?|complete (the )?look|go with|related|something like (this|it))\b/i,
  about: /\b(tell me (more )?about|about (this|it)|is (this|it) (good|worth)|review|material|fabric|size|fit|available|in stock|details?|describe|how is)\b/i,
  help: /\b(help|what can you do|how does this work)\b/i,
  express: /\b(express|fast(er)? delivery|quick delivery|next day)\b/i,
  standard: /\bstandard (shipping|delivery)\b/i,
};

export interface DemoEnv extends ToolEnv { ctx: ShopperCtx }

function cardsOf(items: Product[]): { products: string[]; cards: ProductCard[] } { return { products: items.map((p) => p.id), cards: items.map(toCard) }; }

function cartHint(env: DemoEnv): string {
  const ids = env.ctx.cartItemIds;
  if (!ids.length) return "";
  const prods = env.index.byIds(ids).filter(isActive);
  const sub = prods.reduce((s, p) => s + p.price, 0);
  const free = env.tenant.config.freeShippingOver;
  if (free > 0 && sub > 0 && sub < free) return ` Your cart is about ${formatMoney(Math.ceil(free - sub), env.tenant.config.currency)} away from free shipping.`;
  return "";
}

export function demoShopperReply(env: DemoEnv, userText: string): ShopperReply {
  const { index, tenant, ctx } = env;
  const text = cleanData(userText, 500);
  const lower = text.toLowerCase();
  const inCtx = ctx.productId ? index.get(ctx.productId) : undefined;
  const ctxProduct = isActive(inCtx) ? inCtx : undefined;

  /* --- payment boundary: same tool path as the LLM loop --- */
  if (RE.pay.test(lower) && !RE.payInfo.test(lower)) {
    const r = runShopperTool(env, "complete_payment", {});
    const uiSteps: UiStep[] = [];
    const prep = runShopperTool(env, "prepare_checkout", {});
    if (prep.uiStep) uiSteps.push(prep.uiStep);
    if (r.refused) return base(`${PAYMENT_REFUSAL_MESSAGE}${cartHint(env)}`, { suggestions: ["Show my cart", "Which shipping options do you have?", "What payment methods work?"], uiSteps });
    if (r.uiStep) uiSteps.push(r.uiStep);
    return base(r.message ?? "Handing over to checkout.", { uiSteps });
  }
  if (RE.payInfo.test(lower)) {
    const m = tenant.config.paymentMethods.map((x) => ({ cod: "cash on delivery", mock: "test payment", razorpay: "UPI/cards (Razorpay)" }[x] ?? x));
    return base(`You can pay with ${m.join(", ") || "the options shown at checkout"}. I can fill in your address and shipping, but the final payment is always your tap.`, { suggestions: ["Show me best sellers", "What's the delivery charge?"] });
  }
  if (RE.ship.test(lower) && !RE.checkout.test(lower)) {
    const c = tenant.config;
    return base(`Shipping is ${formatMoney(c.shippingFlat, c.currency)} flat${c.freeShippingOver > 0 ? `, free on orders over ${formatMoney(c.freeShippingOver, c.currency)}` : ""}. Express delivery adds ${formatMoney(c.expressExtra, c.currency)}.${cartHint(env)} Want me to find something to reach free shipping?`, { suggestions: ["Show me best sellers", "Cheapest options", "New arrivals"] });
  }

  /* --- checkout helper: address / shipping from the message, via tools --- */
  const pin = /\b(?:pin ?code|pin|zip)\D{0,6}(\d{6})\b/i.exec(text) ?? (/\b(\d{6})\b/.exec(text) && RE.checkout.test(lower) ? /\b(\d{6})\b/.exec(text) : null);
  const phone = /\b(?:phone|mobile|number|call me on)\D{0,6}(\+?\d[\d\s-]{8,14})/i.exec(text);
  if (pin || phone || RE.express.test(lower) || RE.standard.test(lower)) {
    const uiSteps: UiStep[] = [];
    const done: string[] = [];
    if (pin) { const r = runShopperTool(env, "set_address_field", { field: "pincode", value: pin[1] }); if (r.uiStep) { uiSteps.push(r.uiStep); done.push(`pincode ${pin[1]}`); } }
    if (phone) { const r = runShopperTool(env, "set_address_field", { field: "phone", value: phone[1].trim() }); if (r.uiStep) { uiSteps.push(r.uiStep); done.push("your phone number"); } }
    if (RE.express.test(lower)) { const r = runShopperTool(env, "pick_shipping", { method: "express" }); if (r.uiStep) { uiSteps.push(r.uiStep); done.push("express shipping"); } }
    else if (RE.standard.test(lower)) { const r = runShopperTool(env, "pick_shipping", { method: "standard" }); if (r.uiStep) { uiSteps.push(r.uiStep); done.push("standard shipping"); } }
    if (done.length) {
      const prep = runShopperTool(env, "prepare_checkout", {}); if (prep.uiStep && ctx.cartItemIds.length) uiSteps.push(prep.uiStep);
      return base(`Done, I've set ${done.join(" and ")}. Anything else to fill in? When you're happy, review your order and tap Pay yourself.`, { uiSteps, suggestions: ["Express delivery", "Show my cart", "What payment methods work?"] });
    }
  }

  if (RE.greet.test(lower) && parseShopperText(index, text).tokens.length === 0) {
    const feat = index.query({ limit: 4, sort: "featured", inStock: true }).items.filter(isActive);
    const cats = index.tree(null, 0).slice(0, 3).map((c) => c.name);
    return base(`Hi there! I'm the ${cleanData(tenant.name, 40)} shopping assistant. Tell me what you're after (like "black sneakers under ₹2,000") and I'll find it. Here are a few popular picks to start.`, { ...cardsOf(feat), suggestions: [...cats.map((c) => clip(`Show me ${c}`)), "Best sellers"].slice(0, 4), actions: feat[0] ? [{ type: "open_product", payload: { productId: feat[0].id }, label: "Open the first pick" }] : [] });
  }
  if (RE.help.test(lower)) return base("I can search by what you describe (category, colour, budget), compare products, suggest what goes together, line up items for your cart and prepare checkout. I can't pay for you. What are you shopping for?", { suggestions: ["Best sellers", "New arrivals", "Deals under ₹1,000"] });

  /* --- compare --- */
  if (RE.compare.test(lower)) {
    let pool: Product[] = [];
    if (ctxProduct) pool.push(ctxProduct);
    const parsed = parseShopperText(index, text.replace(RE.compare, " "));
    const found = parsed.hasConstraint ? searchWithRelax(index, parsed.filters, 4).items : [];
    for (const p of found) if (!pool.some((x) => x.id === p.id)) pool.push(p);
    if (pool.length < 2 && ctxProduct) pool = [ctxProduct, ...index.related(ctxProduct, 2).filter(isActive)];
    pool = pool.slice(0, 3);
    if (pool.length >= 2) {
      const rows = pool.map((p) => `• ${label(p)}: ${money(p)}${p.rating ? `, ★${p.rating.toFixed(1)}` : ""}${p.material ? `, ${cleanData(p.material, 30)}` : ""}${inStock(p) ? "" : ", out of stock"}`);
      const cheapest = [...pool].sort((a, b) => a.price - b.price)[0];
      const best = [...pool].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))[0];
      return base(`Here's a quick side-by-side:\n${rows.join("\n")}\nCheapest is ${label(cheapest)}${best.rating ? `; best rated is ${label(best)}` : ""}. Want me to line one up for your cart?`, { ...cardsOf(pool), suggestions: [clip(`Add ${label(best)} to cart`), "Show similar options"], actions: [{ type: "open_product", payload: { productId: best.id }, label: `Open ${label(best).slice(0, 30)}` }] });
    }
  }

  /* --- similar / goes with / cart pairing --- */
  const cartProd = ctx.cartItemIds.length ? env.index.byIds(ctx.cartItemIds).filter(isActive)[0] : undefined;
  if (RE.similar.test(lower) || (RE.checkout.test(lower) && cartProd)) {
    const anchor = ctxProduct ?? cartProd;
    if (anchor) {
      const rel = [...index.byIds(anchor.relatedHandles ?? []), ...index.related(anchor, 6)].filter(isActive).filter((p, i, a) => p.id !== anchor.id && a.findIndex((x) => x.id === p.id) === i).slice(0, 5);
      if (rel.length) {
        const checkout = RE.checkout.test(lower) ? runShopperTool(env, "prepare_checkout", {}).uiStep : undefined;
        return base(`${checkout ? `Your cart is ready to review.${cartHint(env)} ` : ""}These go well with ${label(anchor)}:\n${rel.slice(0, 3).map(bullet).join("\n")}\nShall I add one?`, { ...cardsOf(rel), suggestions: [clip(`Add ${label(rel[0])} to cart`), "Compare the top 2", "Cheaper options"], uiSteps: checkout ? [checkout] : undefined, actions: [{ type: "open_product", payload: { productId: rel[0].id }, label: "Open the first pick" }] });
      }
    }
  }
  if (RE.checkout.test(lower) && !ctx.cartItemIds.length) return base("Your cart is empty for now. Tell me what you're looking for and I'll fill it with good options.", { suggestions: ["Best sellers", "New arrivals", "Deals"] });

  /* --- about this product --- */
  if (ctxProduct && ctx.page === "product" && RE.about.test(lower) && !RE.add.test(lower)) {
    const p = ctxProduct;
    const sizes = p.options.filter((o) => /^sizes?$/i.test(o.name)).flatMap((o) => o.values).slice(0, 8).map((v) => cleanData(v, 20));
    const bits = [`${label(p)} is ${money(p)}${p.discountPercent >= 5 ? ` (${p.discountPercent}% off)` : ""}`, p.rating ? `rated ★${p.rating.toFixed(1)}${p.ratingCount ? ` by ${p.ratingCount} shoppers` : ""}` : "", p.material ? `made of ${cleanData(p.material, 50)}` : "", sizes.length ? `available in ${sizes.join(", ")}` : "", inStock(p) ? "in stock" : "currently out of stock"].filter(Boolean);
    const rel = index.related(p, 4).filter(isActive);
    return base(`${bits.join(", ")}. ${cleanData(p.shortDescription ?? "", 160)} Want me to add it to your cart or show similar options?`.replace(/\s+/g, " "), { ...cardsOf([p, ...rel.slice(0, 3)]), suggestions: ["Add this to cart", "Show similar options", "Cheaper alternatives"].slice(0, 4), actions: inStock(p) ? [{ type: "add_to_cart", payload: { productId: p.id, ...(p.variants.length === 1 ? { variantId: p.variants[0].id } : {}), qty: 1 }, label: "Add to cart" }] : [] });
  }

  /* --- add to cart (suggestion the UI executes) --- */
  if (RE.add.test(lower)) {
    let target: Product | undefined = ctxProduct;
    const parsed = parseShopperText(index, text.replace(/\b(add|put|buy|to|into|in)\b.*?\b(cart|bag|basket)\b|\badd\b|\bto cart\b|\bthis\b|\bit\b/gi, " "));
    if (parsed.hasConstraint) target = searchWithRelax(index, parsed.filters, 3).items[0] ?? target;
    if (target) {
      const r = runShopperTool(env, "add_to_cart", { productId: target.id });
      if (r.ok && r.action) {
        const needVariant = !(r.action.payload as any).variantId;
        return base(`${needVariant ? `Good choice. ${label(target)} comes in a few options, so pick yours and I'll add it` : `Lined up ${label(target)} (${money(target)}) for your cart. Tap the button to confirm`}. ${cartHint(env)} Need anything to go with it?`.replace(/\s+/g, " "), { ...cardsOf([target]), actions: [needVariant ? { type: "open_product", payload: { productId: target.id }, label: "Choose options" } : r.action], suggestions: ["Show similar options", "Take me to checkout", "What goes well with this?"] });
      }
      if (!r.ok) return base(`${r.message ?? "I couldn't add that."} Want me to find something similar?`, { ...cardsOf([target]), suggestions: ["Show similar options"] });
    }
  }

  /* --- default: search --- */
  let parsed = parseShopperText(index, text);
  if (!parsed.hasConstraint && !parsed.tokens.length) {
    // nothing parseable: inherit the listing the shopper is looking at
    const cf = ctx.filters;
    if (cf.category || cf.q) parsed = { ...parsed, filters: { ...cf } as ProductQuery, hasConstraint: true };
    else return base("Tell me a little more: what are you shopping for, and roughly what budget? For example \"white sneakers under ₹2,000\".", { suggestions: ["Best sellers", "New arrivals", "Deals"] });
  } else if (!parsed.filters.category && !parsed.filters.q && ctx.filters.category && (parsed.filters.maxPrice != null || parsed.filters.color || parsed.filters.sort)) {
    parsed.filters.category = ctx.filters.category; // "cheaper ones" / "in red" refine the current listing
  }
  const out = searchWithRelax(index, parsed.filters, 6);
  if (!out.items.length) {
    const cats = index.tree(null, 0).slice(0, 4).map((c) => c.name);
    return base(`I couldn't find a match for that in this store. You could try a broader term, or browse ${cats.join(", ")}. What else are you looking for?`, { suggestions: cats.slice(0, 3).map((c) => clip(`Show me ${c}`)).concat(["Best sellers"]).slice(0, 4) });
  }
  const top = out.items;
  const what = parsed.categoryName ?? (parsed.filters.q ? cleanData(parsed.filters.q, 40) : "picks");
  const notes: string[] = [];
  if (out.relaxed.length) {
    // Say what we let go of in plain words: "No exact match for “festive” in that budget, so here are the closest Kurtas."
    const q = parsed.filters.q ? cleanData(parsed.filters.q, 40) : "";
    const missed = out.relaxed.map((r) => (r === "keywords" ? (q ? `“${q}”` : "every word") : r === "colour" ? "that colour" : r === "price" ? "that budget" : "all of that"));
    notes.push(`No exact match for ${missed.join(" in ")}, so here are the closest ${what}.`);
  }
  const sortNote = parsed.filters.sort === "price-asc" ? "lowest price first" : parsed.filters.sort === "price-desc" ? "premium first" : parsed.filters.sort === "discount" ? "biggest discounts first" : parsed.filters.sort === "popularity" ? "most popular first" : parsed.filters.sort === "newest" ? "newest first" : "";
  const priceNote = parsed.filters.maxPrice != null ? ` under ${formatMoney(parsed.filters.maxPrice, top[0].currency)}` : parsed.filters.minPrice != null ? ` above ${formatMoney(parsed.filters.minPrice, top[0].currency)}` : "";
  const colorNote = parsed.filters.color?.length && !out.relaxed.includes("colour") ? ` in ${parsed.filters.color.join("/")}` : "";
  const intro = notes.length ? notes[0] : `${pickBy(text, ["Great choice!", "Nice, I found some good ones.", "Here's what I'd look at."])} ${out.total} ${out.total === 1 ? "match" : "matches"} for ${what}${colorNote}${priceNote}${sortNote ? `, ${sortNote}` : ""}:`;
  const deal = top.find((p) => p.discountPercent >= 20);
  const tail = deal ? ` Tip: ${label(deal)} is ${deal.discountPercent}% off right now.` : "";
  const ask = pickBy(text, ["Want me to narrow it down by colour or budget?", "Should I compare the top two, or add one to your cart?", "Tell me your budget or favourite colour and I'll refine this."]);
  const acts: ShopperAction[] = [];
  const fa = out.relaxed.length ? null : filterAction(out.used, ctx);
  if (fa) acts.push(fa);
  acts.push({ type: "open_product", payload: { productId: top[0].id }, label: `Open ${label(top[0]).slice(0, 30)}` });
  return base(`${intro}\n${top.slice(0, 3).map(bullet).join("\n")}\n${[tail.trim(), cartHint(env).trim(), ask].filter(Boolean).join(" ")}`, { ...cardsOf(top), actions: acts.slice(0, 4), suggestions: chipsFor(top, parsed.categoryName, out.used) });
}

export { compact };
