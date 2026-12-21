/** Storefront branding config: defaults + stored overrides, strict validation on save, pages with placeholders, CSV/JSON import. */
import { z } from "zod";
import { DEFAULT_PAGES, DEFAULT_STOREFRONT, STORE_PAGE_KEYS, STORE_PAGE_TITLES, type StorefrontConfig, type StorePageKey } from "../contract/index.js";
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { HttpError } from "../http/errors.js";
import { getDoc, putDoc } from "../storage/docs.js";
import { appBase } from "../auth/users.js";
import { parseCsv } from "../catalog/csv.js";
import { contrastOnWhite, darkenForWhiteText, deepMerge, isCssColour, isHttpsUrl, isLinkTarget, isPlain, isSafeDataImage, MIN_ACCENT_CONTRAST, normHex, plain, sanitizeMarkdown } from "./util.js";

export const STOREFRONT_DOC = "storefront:config";
export const MAX_PAGE_CHARS = 20_000;

/* ------------------------------ field schemas ------------------------------ */
const text = (max: number) => z.string().max(max * 4).transform(plain).pipe(z.string().max(max, `At most ${max} characters`));
const httpsOrEmpty = z.string().trim().max(600).refine((v) => v === "" || isHttpsUrl(v), "Must be an https:// URL");
/** logo/favicon: https URL or a small data:image/png|svg+xml;base64 image. */
const assetUrl = z.string().trim().max(60_000).refine((v) => v === "" || isHttpsUrl(v) || isSafeDataImage(v), "Must be an https:// URL or a small PNG/SVG data image");
const linkTarget = z.string().trim().max(600).refine((v) => v === "" || isLinkTarget(v), "Must be a /path, https:// URL, mailto: or tel: link");
const accent = z.string().trim().max(20).transform((v, ctx) => {
  const hex = normHex(v);
  if (!hex) { ctx.addIssue({ code: "custom", message: "Accent must be a hex colour like #d6001c" }); return z.NEVER; }
  return hex;
});
const email = z.string().max(254).transform((s) => s.trim().toLowerCase()).refine((v) => v === "" || z.string().email().safeParse(v).success, "Invalid email");
const colour = z.string().trim().max(60).refine(isCssColour, "Use a hex, rgb(), hsl() or var(--token) colour");
const FooterLink = z.object({ label: text(60), href: linkTarget });
const SECTION_TYPES = ["hero", "banner", "categories", "products", "mosaic", "usp", "text", "ad"] as const;
const MAX_PROPS_BYTES = 20_000;

/** Walks section props: strips HTML from text, rejects script-ish URL schemes, caps depth/length. */
function cleanProps(v: unknown, path: (string | number)[], ctx: z.RefinementCtx, depth = 0): unknown {
  if (depth > 6) { ctx.addIssue({ code: "custom", path, message: "Too deeply nested" }); return null; }
  if (typeof v === "string") {
    if (/^[\s\u0000-\u001f]*(javascript|vbscript|data|file|blob):/i.test(v)) { ctx.addIssue({ code: "custom", path, message: "This link/value type isn't allowed" }); return ""; }
    return plain(v).slice(0, 4000);
  }
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "boolean" || v === null) return v;
  if (Array.isArray(v)) return v.slice(0, 60).map((x, i) => cleanProps(x, [...path, i], ctx, depth + 1));
  if (isPlain(v)) {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v).slice(0, 60)) { if (k === "__proto__" || k === "constructor") continue; o[k.slice(0, 60)] = cleanProps(x, [...path, k], ctx, depth + 1); }
    return o;
  }
  return null;
}
const SectionSchema = z.object({
  id: z.string().trim().regex(/^[A-Za-z0-9_-]{1,40}$/, "Section id: letters, digits, - and _"),
  type: z.enum(SECTION_TYPES),
  enabled: z.boolean().default(true),
  title: text(120).optional(),
  subtitle: text(240).optional(),
  style: z.object({
    bg: colour.optional(), fg: colour.optional(),
    padY: z.enum(["none", "sm", "md", "lg"]).optional(), width: z.enum(["contained", "full"]).optional(),
    radius: z.enum(["none", "tile", "card"]).optional(), animation: z.enum(["none", "fade", "slide-up", "zoom"]).optional(),
  }).optional(),
  props: z.record(z.any()).default({}).transform((p, ctx) => {
    const cleaned = cleanProps(p, ["props"], ctx) as Record<string, unknown>;
    if (JSON.stringify(cleaned).length > MAX_PROPS_BYTES) ctx.addIssue({ code: "custom", message: "Section is too large" });
    return cleaned;
  }),
});
const pageMd = z.string().max(MAX_PAGE_CHARS, `A page can have at most ${MAX_PAGE_CHARS} characters`).transform(sanitizeMarkdown);

export const StorefrontPatchSchema = z.object({
  storeName: text(80).pipe(z.string().min(1, "Store name can't be empty")),
  tagline: text(200),
  logoUrl: assetUrl,
  accent,
  hero: z.object({ eyebrow: text(80), title: text(160), subtitle: text(300), cta: text(40), imageUrl: httpsOrEmpty }).partial(),
  announcement: text(200),
  layout: z.object({ density: z.enum(["compact", "comfortable", "spacious"]) }).partial(),
  home: z.object({ sections: z.array(SectionSchema).max(30) }).partial(),
  footer: z.object({
    columns: z.array(z.object({ title: text(60), links: z.array(FooterLink).max(20) })).max(8),
    legalLinks: z.array(FooterLink).max(10),
    newsletter: z.boolean(),
    copyright: text(200),
  }).partial(),
  contact: z.object({ email, phone: text(40), address: text(300), hours: text(120) }).partial(),
  social: z.object({ instagram: httpsOrEmpty, facebook: httpsOrEmpty, x: httpsOrEmpty, youtube: httpsOrEmpty, pinterest: httpsOrEmpty }).partial(),
  onboarded: z.boolean(),
  theme: z.object({ background: z.enum(["white", "warm", "cool"]), fontPair: z.enum(["inter", "serif-sans", "rounded"]) }).partial(),
  faviconUrl: assetUrl,
  pages: z.record(z.enum(STORE_PAGE_KEYS as [StorePageKey, ...StorePageKey[]]), pageMd),
}).partial();
export type StorefrontPatch = z.output<typeof StorefrontPatchSchema>;

/* ------------------------------ load / save ------------------------------ */
/** whiteLabel is server-controlled: only the platform (tenant config) can set it, never the stored doc or the admin API. */
const whiteLabelOf = (t: Tenant) => (t.config as unknown as { whiteLabel?: boolean }).whiteLabel === true;

export async function loadStored(svc: Services, tenantId: string): Promise<Record<string, any>> {
  const d = await getDoc<Record<string, any>>(svc, tenantId, STORAGE_KEY(), {});
  const { whiteLabel: _w, ...rest } = isPlain(d) ? d : {};
  return rest;
}
const STORAGE_KEY = () => STOREFRONT_DOC;

export async function getStorefront(svc: Services, tenant: Tenant): Promise<StorefrontConfig> {
  const stored = await loadStored(svc, tenant.id);
  const base = { ...DEFAULT_STOREFRONT, storeName: tenant.name || DEFAULT_STOREFRONT.storeName };
  const merged = deepMerge(structuredClone(base) as StorefrontConfig, stored);
  return { ...merged, whiteLabel: whiteLabelOf(tenant) };
}

export function accentProblem(hex: string): HttpError | null {
  const ratio = contrastOnWhite(hex);
  if (ratio >= MIN_ACCENT_CONTRAST) return null;
  const suggestion = darkenForWhiteText(hex);
  return new HttpError(422, "accent_low_contrast",
    `This accent colour is too light: white button text on ${hex} has a contrast ratio of ${ratio.toFixed(2)}:1, but at least ${MIN_ACCENT_CONTRAST}:1 is required so it stays readable. Try ${suggestion}.`,
    { accent: hex, ratio: Math.round(ratio * 100) / 100, minimum: MIN_ACCENT_CONTRAST, suggestion });
}

/** Validates a partial config (zod, 422 on problems), merges it into the stored overrides and persists. `whiteLabel` is dropped. */
export async function saveStorefront(svc: Services, tenant: Tenant, raw: unknown): Promise<StorefrontConfig> {
  if (!isPlain(raw)) throw new HttpError(422, "validation_failed", "Body must be a JSON object");
  const { whiteLabel: _ignored, ...input } = raw;
  const parsed = StorefrontPatchSchema.safeParse(input);
  if (!parsed.success) throw new HttpError(422, "validation_failed", "Some fields are invalid", parsed.error.flatten());
  const patch = parsed.data;
  if (patch.accent) { const p = accentProblem(patch.accent); if (p) throw p; }
  const stored = await loadStored(svc, tenant.id);
  const { pages, ...rest } = patch;
  let next = deepMerge(stored, rest);
  if (pages) {
    const cur: Record<string, string> = { ...(isPlain(next.pages) ? next.pages : {}) };
    for (const [k, v] of Object.entries(pages)) { if (v.trim() === "") delete cur[k]; else cur[k] = v; }
    next = { ...next, pages: cur };
  }
  await putDoc(svc, tenant.id, STOREFRONT_DOC, next);
  return getStorefront(svc, tenant);
}

/* ------------------------------ pages ------------------------------ */
export function pageValues(svc: Services, tenant: Tenant, cfg: StorefrontConfig, fallbackOrigin: string): Record<string, string> {
  const site = appBase(svc, tenant, "storefront", svc.env.BASE_DOMAIN ? `https://${tenant.slug}.${svc.env.BASE_DOMAIN}` : fallbackOrigin);
  return {
    store_name: cfg.storeName, contact_email: cfg.contact.email, contact_phone: cfg.contact.phone,
    contact_address: cfg.contact.address, contact_hours: cfg.contact.hours, site_url: site,
  };
}
export const resolvePlaceholders = (md: string, values: Record<string, string>) =>
  md.replace(/\{\{\s*(store_name|contact_email|contact_phone|contact_address|contact_hours|site_url)\s*\}\}/g, (_m, k: string) => values[k] ?? "");

export interface PageView { key: StorePageKey; title: string; markdown: string; raw: string; custom: boolean; values: Record<string, string> }
export function pageView(cfg: StorefrontConfig, key: StorePageKey, values: Record<string, string>): PageView {
  const custom = typeof cfg.pages[key] === "string" && cfg.pages[key]!.trim() !== "";
  const raw = custom ? cfg.pages[key]! : DEFAULT_PAGES[key];
  return { key, title: STORE_PAGE_TITLES[key], markdown: resolvePlaceholders(raw, values), raw, custom, values };
}

/* ------------------------------ import (storefront.csv key,value rows | JSON) ------------------------------ */
const BOOL = /^(1|true|yes|on)$/i;
function setPath(o: Record<string, any>, path: string[], value: unknown) {
  let cur = o;
  for (let i = 0; i < path.length - 1; i++) { const k = path[i]; if (!isPlain(cur[k])) cur[k] = {}; cur = cur[k]; }
  cur[path[path.length - 1]] = value;
}
export function configFromCsv(csv: string): { patch: Record<string, any>; ignored: string[] } {
  const rows = parseCsv(csv);
  const patch: Record<string, any> = {};
  const ignored: string[] = [];
  const legal: { label?: string; href?: string }[] = [];
  const cols: { title?: string; links: { label?: string; href?: string }[] }[] = [];
  for (const [i, row] of rows.entries()) {
    const key = (row[0] ?? "").trim();
    const val = (row[1] ?? "").trim();
    if (!key || (i === 0 && key.toLowerCase() === "key")) continue;
    let m: RegExpExecArray | null;
    if (/^whitelabel$/i.test(key)) { ignored.push(key); continue; }
    if ((m = /^footer\.legal\.(\d{1,2})\.(label|href)$/.exec(key))) { const n = Number(m[1]) - 1; (legal[n] ??= {})[m[2] as "label" | "href"] = val; continue; }
    if ((m = /^footer\.col\.(\d{1,2})\.title$/.exec(key))) { (cols[Number(m[1]) - 1] ??= { links: [] }).title = val; continue; }
    if ((m = /^footer\.col\.(\d{1,2})\.link\.(\d{1,2})\.(label|href)$/.exec(key))) { const c = (cols[Number(m[1]) - 1] ??= { links: [] }); (c.links[Number(m[2]) - 1] ??= {})[m[3] as "label" | "href"] = val; continue; }
    if (/^(footer\.newsletter|onboarded)$/.test(key)) { setPath(patch, key.split("."), BOOL.test(val)); continue; }
    if (/^pages\.(terms|privacy|shipping|returns|about|contact|faq)$/.test(key)) { setPath(patch, key.split("."), (row[1] ?? "").replace(/\\n/g, "\n")); continue; }
    if (/^(storeName|tagline|logoUrl|accent|announcement|faviconUrl|hero\.(eyebrow|title|subtitle|cta|imageUrl)|layout\.density|contact\.(email|phone|address|hours)|social\.(instagram|facebook|x|youtube|pinterest)|footer\.copyright|theme\.(background|fontPair))$/.test(key)) { setPath(patch, key.split("."), val); continue; }
    ignored.push(key);
  }
  const L = legal.filter((l) => l && (l.label || l.href)).map((l) => ({ label: l.label ?? "", href: l.href ?? "" }));
  if (L.length) setPath(patch, ["footer", "legalLinks"], L);
  const C = cols.filter((c) => c && (c.title || c.links.length)).map((c) => ({ title: c.title ?? "", links: c.links.filter((l) => l && (l.label || l.href)).map((l) => ({ label: l.label ?? "", href: l.href ?? "" })) }));
  if (C.length) setPath(patch, ["footer", "columns"], C);
  return { patch, ignored };
}

