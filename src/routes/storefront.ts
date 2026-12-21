/** Storefront branding/config/pages + ads (public delivery + admin management) + /ads.txt. */
import { z } from "zod";
import { AD_PLACEMENT_LABELS, STORE_PAGE_KEYS, type AdPlacementId, type StorePageKey } from "../contract/index.js";
import type { Ctx, Router } from "../http/router.js";
import { HttpError, notFound } from "../http/errors.js";
import { cachedJson, json, noContent, redirect, text } from "../http/respond.js";
import { randomId } from "../crypto/index.js";
import { requireFullAdmin } from "../auth/guard.js";
import { audit } from "../integrations/store.js";
import { getCatalog } from "../catalog/service.js";
import { bodyZ, parseZ } from "../sources/types.js";
import { configFromCsv, getStorefront, pageValues, pageView, saveStorefront } from "../commerce/storefrontConfig.js";
import { MAX_CREATIVES, bump, clickTarget, getAdsConfig, loadCreatives, parseCreative, pickCreative, publicAds, saveAdsConfig, saveCreatives, sponsoredIds, statsFor, withStats } from "../commerce/ads.js";

const NO_STORE = { "cache-control": "no-store" };
const ok = (data: unknown, status = 200) => json(data, status, NO_STORE);
const PLACEMENTS = Object.keys(AD_PLACEMENT_LABELS) as [AdPlacementId, ...AdPlacementId[]];
const MAX_IMPORT = 200 * 1024;

/** Where customers pay / chat is owner-only: a staff account must not be able to point payments at its own UPI id or payment link. */
async function guardOrderModes(c: Ctx, patch: unknown): Promise<void> {
  if (patch && typeof patch === "object" && !Array.isArray(patch) && "orderModes" in patch) await requireFullAdmin(c);
}
async function auditAdmin(c: Ctx, action: string, detail?: Record<string, unknown>): Promise<void> {
  const p = await c.requireAdmin();
  await audit(c.svc, c.tenant.id, p.via === "key" ? "admin-key" : `user:${p.user.id}`, "admin", action, detail);
}

export function register(r: Router): void {
  /* ------------------------------ storefront config ------------------------------ */
  r.get("/api/storefront", async (c) => cachedJson(c.req, await getStorefront(c.svc, c.tenant), "public, max-age=15, stale-while-revalidate=60"));

  r.get("/api/storefront/pages", async (c) => {
    const cfg = await getStorefront(c.svc, c.tenant);
    return cachedJson(c.req, { items: STORE_PAGE_KEYS.map((k) => { const v = pageView(cfg, k, {}); return { key: k, title: v.title, custom: v.custom }; }) }, "public, max-age=30, stale-while-revalidate=60");
  });
  r.get("/api/storefront/pages/:key", async (c) => {
    const key = c.params.key as StorePageKey;
    if (!STORE_PAGE_KEYS.includes(key)) throw notFound("page_not_found", "No such page");
    const cfg = await getStorefront(c.svc, c.tenant);
    return cachedJson(c.req, pageView(cfg, key, pageValues(c.svc, c.tenant, cfg, c.url.origin)), "public, max-age=30, stale-while-revalidate=60");
  });

  r.get("/api/admin/storefront", async (c) => ok(await getStorefront(c.svc, c.tenant)), { access: "admin" });
  r.put("/api/admin/storefront", async (c) => {
    const raw = await c.body(z.any(), 400 * 1024);
    await guardOrderModes(c, raw);
    const saved = await saveStorefront(c.svc, c.tenant, raw);
    await auditAdmin(c, "storefront_saved", { orderModes: !!raw && typeof raw === "object" && "orderModes" in raw });
    return ok(saved);
  }, { access: "admin", maxBody: 400 * 1024, rate: { limit: 60, windowSec: 60, name: "admin-storefront" } });

  r.post("/api/admin/storefront/import", async (c) => {
    const filename = (c.query("filename") ?? "storefront.csv").slice(0, 200);
    const ext = /\.(csv|json)$/i.exec(filename)?.[1]?.toLowerCase();
    if (!ext) throw new HttpError(422, "bad_file_type", "Upload a .csv or .json file.");
    const body = new TextDecoder().decode(await c.bytes(MAX_IMPORT));
    if (!body.trim()) throw new HttpError(400, "empty_file", "The file is empty.");
    let patch: unknown, ignored: string[] = [];
    if (ext === "json") { try { patch = JSON.parse(body); } catch { throw new HttpError(400, "invalid_json", "The file is not valid JSON."); } }
    else ({ patch, ignored } = configFromCsv(body));
    await guardOrderModes(c, patch);
    const config = await saveStorefront(c.svc, c.tenant, patch);
    await auditAdmin(c, "storefront_imported");
    return ok({ config, ignored });
  }, { access: "admin", maxBody: MAX_IMPORT, rate: { limit: 20, windowSec: 60, name: "admin-storefront-import" } });

  /* ------------------------------ ads: public ------------------------------ */
  r.get("/api/ads/config", async (c) => cachedJson(c.req, publicAds(await getAdsConfig(c.svc, c.tenant.id)), "public, max-age=30, stale-while-revalidate=60"));

  r.get("/api/ads/direct", async (c) => {
    const q = parseZ(z.object({ placement: z.enum(PLACEMENTS), device: z.enum(["desktop", "mobile"]).default("desktop") }), { placement: c.query("placement"), device: c.query("device") || undefined });
    const cfg = await getAdsConfig(c.svc, c.tenant.id);
    const pl = cfg.placements.find((p) => p.id === q.placement);
    if (!cfg.enabled || !pl?.enabled || pl.provider !== "direct") return ok({ ad: null });
    const ad = pickCreative(await loadCreatives(c.svc, c.tenant.id), q.placement);
    if (!ad) return ok({ ad: null });
    return ok({ ad: { id: ad.id, name: ad.name, sponsor: ad.sponsor, mediaKind: ad.mediaKind, mediaUrl: q.device === "mobile" && ad.mobileMediaUrl ? ad.mobileMediaUrl : ad.mediaUrl, alt: ad.alt, clickUrl: `/api/ads/${ad.id}/click` } });
  }, { rate: { limit: 240, windowSec: 60, name: "ads-direct" } });

  r.get("/api/ads/sponsored", async (c) => {
    const q = parseZ(z.object({ category: z.string().max(300).optional(), q: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(24).default(6) }), { category: c.query("category") || undefined, q: c.query("q") || undefined, limit: c.query("limit") || undefined });
    const cfg = await getAdsConfig(c.svc, c.tenant.id);
    if (!cfg.enabled) return ok({ items: [] });
    const snap = await getCatalog(c.svc, c.tenant);
    let items = snap.live ? snap.index.byIds(await sponsoredIds(c.svc, c.tenant.id)).filter((p) => p.status === "active") : [];
    if (q.category) { const cat = q.category.toLowerCase().replace(/^\/+|\/+$/g, ""); items = items.filter((p) => p.categoryHandle === cat || p.categoryHandle.startsWith(`${cat}/`)); }
    if (q.q) {
      const toks = q.q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
      items = items.filter((p) => { const hay = `${p.title} ${p.brand ?? ""} ${p.category} ${p.tags.join(" ")}`.toLowerCase(); return toks.some((t) => hay.includes(t)); });
    }
    return ok({ items: items.slice(0, q.limit).map((p) => ({ ...p, sponsored: true })) });
  }, { rate: { limit: 240, windowSec: 60, name: "ads-sponsored" } });

  r.post("/api/ads/event", async (c) => {
    const b = await bodyZ(c, z.object({ kind: z.enum(["impression", "click"]), adId: z.string().trim().max(80).optional(), productId: z.string().trim().max(200).optional(), placement: z.enum(PLACEMENTS) }), 1024);
    // only known targets are counted, so stats can't be inflated with made-up ids
    let key: string | null = null;
    if (b.adId) { if ((await loadCreatives(c.svc, c.tenant.id)).some((a) => a.id === b.adId)) key = b.adId; }
    else if (b.productId && (await sponsoredIds(c.svc, c.tenant.id)).includes(b.productId)) key = `product:${b.productId}`;
    if (key) await bump(c.svc, c.tenant.id, key, b.kind);
    return noContent();
  }, { rate: { limit: 120, windowSec: 60, name: "ads-event" }, maxBody: 1024 });

  r.get("/api/ads/:id/click", async (c) => {
    const ad = (await loadCreatives(c.svc, c.tenant.id)).find((a) => a.id === c.params.id);
    const dest = ad ? clickTarget(c.svc, c.tenant, ad.link, c.url.origin) : null;
    if (!ad || !dest) throw notFound("ad_not_found", "No such ad");
    // count a click once per visitor per minute
    const dedupe = `adclick:${c.tenant.id}:${ad.id}:${c.ip}`;
    if (!(await c.svc.kv.get(dedupe))) { await c.svc.kv.put(dedupe, "1", 60); await bump(c.svc, c.tenant.id, ad.id, "click"); }
    return redirect(dest, 302, { "cache-control": "no-store", "referrer-policy": "no-referrer" });
  }, { rate: { limit: 60, windowSec: 60, name: "ads-click" } });

  r.get("/ads.txt", async (c) => text((await getAdsConfig(c.svc, c.tenant.id)).adsTxt, 200, "text/plain; charset=utf-8", { "cache-control": "public, max-age=300" }));

  /* ------------------------------ ads: admin ------------------------------ */
  r.get("/api/admin/ads", async (c) => ok(await getAdsConfig(c.svc, c.tenant.id)), { access: "admin" });
  // ad config can load third-party scripts into the storefront: owners only, not staff
  r.put("/api/admin/ads", async (c) => { await requireFullAdmin(c); const saved = await saveAdsConfig(c.svc, c.tenant.id, await c.body(z.any(), 64 * 1024)); await auditAdmin(c, "ads_config_saved"); return ok(saved); }, { access: "admin", maxBody: 64 * 1024, rate: { limit: 60, windowSec: 60, name: "admin-ads" } });

  r.get("/api/admin/ads/creatives", async (c) => ok({ items: await withStats(c.svc, c.tenant.id, await loadCreatives(c.svc, c.tenant.id)) }), { access: "admin" });
  r.post("/api/admin/ads/creatives", async (c) => {
    await requireFullAdmin(c); // creatives carry click-through links shown to shoppers
    const body = parseCreative(await c.body(z.any(), 16 * 1024));
    const list = await loadCreatives(c.svc, c.tenant.id);
    if (list.length >= MAX_CREATIVES) throw new HttpError(409, "too_many_creatives", `At most ${MAX_CREATIVES} creatives`);
    const creative = { id: randomId("ad"), ...body };
    await saveCreatives(c.svc, c.tenant.id, [...list, creative]);
    return ok({ ...creative, impressions: 0, clicks: 0 }, 201);
  }, { access: "admin", maxBody: 16 * 1024, rate: { limit: 60, windowSec: 60, name: "admin-ads" } });
  r.put("/api/admin/ads/creatives/:id", async (c) => {
    await requireFullAdmin(c); // creatives carry click-through links shown to shoppers
    const body = parseCreative(await c.body(z.any(), 16 * 1024));
    const list = await loadCreatives(c.svc, c.tenant.id);
    const i = list.findIndex((a) => a.id === c.params.id);
    if (i < 0) throw notFound("ad_not_found", "No such creative");
    list[i] = { id: list[i].id, ...body };
    await saveCreatives(c.svc, c.tenant.id, list);
    return ok((await withStats(c.svc, c.tenant.id, [list[i]]))[0]);
  }, { access: "admin", maxBody: 16 * 1024, rate: { limit: 60, windowSec: 60, name: "admin-ads" } });
  r.del("/api/admin/ads/creatives/:id", async (c) => {
    await requireFullAdmin(c); // creatives carry click-through links shown to shoppers
    const list = await loadCreatives(c.svc, c.tenant.id);
    if (!list.some((a) => a.id === c.params.id)) throw notFound("ad_not_found", "No such creative");
    await saveCreatives(c.svc, c.tenant.id, list.filter((a) => a.id !== c.params.id));
    await c.svc.db.run("DELETE FROM ad_stats WHERE tenant_id = ? AND ad_id = ?", c.tenant.id, c.params.id);
    return noContent();
  }, { access: "admin", rate: { limit: 60, windowSec: 60, name: "admin-ads" } });

  r.get("/api/admin/ads/stats", async (c: Ctx) => {
    const [list, st] = await Promise.all([loadCreatives(c.svc, c.tenant.id), statsFor(c.svc, c.tenant.id)]);
    const row = (id: string) => { const s = st.get(id) ?? { impressions: 0, clicks: 0 }; return { id, impressions: s.impressions, clicks: s.clicks, ctr: s.impressions ? Math.round((s.clicks / s.impressions) * 10_000) / 10_000 : 0 }; };
    return ok({ creatives: list.map((a) => row(a.id)), sponsored: [...st.keys()].filter((k) => k.startsWith("product:")).map((k) => ({ ...row(k), productId: k.slice(8) })) });
  }, { access: "admin" });
}

