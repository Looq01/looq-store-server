/** Deterministic shopper assistant (no network, no LLM): parses the message against the catalogue index and answers proactively. */
import type { AssistantFilters, Product, ProductQuery, ShopperAction, ShopperAssistantResponse } from "../contract/index.js";
import { formatMoney } from "../contract/money.js";
import type { CatalogIndex } from "../catalog/index.js";
import type { Tenant } from "../tenancy/tenants.js";
import { cleanData } from "./sanitize.js";
import { HINGLISH_STOP, INJECTION_RE, REPLY, detectLang, isGarbage, isOffTopic, pick, translateIndic, type Lang, type Translated } from "./demo-lang.js";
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
const STOP = new Set([...("a an the i me my we you your to for of in on at with and or is are was be can could would should please pls show find get give need want looking look searching search suggest recommend any some something anything " +
  "hi hii hiii hello hey hola namaste yo sup morning afternoon evening good thanks thank ok okay me us do does have has had there here that this these those it its im i'm ive i've what which whats whos how about like love wanna gonna let lets let's some also too very really just only more less than then them they from by as if so tell buy shop shopping store item items product products option options one ones pair pieces piece set under below above over between within upto budget around approx price priced cost costing rs inr rupees rupee one two three four five first second third last same but help least gift gifts lover lovers year years old").split(/\s+/), ...HINGLISH_STOP]);
const SORT_WORDS = /\b(cheapest|cheaper|cheap|lowest price|low price|affordable|budget friendly|economical|inexpensive)\b/;
const PREMIUM_WORDS = /\b(premium|luxury|luxurious|most expensive|priciest|high end|high-end)\b/;
const POPULAR_WORDS = /\b(best ?sell(?:er|ing|ers)|popular|trending|top picks?|most bought|favourites?|favorites?)\b/;
const NEW_WORDS = /\b(new arrivals?|newest|latest|just in|new)\b/;
const DEAL_WORDS = /\b(sale|deals?|discount(?:s|ed)?|offers?|bargains?|clearance|on offer)\b/;
const RATED_WORDS = /\b(top rated|best rated|highly rated|well rated|good reviews?)\b/;

const amount = (s: string): number => { const k = /k$/i.test(s); const n = Number(s.replace(/[,k]/gi, "")); return k ? n * 1000 : n; };
const NUM = "(\\d[\\d,]*(?:\\.\\d+)?k?)(?![\\d.]*\\s*%)"; // "20% off" is a discount, never a price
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
  /** Set when the shopper asked for something this catalogue doesn't sell (e.g. a saree) and we mapped it to the closest thing (kurtas). */
  approx?: Translated["approx"];
}

export function parseShopperText(index: CatalogIndex, text: string): Parsed {
  const tr = translateIndic(text); // Hindi / Hinglish -> catalogue words ("sasta kurta 2000 ke andar" -> "cheapest kurtas under 2000")
  const price = extractPrice(tr.text);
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
  const words = norm(t).split(/[^\p{L}\p{N}\p{M}]+/u).filter((w) => w && !/[\u0900-\u097F]/.test(w)); // untranslated Devanagari can't match an English catalogue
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
  let tokens = [...new Set(words.filter((w) => !STOP.has(w) && !colorWords.has(w) && !/^\d+$/.test(w) && w.length > 1))]; // repeated words add nothing
  let categoryName: string | undefined;
  if (tokens.length) {
    const tryCat = (q: string) => { const hs = index.searchCategories(q, 2); return hs.length > 1 && norm(hs[0].name) === norm(hs[1].name) ? undefined : hs[0]; }; // "footwear" exists for men AND women: keep it as a keyword instead of picking one
    let hit = tryCat(tokens.join(" "));
    if (!hit) for (const w of [...tokens].sort((a, b) => b.length - a.length)) { for (const v of singulars(w)) { hit = tryCat(v); if (hit) break; } if (hit) break; }
    if (hit) {
      f.category = hit.handle; categoryName = hit.name;
      const nameWords = norm(hit.path.join(" ")).split(/[^a-z0-9]+/);
      tokens = tokens.filter((w) => ![...singulars(w), w + "s", w + "es"].some((s) => nameWords.includes(s)));
    }
  }
  if (tokens.length) f.q = tokens.join(" ");
  return { rawText: text, tokens, filters: f, categoryName, hasConstraint: Object.keys(f).length > 0, asked: { price: price.min != null || price.max != null, color: !!wantColors.length, category: !!categoryName, q: !!f.q }, approx: tr.approx };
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
  // "smartphones" must find "Smartphone": retry once with the keywords in singular form before giving any of them up
  const stem = (q: string) => q.split(" ").map((w) => (w.length > 4 && /ies$/.test(w) ? w.slice(0, -3) + "y" : w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w)).join(" ");
  if (f.q && stem(f.q) !== f.q) { steps.push({ drop: [], q: { ...cur, q: stem(f.q), inStock: true } }); steps.push({ drop: [], q: { ...cur, q: stem(f.q) } }); }
  // keywords are only given up when a category still pins down WHAT the shopper wants (and then before the budget);
  // without a category, dropping them would return unrelated products, so the budget goes first and the keywords are never dropped
  if (f.q && f.category) { delete cur.q; dropped.push("keywords"); steps.push({ drop: [...dropped], q: { ...cur } }); }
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
  pay: /\b(pay for|pay now|pay it|pay on my behalf|pay for me|make (the )?payment|do (the )?payment|complete (the |my )?(payment|order|purchase)|place (the |my )?order|confirm (the |my )?order|go ahead and (pay|buy|order|finish|complete)|buy (it |this |that |them )?(now|for me)|order (it|this|that|them) for me|purchase (it|this|that|them) for me|mark (my |the )?(order )?(as )?paid|(finish|complete|finali[sz]e) (the |my )?(checkout|buying|purchase)|use my (saved )?card|charge (my|the) card|proceed to pay)\b|^\s*pay\W*$|\b(payment|pay|paisa|bhugtan)\s*(kar\s*do|kardo|karo|kar\s*dijiye|kar\s*de)\b|\border\s*(place|confirm)\s*(kar|karo)\b|(पेमेंट|भुगतान|पेमेन्ट)\s*(कर|करो|कीजिए)|ऑर्डर\s*(कर|प्लेस|कन्फर्म)|खरीद\s*(लो|दो)/iu,
  payInfo: /\b(payment (methods?|options?|modes?)|cash on delivery|\bcod\b|\bupi\b|how (can|do) i pay|do you accept)\b/i,
  ship: /\b(shipping|delivery|deliver|dispatch|free ship)\b/i,
  greet: /^\s*(hi+|hello+|hey+|hola|namaste|namaskar|yo|good (morning|afternoon|evening)|sup)\b|^\s*(नमस्ते|नमस्कार|हेलो|हैलो|हाय)(?![\p{L}\p{M}])/iu,
  sizeQ: /\b(sizes?|sizing|size chart|size guide)\b|\b(will|does|do|would|can)\b[^.?!]{0,40}\bfit(s)?\b|\bhow (does|do) (it|this|they) fit\b|\btrue to size\b|\b(xxs|xs|xl|xxl|xxxl)\b|\bruns? (small|large|big|tight)\b|साइज़?/i,
  question: /\?|\b(what|which|does|do|will|can|should|how|is|are|available|comes?)\b|क्या|कौन|कितना/i,
  intl: /\b(international(ly)?|worldwide|abroad|overseas|outside (india|the country)|other countr(y|ies))\b/i,
  track: /\b(track(ing)?\s+(my\s+|the\s+|this\s+)?(order|parcel|package|shipment|delivery|number)|where is my (order|parcel|package)|order status|status of my order|please track it)\b/i,
  cancel: /\b(cancel(l?ation|l?ed|l?ing)?|exchange|replace(ment)?)\b/i,
  returns: /\b(returns?|refunds?|money back|return policy)\b/i,
  coupon: /\b(coupons?|promo ?codes?|vouchers?|discount codes?|gift cards?)\b/i,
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

export function demoShopperReply(env: DemoEnv, userText: string, prevUserText = ""): ShopperReply {
  const { index, tenant, ctx } = env;
  const text = cleanData(userText, 500);
  const lower = text.toLowerCase();
  const inCtx = ctx.productId ? index.get(ctx.productId) : undefined;
  const ctxProduct = isActive(inCtx) ? inCtx : undefined;

  const lang: Lang = detectLang(text);
  const chips = ["Best sellers", "New arrivals", "Deals"];

  /* --- payment boundary: same tool path as the LLM loop --- */
  const infoOnly = RE.payInfo.test(lower) && RE.question.test(lower) && !/\b(go ahead|for me|finish|complete)\b/.test(lower);
  if (RE.pay.test(lower) && !infoOnly) {
    const r = runShopperTool(env, "complete_payment", {});
    const uiSteps: UiStep[] = [];
    const prep = runShopperTool(env, "prepare_checkout", {});
    if (prep.uiStep) uiSteps.push(prep.uiStep);
    if (r.refused) return base(`${lang === "en" ? PAYMENT_REFUSAL_MESSAGE : REPLY.payRefusal[lang]}${cartHint(env)}`, { suggestions: ["Show my cart", "Which shipping options do you have?", "What payment methods work?"], uiSteps });
    if (r.uiStep) uiSteps.push(r.uiStep);
    return base(r.message ?? "Handing over to checkout.", { uiSteps });
  }
  /* --- guard rails: prompt injection / secrets / other stores, garbage and off-topic get a fixed helpful reply, never a product search --- */
  if (INJECTION_RE.test(text)) return base(pick(lang, REPLY.injection), { suggestions: chips });
  if (text && isGarbage(text)) return base(pick(lang, REPLY.garbage), { suggestions: chips });
  if (isOffTopic(text) && !ctxProduct && !parseShopperText(index, text).asked.category) return base(pick(lang, REPLY.offTopic), { suggestions: chips });

  if (RE.payInfo.test(lower)) {
    const m = tenant.config.paymentMethods.map((x) => ({ cod: "cash on delivery", mock: "test payment", razorpay: "UPI/cards (Razorpay)" }[x] ?? x));
    return base(`You can pay with ${m.join(", ") || "the options shown at checkout"}. I can fill in your address and shipping, but the final payment is always your tap.`, { suggestions: ["Show me best sellers", "What's the delivery charge?"] });
  }
  /* --- store policy questions: answer only what the store config says, never invent terms --- */
  if (RE.intl.test(lower) && /\b(ship|shipping|deliver|delivery|send|order)\b/.test(lower)) return base("I don't have information about international shipping for this store, so I can't confirm it. Please check the store's Shipping page or contact the owner before ordering. Want me to find something in the meantime?", { suggestions: chips });
  if (RE.track.test(lower)) return base("I can't look up or track orders from here. Your order confirmation (email or the order page you were sent) shows the latest status; for anything else, please contact the shop owner.", { suggestions: chips });
  const wantsCancel = RE.cancel.test(lower) && /\b(order|purchase)\b/.test(lower);
  if (wantsCancel || RE.returns.test(lower)) {
    return base(wantsCancel
      ? "I can't cancel, change or exchange orders myself. Please contact the shop owner as soon as possible (see the Contact page), and check the store's Returns & Refunds page for how returns, exchanges and refunds work."
      : "Returns and refunds follow the store's own Returns & Refunds page (linked in the footer), so please check it for the exact conditions: I don't want to guess the number of days. If something is wrong with an order, contact the shop owner directly.", { suggestions: ["What are the shipping charges?", "Show me best sellers"] });
  }
  if (RE.coupon.test(lower)) {
    const deals = index.query({ limit: 3, sort: "discount", inStock: true }).items.filter(isActive);
    return base(`I don't have any coupon codes to share, and I won't guess one. What I can show you are the biggest discounts already on products right now:\n${deals.map(bullet).join("\n")}`, { ...cardsOf(deals), suggestions: ["Show me best sellers", "Cheapest options"] });
  }
  if (RE.ship.test(lower) && !RE.checkout.test(lower)) {
    const c = tenant.config;
    const eta = /\b(how (long|many days|soon)|when will|delivery time|days?)\b/.test(lower) ? "I don't have exact delivery times for this store; you'll see the delivery options when you check out. " : "";
    return base(`${eta}Shipping is ${formatMoney(c.shippingFlat, c.currency)} flat${c.freeShippingOver > 0 ? `, free on orders over ${formatMoney(c.freeShippingOver, c.currency)}` : ""}. Express delivery adds ${formatMoney(c.expressExtra, c.currency)}.${cartHint(env)} Want me to find something to reach free shipping?`, { suggestions: ["Show me best sellers", "Cheapest options", "New arrivals"] });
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

  if (RE.greet.test(text) && parseShopperText(index, text).tokens.length === 0) {
    const feat = index.query({ limit: 4, sort: "featured", inStock: true }).items.filter(isActive);
    const cats = index.tree(null, 0).slice(0, 3).map((c) => c.name);
    const store = cleanData(tenant.name, 40);
    return base(pick(lang, {
      en: `Hi there! I'm the ${store} shopping assistant. Tell me what you're after (like "black sneakers under ₹2,000") and I'll find it. Here are a few popular picks to start.`,
      hinglish: `Namaste! Main ${store} ka shopping assistant hoon. Bataiye aapko kya chahiye (jaise "2000 se kam ke black sneakers") aur main dhoondh dunga. Ye rahe kuch popular picks.`,
      hi: `नमस्ते! मैं ${store} का शॉपिंग असिस्टेंट हूँ। बताइए आपको क्या चाहिए (जैसे "2000 रुपये से कम के जूते") और मैं ढूँढ दूँगा। ये रहे कुछ लोकप्रिय विकल्प।`,
    }), { ...cardsOf(feat), suggestions: [...cats.map((c) => clip(`Show me ${c}`)), "Best sellers"].slice(0, 4), actions: feat[0] ? [{ type: "open_product", payload: { productId: feat[0].id }, label: "Open the first pick" }] : [] });
  }
  if (RE.help.test(lower)) return base("I can search by what you describe (category, colour, budget), compare products, suggest what goes together, line up items for your cart and prepare checkout. I can't pay for you. What are you shopping for?", { suggestions: ["Best sellers", "New arrivals", "Deals under ₹1,000"] });

  /* --- size / fit questions: answer from the product's own size options, and say so when it has none --- */
  if (RE.sizeQ.test(text) && ((ctxProduct && ctx.page === "product") || RE.question.test(lower))) {
    const sizesOf = (p: Product) => p.options.filter((o) => /^sizes?$/i.test(o.name)).flatMap((o) => o.values).slice(0, 12).map((v) => cleanData(v, 20));
    let found: Product[] = ctxProduct && ctx.page === "product" ? [ctxProduct] : [];
    if (!found.length) {
      const parsed = parseShopperText(index, text.replace(/\b(sizes?|sizing|size chart|size guide|fit|fits)\b/gi, " "));
      if (parsed.asked.category || parsed.asked.q) found = searchWithRelax(index, parsed.filters, 4).items;
    }
    if (!found.length) return base("Which product are you asking about? Open it (or tell me the category, like \"jeans\") and I'll check the sizes for you.", { suggestions: ["Best sellers", "Show me jeans", "New arrivals"] });
    const p = found[0];
    const sz = sizesOf(p);
    const want = /\b(?:uk|us|eu|size|sz)\s*(\d{1,2}|xxs|xs|s|m|l|xl|xxl|xxxl)\b|\bwear\s+(?:a\s+)?(\d{1,2}|xxs|xs|s|m|l|xl|xxl|xxxl)\b/i.exec(text);
    const wanted = (want?.[1] ?? want?.[2])?.toUpperCase();
    const reply = sz.length
      ? `${label(p)} comes in ${sz.join(", ")}.${wanted ? (sz.some((x) => x.toUpperCase() === wanted) ? ` Size ${wanted} is available.` : ` I don't see size ${wanted} in that list.`) : ""} I can't measure fit for you, so please check the size chart on the product page; if you're between sizes, going one size up is the safe choice.`
      : `${label(p)} has no size options in this store, so there's nothing to pick. Check the product description for its dimensions or specifications. Want me to find something similar?`;
    return base(reply, { ...cardsOf(found.slice(0, 4)), suggestions: ["Show similar options", "Cheaper alternatives", "Add this to cart"].slice(0, 3) });
  }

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
  if (RE.checkout.test(lower) && !ctx.cartItemIds.length && !RE.add.test(lower)) return base("Your cart is empty for now. Tell me what you're looking for and I'll fill it with good options.", { suggestions: ["Best sellers", "New arrivals", "Deals"] });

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
    const parsed = parseShopperText(index, text.replace(/\b(to|into|in)\s+(my\s+|the\s+)?(cart|bag|basket)\b|\b(add|put|buy|take)\b|\bthis\b|\bit\b/gi, " "));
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
    else return base(pick(lang, REPLY.tellMore), { suggestions: chips });
  } else if (!parsed.filters.category && !parsed.filters.q && ctx.filters.category && (parsed.filters.maxPrice != null || parsed.filters.color || parsed.filters.sort)) {
    parsed.filters.category = ctx.filters.category; // "cheaper ones" / "in red" refine the current listing
  }
  if (!parsed.filters.category && !parsed.filters.q && prevUserText) {
    const merged = parseShopperText(index, `${cleanData(prevUserText, 300)} ${text}`);
    if (merged.filters.category || merged.filters.q) parsed = merged;
  }
  const out = searchWithRelax(index, parsed.filters, 6);
  if (!out.items.length) {
    const cats = index.tree(null, 0).slice(0, 4).map((c) => c.name);
    return base(pick(lang, {
      en: `I couldn't find a match for that in this store. You could try a broader term, or browse ${cats.join(", ")}. What else are you looking for?`,
      hinglish: `Is store mein mujhe yeh nahi mila. Aap koi doosra shabd try kar sakte hain ya ${cats.join(", ")} dekh sakte hain. Aur kya dhoondh rahe hain?`,
      hi: `इस स्टोर में मुझे यह नहीं मिला। आप कोई दूसरा शब्द आज़मा सकते हैं या ${cats.join(", ")} देख सकते हैं। आप और क्या ढूँढ रहे हैं?`,
    }), { suggestions: cats.slice(0, 3).map((c) => clip(`Show me ${c}`)).concat(["Best sellers"]).slice(0, 4) });
  }
  const top = out.items;
  const what = parsed.categoryName ?? (parsed.filters.q ? cleanData(parsed.filters.q, 40).replace(/^\p{L}/u, (c) => c.toUpperCase()) : "picks");
  const notes: string[] = [];
  const approxWord = parsed.approx ? (lang === "hi" ? parsed.approx.hi : parsed.approx.en) : "";
  if (approxWord) {
    // asked for something the catalogue doesn't sell (e.g. a saree): say so, then show the closest real thing
    notes.push(pick(lang, {
      en: `I couldn't find any ${approxWord} in this store, but here are the closest options (${what}):`,
      hinglish: `Is store mein mujhe ${approxWord} nahi mili, lekin ye sabse kareeb options hain (${what}):`,
      hi: `इस स्टोर में मुझे ${approxWord} नहीं मिली, लेकिन ये सबसे करीबी विकल्प हैं (${what}):`,
    }));
  } else if (out.relaxed.length) {
    // Say what we let go of in plain words: "No exact match for “festive” in that budget, so here are the closest Kurtas."
    const q = parsed.filters.q ? cleanData(parsed.filters.q, 40) : "";
    const missed = out.relaxed.map((r) => (r === "keywords" ? (q ? `“${q}”` : "every word") : r === "colour" ? "that colour" : r === "price" ? "that budget" : "all of that"));
    notes.push(pick(lang, {
      en: `No exact match for ${missed.join(" in ")}, so here are the closest ${what}.`,
      hinglish: `Bilkul exact match nahi mila, isliye ye sabse kareeb ${what} hain.`,
      hi: `बिल्कुल सटीक मेल नहीं मिला, इसलिए ये सबसे करीबी ${what} हैं।`,
    }));
  }
  const sortNote = parsed.filters.sort === "price-asc" ? "lowest price first" : parsed.filters.sort === "price-desc" ? "premium first" : parsed.filters.sort === "discount" ? "biggest discounts first" : parsed.filters.sort === "popularity" ? "most popular first" : parsed.filters.sort === "newest" ? "newest first" : "";
  const priceNote = parsed.filters.maxPrice != null ? ` under ${formatMoney(parsed.filters.maxPrice, top[0].currency)}` : parsed.filters.minPrice != null ? ` above ${formatMoney(parsed.filters.minPrice, top[0].currency)}` : "";
  const colorNote = parsed.filters.color?.length && !out.relaxed.includes("colour") ? ` in ${parsed.filters.color.join("/")}` : "";
  const SORT_L: Record<string, { hinglish: string; hi: string }> = {
    "lowest price first": { hinglish: "sabse sasta pehle", hi: "सबसे सस्ता पहले" }, "premium first": { hinglish: "premium pehle", hi: "प्रीमियम पहले" },
    "biggest discounts first": { hinglish: "sabse zyada chhoot pehle", hi: "सबसे ज़्यादा छूट पहले" }, "most popular first": { hinglish: "sabse popular pehle", hi: "सबसे लोकप्रिय पहले" }, "newest first": { hinglish: "sabse naya pehle", hi: "सबसे नया पहले" },
  };
  const sortL = sortNote && lang !== "en" ? SORT_L[sortNote]?.[lang] ?? sortNote : sortNote;
  const priceL = lang === "en" ? priceNote : parsed.filters.maxPrice != null ? (lang === "hi" ? ` (${formatMoney(parsed.filters.maxPrice, top[0].currency)} से कम)` : ` (${formatMoney(parsed.filters.maxPrice, top[0].currency)} se kam)`) : parsed.filters.minPrice != null ? (lang === "hi" ? ` (${formatMoney(parsed.filters.minPrice, top[0].currency)} से ऊपर)` : ` (${formatMoney(parsed.filters.minPrice, top[0].currency)} se upar)`) : "";
  const intro = notes.length ? notes[0] : pick(lang, {
    en: `${pickBy(text, ["Great choice!", "Nice, I found some good ones.", "Here's what I'd look at."])} ${out.total} ${out.total === 1 ? "match" : "matches"} for ${what}${colorNote}${priceNote}${sortNote ? `, ${sortNote}` : ""}:`,
    hinglish: `Ye rahe ${what} ke ${out.total} ${out.total === 1 ? "option" : "options"}${colorNote}${priceL}${sortL ? `, ${sortL}` : ""}:`,
    hi: `ये रहे ${what} के ${out.total} ${out.total === 1 ? "विकल्प" : "विकल्प"}${colorNote}${priceL}${sortL ? `, ${sortL}` : ""}:`,
  });
  const deal = top.find((p) => p.discountPercent >= 20);
  const tail = deal ? pick(lang, { en: ` Tip: ${label(deal)} is ${deal.discountPercent}% off right now.`, hinglish: ` Tip: ${label(deal)} par abhi ${deal.discountPercent}% chhoot hai.`, hi: ` टिप: ${label(deal)} पर अभी ${deal.discountPercent}% की छूट है।` }) : "";
  const ask = lang === "en" ? pickBy(text, ["Want me to narrow it down by colour or budget?", "Should I compare the top two, or add one to your cart?", "Tell me your budget or favourite colour and I'll refine this."])
    : pick(lang, { en: "", hinglish: "Budget ya colour bata dijiye, main aur sahi options dikha dunga.", hi: "बजट या रंग बता दीजिए, मैं और सटीक विकल्प दिखा दूँगा।" });
  const acts: ShopperAction[] = [];
  const fa = out.relaxed.length ? null : filterAction(out.used, ctx);
  if (fa) acts.push(fa);
  acts.push({ type: "open_product", payload: { productId: top[0].id }, label: `Open ${label(top[0]).slice(0, 30)}` });
  return base(`${intro}\n${top.slice(0, 3).map(bullet).join("\n")}\n${[tail.trim(), cartHint(env).trim(), ask].filter(Boolean).join(" ")}`, { ...cardsOf(top), actions: acts.slice(0, 4), suggestions: chipsFor(top, parsed.categoryName, out.used) });
}

export { compact };
