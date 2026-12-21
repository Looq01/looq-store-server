/** Ads: config + direct creatives (docs), aggregated stats (ad_stats), sponsored product flags, safe click redirects. */
import { z } from "zod";
import { AD_PLACEMENT_LABELS, AD_SLOT_SIZES, DEFAULT_ADS, type AdCreative, type AdPlacementId, type AdsConfig, type PublicAdsConfig } from "../contract/index.js";
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { HttpError } from "../http/errors.js";
import { getDoc, putDoc } from "../storage/docs.js";
import { appBase } from "../auth/users.js";
import { isHttpUrl, isHttpsUrl, isPlain, plain } from "./util.js";

export const ADS_DOC = "ads:config";
export const CREATIVES_DOC = "ads:creatives";
export const SPONSORED_DOC = "sponsored:ids";
export const MAX_CREATIVES = 200;
export const MAX_SPONSORED = 500;

const PLACEMENT_IDS = Object.keys(AD_PLACEMENT_LABELS) as [AdPlacementId, ...AdPlacementId[]];
const SLOTS = Object.keys(AD_SLOT_SIZES) as [keyof typeof AD_SLOT_SIZES, ...(keyof typeof AD_SLOT_SIZES)[]];
const text = (max: number) => z.string().max(max * 4).transform(plain).pipe(z.string().max(max));
const httpsOrEmpty = z.string().trim().max(600).refine((v) => v === "" || isHttpsUrl(v), "Must be an https:// URL");

const PlacementSchema = z.object({
  id: z.enum(PLACEMENT_IDS), enabled: z.boolean(), provider: z.enum(["google", "thirdparty", "direct", "sponsored"]),
  desktop: z.enum(SLOTS), mobile: z.enum(SLOTS),
  everyN: z.number().int().min(2).max(50).optional(),
  frequencyCapPerSession: z.number().int().min(0).max(50).optional(),
  googleSlot: z.string().trim().max(200).regex(/^[\w\-/.:]*$/, "Invalid ad unit").optional(),
  thirdpartySnippet: z.string().max(10_000).optional(), // admin-authored; rendered by the storefront in a sandboxed iframe
});
const origin = z.string().trim().max(200).transform((v) => v.toLowerCase().replace(/\/+$/, "")).refine((v) => /^https:\/\/(\*\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(v), "Use an origin like https://ads.example.com");

export const AdsConfigSchema = z.object({
  enabled: z.boolean(),
  consent: z.object({ required: z.boolean(), googleConsentMode: z.boolean() }).partial(),
  google: z.object({ enabled: z.boolean(), adsenseClientId: z.string().trim().max(40).regex(/^(|ca-pub-\d{8,20})$/, "Use ca-pub-1234567890"), gamNetworkCode: z.string().trim().max(20).regex(/^\d*$/, "Digits only") }).partial(),
  thirdparty: z.object({ enabled: z.boolean(), scriptUrl: httpsOrEmpty }).partial(),
  placements: z.array(PlacementSchema).max(PLACEMENT_IDS.length),
  adsTxt: z.string().max(20_000).transform((s) => s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f<>]/g, "")),
  cspAllowlist: z.array(origin).max(30),
}).partial();

export async function getAdsConfig(svc: Services, tenantId: string): Promise<AdsConfig> {
  const s = await getDoc<Partial<AdsConfig>>(svc, tenantId, ADS_DOC, {});
  const base = structuredClone(DEFAULT_ADS);
  const out: AdsConfig = {
    ...base, ...(isPlain(s) ? s : {}),
    consent: { ...base.consent, ...(s.consent ?? {}) }, google: { ...base.google, ...(s.google ?? {}) }, thirdparty: { ...base.thirdparty, ...(s.thirdparty ?? {}) },
    placements: base.placements.map((d) => ({ ...d, ...(s.placements?.find((p) => p.id === d.id) ?? {}) })),
  };
  return out;
}
export async function saveAdsConfig(svc: Services, tenantId: string, raw: unknown): Promise<AdsConfig> {
  const parsed = AdsConfigSchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(422, "validation_failed", "Some fields are invalid", parsed.error.flatten());
  const cur = await getAdsConfig(svc, tenantId);
  const p = parsed.data;
  const next: AdsConfig = {
    ...cur, ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
    consent: { ...cur.consent, ...p.consent }, google: { ...cur.google, ...p.google }, thirdparty: { ...cur.thirdparty, ...p.thirdparty },
    placements: cur.placements.map((d) => { const u = p.placements?.find((x) => x.id === d.id); return u ? { ...d, ...u } : d; }),
    adsTxt: p.adsTxt ?? cur.adsTxt, cspAllowlist: p.cspAllowlist ?? cur.cspAllowlist,
  };
  await putDoc(svc, tenantId, ADS_DOC, next);
  return next;
}
/** No adsTxt; snippets and slot ids of disabled placements are removed. */
export function publicAds(cfg: AdsConfig): PublicAdsConfig {
  const { adsTxt: _a, ...rest } = cfg;
  return { ...rest, placements: cfg.placements.map((p) => p.enabled && cfg.enabled ? p : { ...p, googleSlot: undefined, thirdpartySnippet: undefined }) };
}

/* ------------------------------ creatives ------------------------------ */
type StoredCreative = Omit<AdCreative, "impressions" | "clicks">;
const CreativeSchema = z.object({
  name: text(100).pipe(z.string().min(1)), sponsor: text(100), active: z.boolean().default(true),
  placements: z.array(z.enum(PLACEMENT_IDS)).max(PLACEMENT_IDS.length).default([]),
  mediaKind: z.enum(["image", "video"]).default("image"),
  mediaUrl: z.string().trim().max(600).refine((v) => isHttpsUrl(v), "Media must be an https:// URL"),
  mobileMediaUrl: httpsOrEmpty.optional(),
  alt: text(200).default(""),
  link: z.string().trim().max(1000).refine((v) => isHttpUrl(v) || /^\/(?!\/)[^\s\\]*$/.test(v), "Link must be an http(s) URL or a /path"),
  startAt: z.string().trim().max(40).refine((v) => v === "" || !Number.isNaN(Date.parse(v)), "Invalid date").optional(),
  endAt: z.string().trim().max(40).refine((v) => v === "" || !Number.isNaN(Date.parse(v)), "Invalid date").optional(),
  weight: z.number().int().min(1).max(1000).default(1),
});
export const parseCreative = (raw: unknown): Omit<StoredCreative, "id"> => {
  const r = CreativeSchema.safeParse(raw);
  if (!r.success) throw new HttpError(422, "validation_failed", "Some fields are invalid", r.error.flatten());
  const d = r.data;
  return { ...d, mobileMediaUrl: d.mobileMediaUrl || undefined, startAt: d.startAt || undefined, endAt: d.endAt || undefined };
};
export async function loadCreatives(svc: Services, tenantId: string): Promise<StoredCreative[]> {
  const d = await getDoc<StoredCreative[]>(svc, tenantId, CREATIVES_DOC, []);
  return Array.isArray(d) ? d : [];
}
export const saveCreatives = (svc: Services, tenantId: string, list: StoredCreative[]) => putDoc(svc, tenantId, CREATIVES_DOC, list.slice(0, MAX_CREATIVES));

export async function statsFor(svc: Services, tenantId: string): Promise<Map<string, { impressions: number; clicks: number }>> {
  const rows = await svc.db.all<{ ad_id: string; impressions: number; clicks: number }>("SELECT ad_id, impressions, clicks FROM ad_stats WHERE tenant_id = ?", tenantId);
  return new Map(rows.map((r) => [r.ad_id, { impressions: r.impressions, clicks: r.clicks }]));
}
export async function withStats(svc: Services, tenantId: string, list: StoredCreative[]): Promise<AdCreative[]> {
  const st = await statsFor(svc, tenantId);
  return list.map((c) => ({ ...c, impressions: st.get(c.id)?.impressions ?? 0, clicks: st.get(c.id)?.clicks ?? 0 }));
}
export async function bump(svc: Services, tenantId: string, adId: string, kind: "impression" | "click"): Promise<void> {
  await svc.db.run(
    `INSERT INTO ad_stats (tenant_id, ad_id, impressions, clicks) VALUES (?,?,?,?) ON CONFLICT(tenant_id, ad_id) DO UPDATE SET ${kind === "click" ? "clicks = clicks + 1" : "impressions = impressions + 1"}`,
    tenantId, adId, kind === "impression" ? 1 : 0, kind === "click" ? 1 : 0);
}

/** Weighted pick among active, in-schedule creatives of this placement. */
export function pickCreative(list: StoredCreative[], placement: AdPlacementId, now = Date.now(), rnd = Math.random()): StoredCreative | null {
  const ok = list.filter((c) => c.active && c.placements.includes(placement)
    && (!c.startAt || Date.parse(c.startAt) <= now) && (!c.endAt || Date.parse(c.endAt) >= now));
  const total = ok.reduce((a, c) => a + Math.max(1, c.weight), 0);
  if (!ok.length) return null;
  let r = rnd * total;
  for (const c of ok) { r -= Math.max(1, c.weight); if (r < 0) return c; }
  return ok[ok.length - 1];
}

/** Click destination: only http/https absolute URLs or same-site paths; anything else is refused (no open redirect through crafted data). */
export function clickTarget(svc: Services, tenant: Tenant, link: string, fallbackOrigin: string): string | null {
  if (isHttpUrl(link)) return new URL(link).toString();
  if (/^\/(?!\/)[^\s\\]*$/.test(link)) {
    const base = appBase(svc, tenant, "storefront", fallbackOrigin);
    return base ? `${base}${link}` : null;
  }
  return null;
}

/* ------------------------------ sponsored products ------------------------------ */
export async function sponsoredIds(svc: Services, tenantId: string): Promise<string[]> {
  const v = await getDoc<unknown>(svc, tenantId, SPONSORED_DOC, []);
  if (Array.isArray(v)) return v.map(String);
  if (isPlain(v)) return Object.entries(v).filter(([, on]) => on).map(([k]) => k);
  return [];
}
export async function setSponsored(svc: Services, tenantId: string, productId: string, on: boolean): Promise<void> {
  const cur = new Set(await sponsoredIds(svc, tenantId));
  if (on) { if (cur.size >= MAX_SPONSORED && !cur.has(productId)) throw new HttpError(409, "too_many_sponsored", `At most ${MAX_SPONSORED} sponsored products`); cur.add(productId); }
  else cur.delete(productId);
  await putDoc(svc, tenantId, SPONSORED_DOC, [...cur]);
}
