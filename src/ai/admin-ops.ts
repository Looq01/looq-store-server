/** Validation of AdminOps coming from the LLM (or the demo engine): zod per op, deep clean, then semantic allow-lists. Invalid ops are dropped. */
import type { AdminOp, AdminProposal } from "../contract/index.js";
import { AD_PLACEMENT_LABELS, AD_SLOT_SIZES, SCHEMA_BY_KEY } from "../contract/index.js";
import { adminModelOutputSchema } from "../contract/assistant.schemas.js";
import type { CatalogIndex } from "../catalog/index.js";
import { cleanData, cleanJson, jsonSize, safeUrl } from "./sanitize.js";

export interface VetEnv { index: CatalogIndex; headers?: string[] }

const STOREFRONT_PATH = /^(storeName|tagline|accent|announcement|logoUrl|faviconUrl|hero\.(eyebrow|title|subtitle|cta|imageUrl)|layout\.density|theme\.(background|fontPair|corners)|contact\.(email|phone|address|hours)|social\.(instagram|facebook|x|youtube|pinterest)|footer\.(newsletter|copyright)|pages\.(terms|privacy|shipping|returns|about|contact|faq))$/;
const SECTION_TYPES = new Set(["hero", "banner", "categories", "products", "mosaic", "usp", "text", "ad"]);
const ANIMS = new Set(["none", "fade", "slide-up", "zoom"]);
const CSS_COLOR = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\)|var\(--[\w-]+\)|)$/i;
const PROVIDERS = new Set(["google", "thirdparty", "direct", "sponsored"]);
const MAX_OP_BYTES = 8000;

function vetStyle(style: unknown): Record<string, unknown> | undefined {
  if (!style || typeof style !== "object") return undefined;
  const s = style as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof s.animation === "string" && ANIMS.has(s.animation)) out.animation = s.animation;
  for (const k of ["bg", "fg"]) if (typeof s[k] === "string" && CSS_COLOR.test(s[k] as string)) out[k] = s[k];
  if (typeof s.padY === "string" && ["none", "sm", "md", "lg"].includes(s.padY)) out.padY = s.padY;
  if (typeof s.width === "string" && ["contained", "full"].includes(s.width)) out.width = s.width;
  if (typeof s.radius === "string" && ["none", "tile", "card"].includes(s.radius)) out.radius = s.radius;
  return out;
}

function semantic(op: AdminOp, env: VetEnv): AdminOp | null {
  switch (op.op) {
    case "set_mapping": {
      if (!SCHEMA_BY_KEY[op.field] && !/^attr:[\w .-]{1,50}$/.test(op.field)) return null;
      if (op.header !== null && env.headers?.length && !env.headers.includes(op.header)) return null;
      return op;
    }
    case "keep_as_attribute":
      return env.headers?.length && !env.headers.includes(op.header) ? null : op;
    case "set_storefront": {
      if (!STOREFRONT_PATH.test(op.path)) return null; // never whiteLabel/onboarded/home (home has its own ops)
      const v = op.value;
      if (op.path === "accent") return typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? op : null;
      if (op.path === "footer.newsletter") return typeof v === "boolean" ? op : null;
      if (op.path === "layout.density") return v === "compact" || v === "comfortable" || v === "spacious" ? op : null;
      if (op.path === "theme.background") return ["white", "warm", "cool", "blush", "sage", "night"].includes(v as string) ? op : null;
      if (op.path === "theme.fontPair") return ["inter", "serif-sans", "rounded", "elegant", "bold"].includes(v as string) ? op : null;
      if (op.path === "theme.corners") return ["sharp", "soft", "round"].includes(v as string) ? op : null;
      if (typeof v !== "string" || v.length > 600) return null;
      if (/^\s*(javascript|data|vbscript|file|blob):/i.test(v)) return null; // never a script/data URL, whichever field it lands in
      if (/Url$/.test(op.path) && !safeUrl(v)) return null; // logo / favicon / hero image: https, http or an in-store path only
      return op;
    }
    case "add_home_section": {
      const s = op.section;
      if (typeof s.type !== "string" || !SECTION_TYPES.has(s.type)) return null;
      const id = typeof s.id === "string" && /^[\w-]{1,60}$/.test(s.id) ? s.id : `ai-${s.type}-${Math.floor(Math.random() * 1e6).toString(36)}`;
      const section: Record<string, any> = { ...s, id, enabled: s.enabled !== false, props: s.props && typeof s.props === "object" ? s.props : {} };
      if (section.style) { const st = vetStyle(section.style); if (st) section.style = st; else delete section.style; }
      if (s.type === "ad" && !(section.props.placement in AD_PLACEMENT_LABELS)) return null;
      return { op: "add_home_section", section };
    }
    case "update_home_section": {
      if (!op.id) return null;
      const patch: Record<string, any> = { ...op.patch };
      delete patch.id; delete patch.type;
      if ("style" in patch) { const st = vetStyle(patch.style); if (st && Object.keys(st).length) patch.style = st; else delete patch.style; }
      return Object.keys(patch).length ? { op: "update_home_section", id: op.id, patch } : null;
    }
    case "set_ads_placement": {
      if (!(op.id in AD_PLACEMENT_LABELS)) return null;
      const p = op.patch, patch: Record<string, unknown> = {};
      if (typeof p.enabled === "boolean") patch.enabled = p.enabled;
      if (typeof p.provider === "string" && PROVIDERS.has(p.provider)) patch.provider = p.provider;
      for (const k of ["desktop", "mobile"]) if (typeof p[k] === "string" && p[k] in AD_SLOT_SIZES) patch[k] = p[k];
      if (typeof p.everyN === "number" && p.everyN >= 2 && p.everyN <= 50) patch.everyN = Math.floor(p.everyN);
      if (typeof p.frequencyCapPerSession === "number" && p.frequencyCapPerSession >= 0 && p.frequencyCapPerSession <= 100) patch.frequencyCapPerSession = Math.floor(p.frequencyCapPerSession);
      if (typeof p.googleSlot === "string" && /^[\w/.-]{1,80}$/.test(p.googleSlot)) patch.googleSlot = p.googleSlot; // thirdpartySnippet (raw HTML/JS) is never accepted from the model
      return Object.keys(patch).length ? { op: "set_ads_placement", id: op.id, patch } : null;
    }
    case "create_creative": {
      const c = op.creative;
      const placements = Array.isArray(c.placements) ? c.placements.filter((x: unknown) => typeof x === "string" && x in AD_PLACEMENT_LABELS) : [];
      if (typeof c.mediaUrl !== "string" || !c.mediaUrl || !placements.length) return null;
      const creative: Record<string, unknown> = {
        name: cleanData(c.name ?? "AI suggestion", 80), sponsor: cleanData(c.sponsor ?? "", 80), active: c.active === true, placements,
        mediaKind: c.mediaKind === "video" ? "video" : "image", mediaUrl: c.mediaUrl, alt: cleanData(c.alt ?? "", 120),
        link: typeof c.link === "string" ? c.link : "/", weight: typeof c.weight === "number" && c.weight >= 1 ? Math.min(100, Math.floor(c.weight)) : 1,
      };
      if (typeof c.mobileMediaUrl === "string") creative.mobileMediaUrl = c.mobileMediaUrl;
      return { op: "create_creative", creative };
    }
    case "set_product_copy": {
      const p = env.index.get(op.productId);
      if (!p) return null; // grounded: only existing products
      if (!Object.keys(op.patch).length) return null; // a patch that only held unsupported fields (price, stock...) is not a copy change
      return { ...op, productId: p.id };
    }
    case "note":
      return op.text.trim() ? op : null;
  }
}

/** Validate one raw op. Returns the cleaned op or null. */
export function vetOp(raw: unknown, env: VetEnv): AdminOp | null {
  const cleaned = cleanJson(raw);
  if (!cleaned || typeof cleaned !== "object" || jsonSize(cleaned) > MAX_OP_BYTES) return null;
  // reuse the contract's op schema through a one-op wrapper (it is not exported on its own)
  const wrap = adminModelOutputSchema.safeParse({ reply: "x", proposals: [{ id: "p", title: "t", ops: [cleaned] }] });
  if (!wrap.success) return null;
  const op = wrap.data.proposals?.[0]?.ops[0] as AdminOp | undefined;
  return op ? semantic(op, env) : null;
}

/** Validate raw proposals: invalid ops are dropped, proposals left without ops are dropped. */
export function vetProposals(raw: unknown, env: VetEnv): AdminProposal[] {
  if (!Array.isArray(raw)) return [];
  const out: AdminProposal[] = [];
  for (const p of raw.slice(0, 5)) {
    if (!p || typeof p !== "object") continue;
    const ops: AdminOp[] = [];
    for (const o of Array.isArray((p as any).ops) ? (p as any).ops.slice(0, 20) : []) { const v = vetOp(o, env); if (v) ops.push(v); }
    if (!ops.length) continue;
    out.push({ id: cleanData((p as any).id ?? `p${out.length + 1}`, 60) || `p${out.length + 1}`, title: cleanData((p as any).title ?? "Suggestion", 120) || "Suggestion", ops });
  }
  return out;
}
