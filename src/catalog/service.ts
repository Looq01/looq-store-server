/**
 * Catalogue service: per-tenant snapshot cache (TTL, request coalescing, stale-on-error), the column-mapping pipeline
 * for tabular sources, the stock overlay (sold units live in the DB, never in the owner's product rows) and SourceInfo.
 */
import {
  applyMapping, diffMapping, mapFromSuggestions, suggestMapping, SCHEMA_BY_KEY,
  type ColumnMap, type MappingIssue, type MappingStatus, type MappingSuggestionResult,
  type PaymentMethod, type Product, type SourceCapabilities, type SourceInfo, type ValidationIssue, type ValidationReport,
} from "../contract/index.js";
import type { Services } from "../services.js";
import { emit } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { getDoc, putDoc } from "../storage/docs.js";
import { sourceFor } from "../sources/index.js";
import { gridLimitIssues, type SourceWriteInfo } from "../sources/types.js";
import { parseProducts } from "./parse.js";
import { codFeeFor } from "../commerce/cart.js";
import { CatalogIndex } from "./index.js";

export interface CatalogSnapshot {
  index: CatalogIndex;
  products: Product[];
  report: ValidationReport | null;
  live: boolean;
  stale: boolean;
  error?: string;
  fetchedAt: string;
  capabilities: SourceCapabilities;
  sourceLabel: string;
  /** Orders can be persisted (platform DB always counts; false only for Medusa tenants and non-live catalogues). */
  canWriteOrders: boolean;
  checkoutDisabledReason?: string;
  /** Source (sheet) stock per variant_key, BEFORE the ledger overlay. takeStock needs it: the database holds only
   *  the deltas, so it cannot know the number they are added to. Absent for variants with untracked stock. */
  baseStock?: Map<string, number>;
  /* extras for the mapping screen */
  mappingState?: MappingStatus["state"];
  mappingIssues?: MappingIssue[];
  sheet?: string;
  /** Whether the source can mirror orders into the owner's sheet/file (info for admin). */
  mirrorsOrders?: boolean;
  mirrorNote?: string;
}

export const MAPPING_DOC = "mapping:current";
export const MAPPING_HISTORY_DOC = "mapping:history";
const MAX_HISTORY = 50;
const MAX_ENTRIES = 500;

/* =========================== mapping pipeline =========================== */
export interface Evaluation {
  state: MappingStatus["state"];
  sheet: string;
  headers: string[];
  sampleRows: string[][];
  suggestions: MappingSuggestionResult;
  saved: ColumnMap | null;
  /** Map actually used to parse (saved, or the suggestion for an unsaved preview). */
  effective: ColumnMap | null;
  issues: MappingIssue[];
  products: Product[];
  report: ValidationReport | null;
  live: boolean;
}

const trim = (h: unknown) => String(h ?? "").trim();

export async function loadSavedMapping(svc: Services, tenantId: string): Promise<ColumnMap | null> {
  return (await getDoc<ColumnMap | null>(svc, tenantId, MAPPING_DOC, null)) ?? null;
}
export async function loadMappingHistory(svc: Services, tenantId: string): Promise<ColumnMap[]> {
  const h = await getDoc<ColumnMap[]>(svc, tenantId, MAPPING_HISTORY_DOC, []);
  return Array.isArray(h) ? h : [];
}
export async function saveMapping(svc: Services, tenantId: string, map: ColumnMap): Promise<void> {
  await putDoc(svc, tenantId, MAPPING_DOC, map);
  const hist = await loadMappingHistory(svc, tenantId);
  await putDoc(svc, tenantId, MAPPING_HISTORY_DOC, [map, ...hist].slice(0, MAX_HISTORY));
}

/** Group row-level validation problems into compact "row_issue" entries for the issues list. */
export function rowIssues(report: ValidationReport | null): MappingIssue[] {
  if (!report) return [];
  const groups = new Map<string, { sev: ValidationIssue["severity"]; msg: string; rows: number[]; n: number }>();
  for (const i of report.issues) {
    const k = `${i.severity}|${i.code}`;
    const g = groups.get(k) ?? { sev: i.severity, msg: i.message, rows: [], n: 0 };
    g.n++;
    if (i.row != null && g.rows.length < 50 && !g.rows.includes(i.row)) g.rows.push(i.row);
    groups.set(k, g);
  }
  return [...groups.values()].slice(0, 30).map((g) => ({
    code: "row_issue" as const,
    severity: g.sev,
    message: g.n > 1 ? `${g.msg} (${g.n} rows affected)` : g.msg,
    fix: g.rows.length ? { action: "open_rows" as const, rows: g.rows } : undefined,
  }));
}

const emptyReport = (kind: ValidationReport["source"], missing: string[], found: string[]): ValidationReport => ({
  ok: false, live: false, source: kind, rowCount: 0, productCount: 0, variantCount: 0, columnsFound: found, missingRequired: missing, unknownColumns: [], issues: [],
});

/**
 * Raw grid -> products. `override` previews an unsaved map; `autoSave` persists an auto-confirmable suggestion
 * (version 1, autoConfirmed) the first time a sheet is seen.
 */
export async function evaluateGrid(
  svc: Services, tenant: Tenant, grid: string[][], sheet: string,
  o: { override?: ColumnMap | null; autoSave?: boolean } = {},
): Promise<Evaluation> {
  const headers = (grid[0] ?? []).map(trim);
  const sample = grid.slice(1, 6).map((r) => headers.map((_, i) => String(r[i] ?? "")));
  const suggestions = suggestMapping(headers, grid.slice(1, 6));
  let saved = await loadSavedMapping(svc, tenant.id);
  let effective: ColumnMap | null = o.override ?? saved;
  let issues: MappingIssue[] = [];
  let state: Evaluation["state"] = "ok";
  const kind = tenant.config.source.kind as ValidationReport["source"];
  // "your sheet is bigger than what we read": listed first so it is never buried under row problems
  const limitIssues = gridLimitIssues(grid, sheet, kind === "gsheet" ? "sheet" : "file");

  if (!effective) {
    if (o.autoSave && suggestions.autoConfirmable) {
      effective = mapFromSuggestions(headers, suggestions, null, { confirmed: true, auto: true });
      await saveMapping(svc, tenant.id, effective);
      saved = effective;
    } else {
      // unsaved: preview with the suggestion, but the catalogue is NOT live until the owner confirms
      const preview = mapFromSuggestions(headers, suggestions, null, { confirmed: false });
      const mapped = applyMapping(grid, preview);
      const p = suggestions.missingRequired.length ? { products: [] as Product[], report: emptyReport(kind, suggestions.missingRequired, headers) } : parseProducts(mapped, { sheet, currency: tenant.config.currency });
      issues = [{ code: "no_mapping_saved", severity: "error", message: "Confirm how your sheet columns map to store fields to take the catalogue live", fix: { action: "map_field" } }];
      for (const f of suggestions.missingRequired) issues.push({ code: "required_unmapped", severity: "error", message: `Required field '${SCHEMA_BY_KEY[f]?.label ?? f}' is not mapped to any column`, fix: { action: "map_field", field: f } });
      for (const s of suggestions.suggestions) if (SCHEMA_BY_KEY[s.field]?.required && s.header && s.confidence < 0.85) issues.push({ code: "low_confidence", severity: "warning", message: `'${s.header}' may not be the right column for ${SCHEMA_BY_KEY[s.field].label}`, fix: { action: "map_field", field: s.field, header: s.header } });
      const previewReport: ValidationReport = { ...p.report, live: false, issues: [...limitIssues, ...p.report.issues] };
      return { state: "needs_mapping", sheet, headers, sampleRows: sample, suggestions, saved: null, effective: preview, issues: [...issues, ...rowIssues(previewReport)], products: p.products, report: previewReport, live: false };
    }
  }

  if (!o.override || o.override === saved) issues = diffMapping(effective, headers);
  else issues = diffMapping(effective, headers).filter((i) => i.code !== "new_column");
  if (issues.length) state = "needs_remap";
  const mapped = applyMapping(grid, effective);
  const parsed = parseProducts(mapped, { sheet, currency: tenant.config.currency });
  const report: ValidationReport = { ...parsed.report, source: kind, issues: [...limitIssues, ...parsed.report.issues] };
  const live = report.live && report.missingRequired.length === 0;
  if (!live && state === "ok") state = "needs_remap";
  return { state, sheet, headers, sampleRows: sample, suggestions, saved, effective, issues: [...issues, ...rowIssues(report)], products: parsed.products, report, live };
}

/* =========================== cache =========================== */
interface Parsed { products: Product[]; report: ValidationReport | null; live: boolean; state?: MappingStatus["state"]; issues?: MappingIssue[]; sheet?: string }
interface Entry {
  sig: string;
  snap?: CatalogSnapshot;
  at: number;
  dirty: boolean;
  /** The load in progress, tagged with the Services that started it (on Workers: one request). */
  loading?: { svc: Services; since: number; promise?: Promise<CatalogSnapshot> };
  grid?: string[][];
  sheet?: string;
  revision?: string;
  parsed?: Parsed;
  parsedMapVersion?: number;
  failedNotified: boolean;
  lastIssueKey?: string;
}
const entries = new Map<string, Entry>();

function sigOf(tenant: Tenant): string {
  const s = tenant.config.source;
  return JSON.stringify([s.kind, s.sheetUrl, s.spreadsheetId, s.productsTab, s.fileUrl, s.filePath, s.medusa?.baseUrl, tenant.config.currency]);
}
function entryFor(tenant: Tenant): Entry {
  const sig = sigOf(tenant);
  let e = entries.get(tenant.id);
  if (!e || e.sig !== sig) {
    e = { sig, at: 0, dirty: true, failedNotified: false };
    entries.delete(tenant.id);
    entries.set(tenant.id, e);
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
  }
  return e;
}
const ttlMs = (svc: Services) => Math.max(5, Number(svc.env.GSHEET_POLL_SECONDS) || 60) * 1000;

/** Mark a tenant's snapshot stale (webhook, config/mapping change). The raw grid is kept so unchanged revisions stay cheap. */
export function invalidateCatalog(tenantId: string): void {
  const e = entries.get(tenantId);
  if (e) { e.dirty = true; e.parsed = undefined; }
}
/** Drop everything (source switched / disconnected). */
export function resetCatalog(tenantId: string): void { entries.delete(tenantId); }

/* =========================== stock overlay =========================== */
const MAX_OVERSOLD_LISTED = 20;
/** Warnings for variants whose sales exceed the sheet's stock. The report is the owner's, so it carries the real (negative) figure. */
function oversoldIssues(list: { title: string; label: string; short: number }[]): ValidationIssue[] {
  const out: ValidationIssue[] = list.slice(0, MAX_OVERSOLD_LISTED).map((o) => {
    const name = o.label && o.label.toLowerCase() !== "default" ? `${o.title} (${o.label})` : o.title;
    return {
      severity: "warning", code: "stock_oversold",
      message: `${name}: stock is -${o.short} — you have sold ${o.short} more than you had. Shoppers see 0 left. Check these orders and update the stock in your sheet.`,
    };
  });
  if (list.length > MAX_OVERSOLD_LISTED) {
    out.push({ severity: "warning", code: "stock_oversold", message: `${list.length - MAX_OVERSOLD_LISTED} more products have sold more than their stock. Shoppers see 0 left for them.` });
  }
  return out;
}

/** variant_key = `${product.handle}:${variant.id}`; stock_adjustments.delta is the SIGNED change applied to stock (a sale is negative). */
export async function applyStockOverlay(svc: Services, tenant: Tenant, snap: CatalogSnapshot): Promise<void> {
  // Record the source value first: the overlay below overwrites v.stock in place, and a checkout needs the base
  // to let the database decide atomically whether stock may be taken (see takeStock in commerce/stock.ts).
  const base = new Map<string, number>();
  for (const p of snap.products) for (const v of p.variants) if (v.stock != null) base.set(`${p.handle}:${v.id}`, v.stock);
  snap.baseStock = base;

  const rows = await svc.db.all<{ variant_key: string; s: number }>(
    "SELECT variant_key, SUM(delta) AS s FROM stock_adjustments WHERE tenant_id = ? GROUP BY variant_key", tenant.id);
  if (!rows.length) { snap.index = new CatalogIndex(snap.products); return; }
  const changes = new Map(rows.map((r) => [r.variant_key, Number(r.s) || 0]));
  const oversold: { title: string; label: string; short: number }[] = [];
  for (const p of snap.products) {
    let any = false;
    for (const v of p.variants) {
      const s = changes.get(`${p.handle}:${v.id}`);
      if (s && v.stock != null) {
        const real = v.stock + s;
        // Shoppers never see a negative number, but the owner must hear about it: it means more was sold than was in stock.
        if (real < 0) oversold.push({ title: p.title, label: v.label, short: -real });
        v.stock = Math.max(0, real);
        any = true;
      }
    }
    if (any) {
      const st = p.variants.map((v) => v.stock);
      p.stock = st.length && !st.includes(null) ? (st as number[]).reduce((a, b) => a + b, 0) : null;
    }
  }
  if (oversold.length && snap.report) snap.report = { ...snap.report, issues: [...oversoldIssues(oversold), ...snap.report.issues] };
  snap.index = new CatalogIndex(snap.products);
}

/* =========================== build =========================== */
function baseSnapshot(info: SourceWriteInfo, label: string, p: Parsed, medusa: boolean): CatalogSnapshot {
  const live = p.live;
  return {
    index: new CatalogIndex([]),
    products: live ? p.products : [],
    report: p.report,
    live,
    stale: false,
    fetchedAt: new Date().toISOString(),
    capabilities: { ...info.capabilities, catalogEdit: false },
    sourceLabel: label,
    canWriteOrders: live && !medusa,
    checkoutDisabledReason: medusa ? "This store checks out through Medusa." : live ? undefined : "The catalogue isn't live yet. The owner needs to finish connecting the product source.",
    mappingState: p.state,
    mappingIssues: p.issues,
    sheet: p.sheet,
    mirrorsOrders: info.canWriteOrders,
    mirrorNote: info.reason,
  };
}

async function build(svc: Services, tenant: Tenant, e: Entry, force: boolean): Promise<CatalogSnapshot> {
  const source = sourceFor(tenant);
  const info = await source.capabilities(svc, tenant);
  const r = await source.load(svc, tenant, { force, revision: force ? undefined : e.revision });
  const saved = await loadSavedMapping(svc, tenant.id);
  let parsed: Parsed;
  if (r.kind === "products") {
    const n = r.products.length;
    parsed = {
      products: r.products, live: true, state: "unsupported", issues: [], sheet: source.label,
      report: r.report ?? { ok: true, live: true, source: tenant.config.source.kind as ValidationReport["source"], rowCount: n, productCount: n, variantCount: r.products.reduce((a, p) => a + p.variants.length, 0), columnsFound: [], missingRequired: [], unknownColumns: [], issues: [] },
    };
  } else {
    let grid = r.grid;
    if (r.unchanged) {
      if (e.grid) grid = e.grid;
      else return build(svc, tenant, e, true); // cached grid lost: reload for real
    } else { e.grid = r.grid; e.sheet = r.sheet; }
    if (r.revision) e.revision = r.revision;
    if (r.unchanged && e.parsed && e.parsedMapVersion === (saved?.version ?? 0)) parsed = e.parsed;
    else {
      const ev = await evaluateGrid(svc, tenant, grid, r.sheet || e.sheet || "", { autoSave: true });
      parsed = { products: ev.products, report: ev.report, live: ev.live, state: ev.state, issues: ev.issues, sheet: ev.sheet };
      const version = (await loadSavedMapping(svc, tenant.id))?.version ?? 0;
      // another request may have read a newer grid while we parsed this one: don't cache ours against its revision
      if (e.grid === grid) { e.parsed = parsed; e.parsedMapVersion = version; }
    }
    const key = `${parsed.state}|${(parsed.issues ?? []).filter((i) => i.code !== "row_issue").map((i) => i.message).join(";")}`;
    if (parsed.state !== "ok" && key !== e.lastIssueKey) {
      e.lastIssueKey = key;
      const first = (parsed.issues ?? []).find((i) => i.severity === "error") ?? (parsed.issues ?? [])[0];
      if (first) emit(svc, { type: "mapping.issue", tenantId: tenant.id, message: first.message });
    } else if (parsed.state === "ok") e.lastIssueKey = undefined;
  }
  const snap = baseSnapshot(info, source.label, parsed, tenant.config.source.kind === "medusa");
  snap.products = snap.products.map((p) => structuredClone(p)); // owner data stays untouched; overlay mutates the clone
  await applyStockOverlay(svc, tenant, snap);
  return snap;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

export async function getCatalog(svc: Services, tenant: Tenant, opts: { force?: boolean } = {}): Promise<CatalogSnapshot> {
  const e = entryFor(tenant);
  const ttl = ttlMs(svc);
  if (!opts.force && e.snap && !e.dirty && Date.now() - e.at < ttl) return e.snap;
  // Join a load only if the same Services started it: every request on Node, only this request on Workers. Workers cancels
  // the I/O of a request whose client goes away, so its promise never settles and `finally` never runs; awaiting it from
  // another request fails, which used to take the shop's whole catalogue down until the isolate was recycled.
  const running = e.loading;
  if (running?.svc === svc) return running.promise!;
  // Another request is refreshing right now: answer from the last snapshot rather than read the source twice.
  if (!opts.force && running && e.snap && !e.dirty && Date.now() - running.since < 10_000) return e.snap;
  const force = !!opts.force;
  const loading: NonNullable<Entry["loading"]> = { svc, since: Date.now() };
  loading.promise = (async () => {
    try {
      const snap = await build(svc, tenant, e, force);
      e.snap = snap; e.at = Date.now(); e.dirty = false; e.failedNotified = false;
      return snap;
    } catch (err) {
      const message = errMsg(err);
      console.error(`[catalog:${tenant.slug}] load failed:`, message);
      if (!e.failedNotified) { e.failedNotified = true; emit(svc, { type: "connector.failed", tenantId: tenant.id, message }); }
      let snap: CatalogSnapshot;
      if (e.snap) snap = { ...e.snap, stale: true, error: message };
      else {
        const source = sourceFor(tenant);
        const info = await source.capabilities(svc, tenant).catch(() => ({ capabilities: { read: false, write: false, realtime: false, catalogEdit: false }, canWriteOrders: false } as SourceWriteInfo));
        snap = baseSnapshot(info, source.label, { products: [], report: null, live: false }, tenant.config.source.kind === "medusa");
        snap.error = message;
        snap.checkoutDisabledReason = "The product source is unreachable right now.";
      }
      e.snap = snap;
      e.at = Date.now() - ttl + 10_000; // retry in ~10 s instead of hammering a failing source
      e.dirty = false;
      return snap;
    } finally {
      if (e.loading === loading) e.loading = undefined;
    }
  })();
  e.loading = loading;
  return loading.promise;
}

/** Raw grid of the tabular source (cached with the snapshot); `force` re-reads from the source. */
export async function getRawGrid(svc: Services, tenant: Tenant, opts: { force?: boolean } = {}): Promise<{ grid: string[][]; sheet: string } | null> {
  const kind = tenant.config.source.kind;
  if (kind === "demo" || kind === "medusa") return null;
  const e = entryFor(tenant);
  if (opts.force || !e.grid) {
    const source = sourceFor(tenant);
    const r = await source.load(svc, tenant, { force: true });
    if (r.kind !== "tabular") return null;
    e.grid = r.grid; e.sheet = r.sheet; e.revision = r.revision; e.parsed = undefined;
    e.dirty = true;
  }
  return { grid: e.grid!, sheet: e.sheet ?? "" };
}

/* =========================== SourceInfo =========================== */
export function paymentMethodsFor(svc: Services, tenant: Tenant): PaymentMethod[] {
  const has = !!(svc.env.RAZORPAY_KEY_ID && svc.env.RAZORPAY_KEY_SECRET);
  const set = new Set<PaymentMethod>(tenant.config.paymentMethods.filter((m) => m !== "razorpay"));
  if (has) set.add("razorpay");
  // The mock card gateway is a demo tool: never offered in production.
  if (svc.env.NODE_ENV === "production" && svc.env.ALLOW_MOCK_PAYMENTS !== "true") set.delete("mock");
  return [...set];
}

export async function sourceInfo(svc: Services, tenant: Tenant): Promise<SourceInfo> {
  const snap = await getCatalog(svc, tenant);
  const c = tenant.config;
  const issues = snap.report ? snap.report.issues.length + (snap.mappingIssues ?? []).filter((i) => i.code !== "row_issue").length : (snap.mappingIssues ?? []).length;
  return {
    source: c.source.kind as SourceInfo["source"],
    label: snap.sourceLabel,
    capabilities: snap.capabilities,
    checkoutEnabled: snap.live && snap.canWriteOrders,
    checkoutDisabledReason: snap.live && snap.canWriteOrders ? undefined : snap.checkoutDisabledReason ?? "Checkout is unavailable",
    catalogLive: snap.live,
    catalogIssues: issues,
    paymentMethods: paymentMethodsFor(svc, tenant),
    currency: c.currency,
    freeShippingOver: c.freeShippingOver,
    shippingFlat: c.shippingFlat,
    // what checkout adds, so the storefront's total matches the order total
    fees: { expressExtra: Math.max(0, c.expressExtra), codFee: codFeeFor(tenant) },
  };
}
