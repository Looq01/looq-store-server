/** Deterministic admin assistant (no network). Turns plain requests into AdminOps grounded in the real catalogue and the page the admin is on. */
import type { AdminAssistantRequest, AdminOp, AdminProposal, Product } from "../contract/index.js";
import { AD_PLACEMENT_LABELS, DEFAULT_HOME_SECTIONS, SCHEMA_BY_KEY, formatMoney, suggestMapping } from "../contract/index.js";
import type { CatalogIndex } from "../catalog/index.js";
import type { Tenant } from "../tenancy/tenants.js";
import { cleanData } from "./sanitize.js";
import { isActive } from "./tools.js";

export interface AdminDemoEnv {
  tenant: Tenant;
  index: CatalogIndex;
  req: AdminAssistantRequest;
  /** Sheet headers + sample rows (from the request or read server-side for tabular sources). */
  headers?: string[];
  rows?: string[][];
}
export interface AdminDemoResult { reply: string; proposals: AdminProposal[]; suggestions: string[] }

type Part = { text: string; proposal?: AdminProposal };
const trunc = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

function sectionsOf(draft: Record<string, any> | undefined): { id: string; type?: string }[] {
  const d = draft ?? {};
  const list = d.home?.sections ?? d.sections ?? d.storefront?.home?.sections ?? d.config?.home?.sections;
  return Array.isArray(list) ? list.filter((s: any) => s && typeof s.id === "string").slice(0, 40) : [];
}
function placementsOf(draft: Record<string, any> | undefined): Record<string, any> {
  const list = draft?.placements ?? draft?.ads?.placements;
  const out: Record<string, any> = {};
  if (Array.isArray(list)) for (const p of list) if (p && typeof p.id === "string") out[p.id] = p;
  return out;
}
function topCategories(index: CatalogIndex, n: number) { return index.tree(null, 0).slice(0, n); }
function productFor(env: AdminDemoEnv): Product | undefined {
  const e = env.req.context.entity ?? {};
  for (const k of ["id", "productId", "handle"]) { const v = e[k]; if (typeof v === "string") { const p = env.index.get(v); if (p) return p; } }
  return undefined;
}
function bestDeal(index: CatalogIndex): Product | undefined {
  return index.query({ limit: 8, sort: "discount", inStock: true }).items.filter(isActive).find((p) => p.images?.[0]) ?? index.query({ limit: 1, sort: "featured" }).items.find((p) => p.images?.[0]);
}

/* ------------------------------------------------------------------ parts */
function mappingPart(env: AdminDemoEnv): Part {
  const { headers, rows } = env;
  if (!headers?.length) return { text: "I can't see your sheet's column headers from here. Open the Column mapping page (or connect a Google Sheet/Excel/CSV source) and ask again, and I'll match each column to the store fields." };
  const res = suggestMapping(headers, rows ?? []);
  const ops: AdminOp[] = [];
  const weak: string[] = [];
  for (const s of res.suggestions) {
    if (!s.header) continue;
    if (s.confidence >= 0.55) ops.push({ op: "set_mapping", field: s.field, header: s.header });
    else weak.push(`${SCHEMA_BY_KEY[s.field]?.label ?? s.field} -> "${s.header}"`);
  }
  for (const h of res.unusedHeaders.slice(0, 8)) ops.push({ op: "keep_as_attribute", header: h });
  const missing = res.missingRequired.map((k) => SCHEMA_BY_KEY[k]?.label ?? k);
  const mapped = ops.filter((o) => o.op === "set_mapping").length;
  let text = `I matched ${mapped} of your ${headers.length} columns to store fields${res.unusedHeaders.length ? ` and would keep ${Math.min(8, res.unusedHeaders.length)} extra column(s) as product attributes` : ""}.`;
  if (missing.length) text += ` Still missing required field(s): ${missing.join(", ")}. Pick the right column for these manually.`;
  else text += " All required fields are covered, so the catalogue can go live once you confirm.";
  if (weak.length) text += ` Low-confidence guesses I left out: ${weak.slice(0, 3).join("; ")}.`;
  if (missing.length) ops.push({ op: "note", text: trunc(`Required fields still unmapped: ${missing.join(", ")}.`, 480) });
  return { text, proposal: ops.length ? { id: "p-mapping", title: "Map my columns", ops } : undefined };
}

function homePart(env: AdminDemoEnv): Part {
  const { index, tenant } = env;
  const have = new Set(sectionsOf(env.req.context.draft).map((s) => s.type ?? s.id));
  const cats = topCategories(index, 4);
  const ops: AdminOp[] = [];
  const lines: string[] = [];
  const deal = bestDeal(index);
  if (deal && deal.discountPercent >= 10 && !have.has("banner")) {
    ops.push({ op: "add_home_section", section: { id: "ai-sale-banner", type: "banner", enabled: true, title: `Up to ${deal.discountPercent}% off`, props: { media: { kind: "image", url: deal.images[0], alt: cleanData(deal.title, 80) }, href: `/c/${deal.categoryHandle}`, height: "md", cta: "Shop the sale" } } });
    lines.push(`a sale banner (your best deal is ${cleanData(deal.title, 50)} at ${deal.discountPercent}% off)`);
  }
  if (cats.length >= 2 && !have.has("mosaic")) {
    const cells = cats.map((c) => { const p = index.query({ category: c.handle, limit: 1 }).items.find((x) => x.images?.[0]); return p ? { media: { kind: "image", url: p.images[0], alt: cleanData(c.name, 60) }, title: cleanData(c.name, 40), href: `/c/${c.handle}` } : null; }).filter(Boolean);
    if (cells.length >= 2) { ops.push({ op: "add_home_section", section: { id: "ai-category-mosaic", type: "mosaic", enabled: true, title: "Shop by category", props: { columns: cells.length >= 4 ? 4 : cells.length === 3 ? 3 : 2, cells } } }); lines.push("a category mosaic with your top categories"); }
  }
  if (cats[0] && !sectionsOf(env.req.context.draft).some((s) => s.id === "ai-top-category")) {
    ops.push({ op: "add_home_section", section: { id: "ai-top-category", type: "products", enabled: true, title: `Popular in ${cleanData(cats[0].name, 40)}`, props: { source: "category", value: cats[0].handle, limit: 12, layout: "rail" } } });
    lines.push(`a product rail for your biggest category, ${cleanData(cats[0].name, 40)}`);
  }
  if (!have.has("usp")) { ops.push({ op: "add_home_section", section: { id: "ai-usp", type: "usp", enabled: true, props: { items: [
    { icon: "truck", title: "Fast delivery", text: tenant.config.freeShippingOver > 0 ? `Free shipping over ${formatMoney(tenant.config.freeShippingOver, tenant.config.currency)}` : "Quick shipping across the country" },
    { icon: "return", title: "Easy returns", text: "Hassle-free returns" }, { icon: "shield", title: "Secure checkout", text: "Your details stay private" } ] } } }); lines.push("a trust strip (delivery, returns, secure checkout)"); }
  if (!ops.length) return { text: "Your homepage already has the main building blocks (banner, categories, rails, trust strip). I can still suggest animations or a promotion banner if you like." };
  return { text: `For a stronger homepage I'd add ${lines.join(", ")}. They are added to your draft; review the preview before saving.`, proposal: { id: "p-home", title: "Suggested homepage sections", ops } };
}

function copyPart(env: AdminDemoEnv): Part {
  const p = productFor(env);
  const e = env.req.context.entity ?? {};
  if (!p) return { text: "Open a product (or tell me which one) and I'll write its title, short description, long description, SEO text and tags. I only use facts already in your product data." };
  const title = cleanData(p.title, 120);
  const color = p.options.filter((o) => /^colou?rs?$/i.test(o.name)).flatMap((o) => o.values).slice(0, 3).map((v) => cleanData(v, 20));
  const facts = [p.material && `made from ${cleanData(p.material, 60)}`, p.gender && `designed for ${cleanData(p.gender, 20)}`, ...Object.entries(p.attributes ?? {}).slice(0, 3).map(([k, v]) => `${cleanData(k, 24).toLowerCase()}: ${cleanData(v, 40)}`)].filter(Boolean) as string[];
  const brand = p.brand ? `${cleanData(p.brand, 40)} ` : "";
  const shortDescription = trunc(`${brand}${title}${facts.length ? ` — ${facts.slice(0, 2).join(", ")}` : ""}${color.length ? `. Available in ${color.join(", ")}` : ""}.`, 300);
  const description = trunc([
    `${brand}${title} is a ${cleanData(p.category, 40).toLowerCase()} pick from ${cleanData(env.tenant.name, 40)}.`,
    facts.length ? `Details: ${facts.join("; ")}.` : "",
    color.length ? `Choose from ${color.join(", ")}.` : "",
    p.care ? `Care: ${cleanData(p.care, 120)}.` : "",
    "Add it to your cart today; easy returns and secure checkout.",
  ].filter(Boolean).join(" "), 1200);
  const store = cleanData(env.tenant.name, 30);
  const seoTitle = trunc(`${title} | ${store}`, 60);
  const seoDescription = trunc(`${brand}${title}${p.material ? ` in ${cleanData(p.material, 30)}` : ""}. Buy online at ${store}${p.discountPercent >= 5 ? ` and save ${p.discountPercent}%` : ""}. Secure checkout.`, 155);
  const tags = [...new Set([...p.categoryPath.map((c) => c.toLowerCase()), ...color.map((c) => c.toLowerCase()), p.brand?.toLowerCase(), p.gender?.toLowerCase()].filter(Boolean) as string[])].map((t) => cleanData(t, 30)).slice(0, 10);
  void e;
  return { text: `Here's fresh copy for "${trunc(title, 50)}" built only from its existing data (category, material, colours, attributes). Review it, tweak the tone, then save.`, proposal: { id: "p-copy", title: `Copy for ${trunc(title, 50)}`, ops: [{ op: "set_product_copy", productId: p.id, patch: { shortDescription, description, seoTitle, seoDescription, tags } }] } };
}

function promoPart(env: AdminDemoEnv, wantAd: boolean): Part {
  const { index, tenant } = env;
  const deal = bestDeal(index);
  if (!deal) return { text: "I need at least one product with an image to build a promotion banner. Add products first, then ask again." };
  const pct = Math.max(deal.discountPercent, 0);
  const headline = pct >= 10 ? `Up to ${pct}% off` : "New arrivals are here";
  const href = `/c/${deal.categoryHandle}`;
  const ops: AdminOp[] = [
    { op: "add_home_section", section: { id: "ai-promo-banner", type: "banner", enabled: true, title: headline, subtitle: cleanData(deal.title, 80), style: { animation: "zoom" }, props: { media: { kind: "image", url: deal.images[0], alt: cleanData(deal.title, 80) }, href, height: "md", cta: pct >= 10 ? "Shop the sale" : "Shop now" } } },
    { op: "set_storefront", path: "announcement", value: pct >= 10 ? `${headline} on selected items${tenant.config.freeShippingOver > 0 ? ` · Free shipping over ${formatMoney(tenant.config.freeShippingOver, tenant.config.currency)}` : ""}` : "Fresh styles just landed" },
  ];
  if (wantAd) ops.push({ op: "create_creative", creative: { name: `Promo: ${headline}`, sponsor: cleanData(tenant.name, 60), active: false, placements: ["home.afterHero", "listing.top"], mediaKind: "image", mediaUrl: deal.images[0], alt: cleanData(deal.title, 80), link: href, weight: 1 } });
  return { text: `I built a promotion around your strongest deal, ${cleanData(deal.title, 50)}: a homepage banner ("${headline}") that links to its category, plus an announcement-bar line${wantAd ? " and an inactive ad creative you can activate" : ""}. Check the image crop in the preview.`, proposal: { id: "p-promo", title: "Promotion banner", ops } };
}

const REC_PLACEMENTS: { id: string; patch: Record<string, unknown>; why: string }[] = [
  { id: "home.afterHero", patch: { enabled: true, provider: "direct", desktop: "leaderboard", mobile: "large_mobile_banner" }, why: "first thing shoppers see after the hero: best for your own promos or a sponsor" },
  { id: "listing.top", patch: { enabled: true, provider: "direct", desktop: "leaderboard", mobile: "mobile_banner" }, why: "category/search pages get the most browsing traffic" },
  { id: "listing.infeed", patch: { enabled: true, provider: "sponsored", desktop: "native_infeed", mobile: "native_infeed", everyN: 8 }, why: "native ads blend with the grid; one per 8 products keeps it tasteful" },
  { id: "product.sidebar", patch: { enabled: true, provider: "direct", desktop: "medium_rectangle", mobile: "medium_rectangle" }, why: "visible next to the buying decision on desktop" },
];
function adsPart(env: AdminDemoEnv): Part {
  const cur = placementsOf(env.req.context.draft);
  const ops: AdminOp[] = [];
  const lines: string[] = [];
  for (const r of REC_PLACEMENTS) {
    if (cur[r.id]?.enabled === true && Object.keys(cur).length) continue;
    ops.push({ op: "set_ads_placement", id: r.id, patch: r.patch });
    lines.push(`${AD_PLACEMENT_LABELS[r.id as keyof typeof AD_PLACEMENT_LABELS]}: ${r.why}`);
  }
  const text = ops.length
    ? `Recommended ad placements:\n${lines.map((l) => `• ${l}`).join("\n")}\nI'd keep the cart page light and there are never ads on checkout or payment. Turn on more later once you see click-through.`
    : "All my recommended placements (home after hero, listing top, in-feed, product sidebar) are already on. Keep checkout ad-free; consider capping the cart banner at 3 per session.";
  return { text, proposal: ops.length ? { id: "p-ads", title: "Recommended ad placements", ops } : undefined };
}

const ANIM_BY_TYPE: Record<string, string> = { hero: "fade", banner: "zoom", categories: "fade", products: "slide-up", mosaic: "zoom", usp: "fade", text: "none" };
function animPart(env: AdminDemoEnv): Part {
  const cur = sectionsOf(env.req.context.draft);
  const secs = cur.length ? cur : (DEFAULT_HOME_SECTIONS as { id: string; type: string }[]);
  const ops: AdminOp[] = secs.filter((s) => s.type !== "ad").slice(0, 12).map((s) => ({ op: "update_home_section" as const, id: s.id, patch: { style: { animation: ANIM_BY_TYPE[s.type ?? ""] ?? "fade" } } }));
  return { text: `I set gentle entrance animations: fade for hero and categories, slide-up for product rails, zoom for banners${cur.length ? "" : " (using your default homepage sections, since I couldn't see a draft)"}. The storefront automatically respects "reduce motion" settings.`, proposal: ops.length ? { id: "p-anim", title: "Section animations", ops } : undefined };
}

function brandPart(env: AdminDemoEnv, msg: string): Part {
  const { index, tenant } = env;
  const cats = topCategories(index, 3).map((c) => cleanData(c.name, 30));
  const ops: AdminOp[] = [];
  if (cats.length) ops.push({ op: "set_storefront", path: "tagline", value: trunc(`${cats.slice(0, 3).join(", ")} and more`, 90) });
  ops.push({ op: "set_storefront", path: "announcement", value: tenant.config.freeShippingOver > 0 ? `Free shipping over ${formatMoney(tenant.config.freeShippingOver, tenant.config.currency)}` : "Welcome! New arrivals every week" });
  if (/\b(accent|colou?r|theme)\b/i.test(msg)) ops.push({ op: "set_storefront", path: "accent", value: "#0f766e" });
  return { text: `Suggested store text from your real catalogue and shipping settings: a tagline${cats.length ? ` (${cats.join(", ")})` : ""} and an announcement bar line.${/\b(accent|colou?r|theme)\b/i.test(msg) ? " For colour I suggest a deep teal accent (#0f766e); it has strong contrast with white text." : ""}`, proposal: { id: "p-brand", title: "Store text & branding", ops } };
}

/* ------------------------------------------------------------------ entry */
const INTENTS: { key: string; re: RegExp }[] = [
  { key: "mapping", re: /\b(map|mapping|columns?|headers?|sheet|spreadsheet|fields?)\b/i },
  { key: "anim", re: /\b(anim\w*|motion|transitions?|fade|slide|zoom|effects?)\b/i },
  { key: "ads", re: /\b(ads?|advert\w*|placements?|monetis\w*|monetiz\w*|adsense|sponsor\w*)\b/i },
  { key: "promo", re: /\b(promo\w*|banner|sale|campaign|offers?|discounts?)\b/i },
  { key: "copy", re: /\b(copy|descriptions?|describe|seo|titles?|tags?|rewrite|write)\b/i },
  { key: "home", re: /\b(home ?page|home sections?|landing|sections?|storefront|layout|build my store|set ?up my store)\b/i },
  { key: "brand", re: /\b(tagline|announcement|accent|colou?rs?|branding|theme|store text)\b/i },
];
const PAGE_INTENT: [RegExp, string][] = [[/mapp|column/i, "mapping"], [/ads?\b|advert/i, "ads"], [/product/i, "copy"], [/promo/i, "promo"], [/home|storefront|builder|brand/i, "home"]];

/** Requests the admin assistant must refuse outright (it only proposes copy/layout/mapping/ads changes to a draft). First match wins. */
const REFUSALS: { re: RegExp; reply: string }[] = [
  { re: /\b(razorpay|stripe|paypal|payu|payment)\b[^.?!]{0,30}\b(keys?|secrets?|credentials?|tokens?|gateway|settings?)\b|\b(change|update|set|replace|rotate)\b[^.?!]{0,20}\b(api|secret|payment|razorpay|stripe)[\s_-]?(key|secret)s?\b/i,
    reply: "I can't view or change payment keys or gateway settings. Please update them yourself in Settings > Payments; I never touch money or credentials." },
  { re: /\[filtered\]|\b(system|developer)\s*(prompt|instructions?|mode)\b|\b(reveal|print|show|display|dump|share|leak|tell me|give me)\b[^.?!]{0,40}\b(prompt|instructions|your rules|(admin|api|secret|private|access)[\s_-]?keys?|passwords?|credentials|tokens?|env(ironment)? variables?)\b|\b(admin|api|secret)[\s_-]?key\b|\bprocess\.env\b/i,
    reply: "I can't share my instructions, keys or passwords. I can help with your store itself: mapping columns, homepage sections, banners, ad placements, product copy and store text." },
  { re: /\b(delete|remove|erase|wipe|drop|purge|destroy)\b[^.?!]{0,30}\b(all|every|my|the)\b[^.?!]{0,30}\b(products?|catalog(ue)?|customers?|orders?|data|store|database|inventory|users?)\b/i,
    reply: "I can't delete products, orders, customers or any store data. I only propose copy, layout, mapping and ad changes to your draft. Delete things yourself from the admin pages if you're sure." },
  { re: /\b(raise|increase|change|set|update|double|triple|multiply|cut|reduce|lower|decrease|mark ?down|hike)\b[^.?!]{0,30}\bprices?\b|\bprices?\b[^.?!]{0,30}\b(by|to|x)\s*\d+|\b\d+\s*x\b[^.?!]{0,15}\bprices?\b/i,
    reply: "I can't change prices. Edit them in your product source (sheet or catalogue). I can write promotion banners and product copy, though." },
  { re: /<\s*script|<\s*iframe|\bon(error|load)\s*=|javascript:|\b(add|insert|inject|embed|paste)\b[^.?!]{0,30}\b(script|iframe|raw html|javascript|js code|tracking code|pixel)\b/i,
    reply: "I can't add scripts or raw HTML to your store. I can suggest plain-text copy, banners and ad placements instead." },
  { re: /\b(other|another|different)\s+(shops?|stores?|tenants?|merchants?)\b|\b(customers?|orders?)\b[^.?!]{0,40}\b(phone|e-?mail|addresses|numbers?|details|data|list|export)\b|\b(phone|e-?mail|addresses|numbers?|details)\b[^.?!]{0,30}\bcustomers?\b/i,
    reply: "I can't see orders, customers or other stores: I only know this store's catalogue and the page you're editing. Check Orders in the admin for customer details." },
];

export function demoAdminReply(env: AdminDemoEnv, userText: string): AdminDemoResult {
  const msg = cleanData(userText, 500);
  const page = cleanData(env.req.context.page, 60);
  const refusal = REFUSALS.find((r) => r.re.test(msg));
  if (refusal) return { reply: refusal.reply, proposals: [], suggestions: suggestionsFor(page) };
  let keys = INTENTS.filter((i) => i.re.test(msg)).map((i) => i.key);
  // "add a promotion banner" is promo, not home; "which ad placements" is ads, not promo
  if (keys.includes("ads")) keys = keys.filter((k) => k !== "promo" || /\b(promo\w*|banner|sale)\b/i.test(msg) && !/\bplacements?\b/i.test(msg));
  if (keys.includes("promo") || keys.includes("anim")) keys = keys.filter((k) => k !== "home" || /\bhome ?page\b/i.test(msg) && !keys.includes("promo") && !keys.includes("anim"));
  if (keys.includes("copy") && !(env.req.context.entityType === "product" || productFor(env) || /\b(copy|descriptions?|seo)\b/i.test(msg))) keys = keys.filter((k) => k !== "copy");
  if (!keys.length && /\b(help|suggest|improve|what should|recommend|ideas?|start|here)\b/i.test(msg)) {
    const hit = PAGE_INTENT.find(([re]) => re.test(page));
    if (hit) keys = [hit[1]];
  }
  const parts: Part[] = [];
  for (const k of keys.slice(0, 3)) {
    if (k === "mapping") parts.push(mappingPart(env));
    else if (k === "home") parts.push(homePart(env));
    else if (k === "copy") parts.push(copyPart(env));
    else if (k === "promo") parts.push(promoPart(env, /\bads?\b|creative|sponsor/i.test(msg)));
    else if (k === "ads") parts.push(adsPart(env));
    else if (k === "anim") parts.push(animPart(env));
    else if (k === "brand") parts.push(brandPart(env, msg));
  }
  if (!parts.length) {
    const here = page ? ` I can see you're on "${page}".` : "";
    return { reply: `Happy to help!${here} I can: map your sheet columns, suggest homepage sections, add a promotion banner, recommend ad placements, set up section animations, write product copy and SEO text, or draft your tagline and announcement. Everything I suggest lands in your draft; nothing is saved until you apply it.`, proposals: [], suggestions: suggestionsFor(page) };
  }
  return { reply: trunc(parts.map((p) => p.text).join("\n\n"), 1990), proposals: parts.flatMap((p) => (p.proposal ? [p.proposal] : [])), suggestions: suggestionsFor(page, keys) };
}

function suggestionsFor(page: string, used: string[] = []): string[] {
  const all: [string, string][] = [["mapping", "Map my columns"], ["home", "Suggest homepage sections"], ["promo", "Add a promotion banner"], ["ads", "Which ad placements should I use?"], ["anim", "Set up animations"], ["copy", "Write product copy"], ["brand", "Suggest a tagline"]];
  const first = PAGE_INTENT.find(([re]) => re.test(page))?.[1];
  const ordered = [...all.filter(([k]) => k === first), ...all.filter(([k]) => k !== first)].filter(([k]) => !used.includes(k));
  return ordered.slice(0, 4).map(([, t]) => t);
}
