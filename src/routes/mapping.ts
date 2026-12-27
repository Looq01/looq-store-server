/** Admin: column mapping, source config/validate/template/import, admin product list, and the Google Sheet webhook. */
import { z } from "zod";
import { SCHEMA_BY_KEY, mapFromSuggestions, suggestMapping, type ColumnMap, type MappingStatus, type Product, type ProductPage, type ValidationReport } from "../contract/index.js";
import type { Ctx, Principal, Router } from "../http/router.js";
import { HttpError, badRequest, conflict, unavailable } from "../http/errors.js";
import { json } from "../http/respond.js";
import { hmacHex, safeEqual } from "../crypto/index.js";
import { delDoc, getDoc } from "../storage/docs.js";
import { toCsv } from "../catalog/csv.js";
import { buildTemplateGrid } from "../catalog/parse.js";
import { writeXlsx } from "../catalog/xlsx.js";
import {
  evaluateGrid, getCatalog, getRawGrid, invalidateCatalog, loadMappingHistory, loadSavedMapping, resetCatalog, saveMapping, sourceInfo,
  type Evaluation,
} from "../catalog/service.js";
import { gridFromBytes } from "../sources/files.js";
import { parseSheetUrl, readSheetCellAsRobot, serviceAccountEmail } from "../sources/gsheet.js";
import { assertPublicHttpsUrl, bodyZ, isPrivateHost, type SourceKind } from "../sources/types.js";
import { updateTenant, type SourceConfig } from "../tenancy/tenants.js";
import { background } from "../services.js";
import { getConnection } from "../sources/gsheetOauth.js";
import { requireFullAdmin } from "../auth/guard.js";
import { audit } from "../integrations/store.js";
import { escapeLike } from "../commerce/util.js";

const MAX_IMPORT = 5 * 1024 * 1024;

/* ------------------------------ mapping status ------------------------------ */
function statusOf(ev: Evaluation): MappingStatus {
  return {
    state: ev.state, sheet: ev.sheet, headers: ev.headers, sampleRows: ev.sampleRows, suggestions: ev.suggestions,
    mapping: ev.saved, issues: ev.issues, preview: ev.products.slice(0, 6), report: ev.report, checkedAt: new Date().toISOString(),
  };
}
function unsupportedStatus(kind: string): MappingStatus {
  return {
    state: "unsupported", sheet: kind, headers: [], sampleRows: [], suggestions: suggestMapping([]), mapping: null,
    issues: [], preview: [], report: null, checkedAt: new Date().toISOString(),
  };
}

async function currentStatus(c: Ctx, o: { force?: boolean; override?: ColumnMap | null } = {}): Promise<MappingStatus> {
  const raw = await getRawGrid(c.svc, c.tenant, { force: o.force });
  if (!raw) return unsupportedStatus(c.tenant.config.source.kind);
  const ev = await evaluateGrid(c.svc, c.tenant, raw.grid, raw.sheet, { autoSave: !o.override, override: o.override });
  return statusOf(ev);
}

const MappingBody = z.object({
  mappings: z.record(z.string().max(60), z.union([z.string().max(200), z.null()])).default({}),
  custom: z.array(z.string().max(200)).max(300).default([]),
  ignored: z.array(z.string().max(200)).max(300).default([]),
});

/** Validate a draft against the live sheet headers and turn it into a ColumnMap. */
async function draftMap(c: Ctx, headers: string[], saved: ColumnMap | null, confirmed: boolean): Promise<ColumnMap> {
  const body = await bodyZ(c, MappingBody, 64 * 1024);
  const have = new Set(headers);
  const errors: Record<string, string> = {};
  const used = new Map<string, string>();
  const mappings: Record<string, string | null> = {};
  for (const [key, header] of Object.entries(body.mappings)) {
    if (!SCHEMA_BY_KEY[key]) { errors[key] = "Unknown store field"; continue; }
    const h = header == null || header === "" ? null : header.trim();
    if (h && !have.has(h)) { errors[key] = `Column '${h}' does not exist in the sheet`; continue; }
    if (h) {
      if (used.has(h)) { errors[key] = `Column '${h}' is already used for '${used.get(h)}'`; continue; }
      used.set(h, key);
    }
    mappings[key] = h;
  }
  for (const h of [...body.custom, ...body.ignored]) if (!have.has(h)) errors[`column:${h}`] = `Column '${h}' does not exist in the sheet`;
  for (const h of body.custom) if (used.has(h)) errors[`column:${h}`] = `Column '${h}' is mapped to a store field, it cannot also be custom`;
  if (Object.keys(errors).length) throw new HttpError(422, "validation_failed", "Some mappings are invalid", errors);
  return {
    version: (saved?.version ?? 0) + 1, updatedAt: new Date().toISOString(), mappings,
    custom: body.custom.filter((h) => !body.ignored.includes(h)), ignored: body.ignored, sheetHeaders: headers, confirmed,
  };
}

/* ------------------------------ source config ------------------------------ */
const SourceConfigBody = z.object({
  kind: z.enum(["demo", "csv", "excel", "gsheet", "medusa"]),
  sheetUrl: z.string().trim().max(500).optional(),
  fileUrl: z.string().trim().max(1000).optional(),
  productsTab: z.string().trim().max(100).optional(),
  medusa: z.object({ baseUrl: z.string().trim().max(500), publishableKey: z.string().trim().min(1).max(300) }).optional(),
});

function checkPublicUrl(c: Ctx, raw: string, what: string): string {
  if (c.svc.env.NODE_ENV === "development") {
    try { const u = new URL(raw); if (u.protocol === "https:" || u.protocol === "http:") return u.toString().replace(/\/+$/, ""); } catch { /* fall through */ }
    throw new HttpError(422, "bad_url", `${what} is not a valid URL`);
  }
  const u = assertPublicHttpsUrl(raw, what);
  if (isPrivateHost(u.hostname)) throw new HttpError(422, "bad_url", `${what} must be a public address`);
  return u.toString();
}

/** A sheet may belong to ONE store only: the platform's Google account can read every sheet shared with it, so a tenant that learns another's sheet id could otherwise read it and write order rows into it. */
export async function assertSheetFree(c: Ctx, spreadsheetId: string): Promise<void> {
  const taken = await c.svc.db.first("SELECT id FROM tenants WHERE id <> ? AND config_json LIKE ? ESCAPE '\\'", c.tenant.id, `%${escapeLike(spreadsheetId)}%`);
  if (taken) throw new HttpError(409, "sheet_in_use", "That Google Sheet is already connected to another store.");
}

/**
 * Pasting a link proves nothing: sheet ids leak (shared view links, screenshots), and the robot can read every sheet shared with it.
 * So the owner proves the sheet is theirs by typing a store-specific code into it. (Picking the sheet with Google needs no code: Google proves access.)
 */
export async function assertSheetOwned(c: Ctx, spreadsheetId: string): Promise<void> {
  const code = "looq-" + (await hmacHex(c.svc.env.SESSION_SECRET ?? "", `sheet-claim|${c.tenant.id}|${spreadsheetId}`)).slice(0, 10);
  let got = "";
  try { got = await readSheetCellAsRobot(c.svc, c.tenant, spreadsheetId, "looq_verify!A1"); } catch { /* tab missing or not shared yet: same answer */ }
  if (got !== code) throw new HttpError(422, "sheet_unverified", `To prove this sheet is yours: add a tab named looq_verify, type ${code} in its cell A1, then save again. (You can delete that tab afterwards.)`);
}

/** Shared tail of every "point this store at a new source" route (paste a link, or pick a sheet with Google): save, drop a stale column map, reset the catalogue, audit. */
export async function commitSourceConfig(c: Ctx, me: Principal, next: SourceConfig, identity: string): Promise<SourceConfig> {
  const prev = c.tenant.config.source;
  const prevId = prev.kind + (prev.kind === "gsheet" ? `:${prev.spreadsheetId}` : prev.kind === "medusa" ? `:${prev.medusa?.baseUrl}` : prev.filePath ? `:${prev.filePath}` : prev.fileUrl ? `:${prev.fileUrl}` : "");
  const t = await updateTenant(c.svc, c.tenant, { config: { source: next } });
  c.tenant = t;
  if (prevId !== identity) await delDoc(c.svc, t.id, "mapping:current"); // different data: the old column map no longer applies
  resetCatalog(t.id);
  await audit(c.svc, t.id, me.via === "key" ? "admin-key" : `user:${me.user.id}`, "admin", "source_config_saved", { kind: next.kind, ...(next.kind === "gsheet" ? { auth: next.auth ?? "service_account" } : {}) });
  return next;
}

export function publicConfig(src: SourceConfig) {
  return {
    kind: src.kind,
    ...(src.kind === "gsheet" ? { auth: src.auth ?? "service_account" } : {}),
    sheetUrl: src.sheetUrl ?? "",
    fileUrl: src.fileUrl ?? "",
    productsTab: src.productsTab ?? "",
    hasLocalFile: !!src.filePath,
    medusa: src.medusa ? { baseUrl: src.medusa.baseUrl, publishableKey: src.medusa.publishableKey } : undefined,
  };
}

/* ------------------------------ admin products ------------------------------ */
async function sponsoredSet(c: Ctx): Promise<Set<string>> {
  const v = await getDoc<unknown>(c.svc, c.tenant.id, "sponsored:ids", []);
  if (Array.isArray(v)) return new Set(v.map(String));
  if (v && typeof v === "object") return new Set(Object.entries(v as Record<string, unknown>).filter(([, on]) => on).map(([k]) => k));
  return new Set();
}

export function register(r: Router): void {
  /* ---- mapping ---- */
  r.get("/api/admin/source/mapping", async (c) => json(await currentStatus(c)), { access: "admin" });
  r.post("/api/admin/source/mapping/check", async (c) => {
    invalidateCatalog(c.tenant.id);
    const st = await currentStatus(c, { force: true });
    background(c.svc, "catalog-refresh", getCatalog(c.svc, c.tenant, { force: false }));
    return json(st);
  }, { access: "admin", rate: { limit: 30, windowSec: 60, name: "mapping-check" } });
  r.post("/api/admin/source/mapping/preview", async (c) => {
    const raw = await getRawGrid(c.svc, c.tenant);
    if (!raw) return json(unsupportedStatus(c.tenant.config.source.kind));
    const headers = (raw.grid[0] ?? []).map((h) => String(h ?? "").trim());
    const draft = await draftMap(c, headers, await loadSavedMapping(c.svc, c.tenant.id), false);
    return json(await currentStatus(c, { override: draft }));
  }, { access: "admin", rate: { limit: 120, windowSec: 60, name: "mapping-preview" } });
  r.put("/api/admin/source/mapping", async (c) => {
    const raw = await getRawGrid(c.svc, c.tenant);
    if (!raw) throw conflict("mapping_unsupported", "Column mapping applies to Google Sheet, Excel and CSV sources only.");
    const headers = (raw.grid[0] ?? []).map((h) => String(h ?? "").trim());
    const map = await draftMap(c, headers, await loadSavedMapping(c.svc, c.tenant.id), true);
    await saveMapping(c.svc, c.tenant.id, map);
    invalidateCatalog(c.tenant.id);
    const st = await currentStatus(c);
    background(c.svc, "catalog-refresh", getCatalog(c.svc, c.tenant));
    return json(st);
  }, { access: "admin" });
  r.get("/api/admin/source/mapping/history", async (c) => json({ items: await loadMappingHistory(c.svc, c.tenant.id) }), { access: "admin" });

  /* ---- source overview (v1 shape; the admin module may also serve it) ---- */
  r.get("/api/admin/source", async (c) => {
    const snap = await getCatalog(c.svc, c.tenant);
    const src = c.tenant.config.source;
    const connection: Record<string, string> = {};
    if (src.spreadsheetId || src.sheetUrl) connection["Sheet"] = src.spreadsheetId ?? parseSheetUrl(src.sheetUrl ?? "")?.spreadsheetId ?? "";
    if (src.fileUrl) connection["File"] = src.fileUrl;
    if (src.filePath) connection["File"] = src.filePath.split(/[\\/]/).pop() ?? "";
    if (src.productsTab) connection["Tab"] = src.productsTab;
    if (src.medusa?.baseUrl) connection["Medusa"] = src.medusa.baseUrl;
    const email = await serviceAccountEmail(c.svc, c.tenant);
    if (src.kind === "gsheet" && src.auth === "oauth") {
      const g = await getConnection(c.svc, c.tenant.id);
      connection["Connected via"] = g ? `Google account ${g.googleEmail}`.trim() : "Google account (disconnected: reconnect it)";
    } else if (src.kind === "gsheet" && email) { connection["Service account"] = email; connection["serviceAccountEmail"] = email; }
    if (snap.error) connection["Last error"] = snap.error;
    if (snap.mirrorNote) connection["Orders"] = snap.mirrorNote;
    return json({ info: await sourceInfo(c.svc, c.tenant), connection, report: snap.report, template: { csv: "/api/admin/source/template?format=csv", xlsx: "/api/admin/source/template?format=xlsx" } });
  }, { access: "admin" });

  r.get("/api/admin/source/config", async (c) => {
    const email = await serviceAccountEmail(c.svc, c.tenant);
    return json({ ...publicConfig(c.tenant.config.source), serviceAccountEmail: email ?? undefined });
  }, { access: "admin" });

  r.put("/api/admin/source/config", async (c) => {
    const me = await requireFullAdmin(c); // repoints where the store's data comes from (and where the server fetches): owners only, not staff
    const b = await bodyZ(c, SourceConfigBody);
    const prev = c.tenant.config.source;
    const next: SourceConfig = { kind: b.kind as SourceKind };
    if (b.productsTab) next.productsTab = b.productsTab;
    let identity = b.kind as string;
    if (b.kind === "gsheet") {
      const p = b.sheetUrl ? parseSheetUrl(b.sheetUrl) : null;
      if (!p || !/^https:\/\/docs\.google\.com\/spreadsheets\//i.test(b.sheetUrl ?? "")) throw new HttpError(422, "bad_sheet_url", "Paste the full link of your Google Sheet (docs.google.com/spreadsheets/d/…).");
      await assertSheetFree(c, p.spreadsheetId);
      const sameSheet = prev.kind === "gsheet" && prev.spreadsheetId === p.spreadsheetId;
      if (!sameSheet && c.svc.env.NODE_ENV === "production") await assertSheetOwned(c, p.spreadsheetId);
      next.sheetUrl = b.sheetUrl; next.spreadsheetId = p.spreadsheetId;
      // re-saving the SAME sheet (e.g. to change the products tab) must not silently drop the Google-account connection; a different pasted link uses the robot e-mail
      if (prev.kind === "gsheet" && prev.auth === "oauth" && prev.spreadsheetId === p.spreadsheetId) next.auth = "oauth";
      identity += `:${p.spreadsheetId}`;
    } else if (b.kind === "csv" || b.kind === "excel") {
      if (b.fileUrl) { next.fileUrl = checkPublicUrl(c, b.fileUrl, "File URL"); identity += `:${next.fileUrl}`; }
      else if (prev.filePath && prev.kind === b.kind) { next.filePath = prev.filePath; identity += `:${prev.filePath}`; }
      else throw new HttpError(422, "file_url_required", "Add a direct https link to your file.");
    } else if (b.kind === "medusa") {
      if (!b.medusa) throw new HttpError(422, "medusa_required", "Enter your Medusa address and publishable key.");
      next.medusa = { baseUrl: checkPublicUrl(c, b.medusa.baseUrl, "Medusa URL").replace(/\/+$/, ""), publishableKey: b.medusa.publishableKey };
      identity += `:${next.medusa.baseUrl}`;
    }
    await commitSourceConfig(c, me, next, identity);
    const t = c.tenant;
    const email = await serviceAccountEmail(c.svc, t);
    return json({ ...publicConfig(next), serviceAccountEmail: email ?? undefined });
  }, { access: "admin" });

  r.post("/api/admin/source/validate", async (c) => {
    invalidateCatalog(c.tenant.id);
    const snap = await getCatalog(c.svc, c.tenant, { force: true });
    const report: ValidationReport = snap.report ?? { ok: snap.live, live: snap.live, source: c.tenant.config.source.kind as ValidationReport["source"], rowCount: 0, productCount: snap.products.length, variantCount: 0, columnsFound: [], missingRequired: [], unknownColumns: [], issues: [] };
    const extra: ValidationReport["issues"] = [];
    if (snap.error) extra.push({ severity: "error", code: "source_error", message: snap.error });
    for (const i of snap.mappingIssues ?? []) if (i.code !== "row_issue" && i.severity !== "info") extra.push({ severity: i.severity === "error" ? "error" : "warning", code: i.code, message: i.message });
    return json({ ...report, live: snap.live, ok: report.ok && !snap.error, issues: [...extra, ...report.issues], info: await sourceInfo(c.svc, c.tenant), stale: snap.stale, mappingState: snap.mappingState });
  }, { access: "admin", rate: { limit: 20, windowSec: 60, name: "validate" } });

  r.get("/api/admin/source/template", async (c) => {
    const format = c.query("format") === "xlsx" ? "xlsx" : "csv";
    const grid = buildTemplateGrid();
    if (format === "xlsx") {
      const bytes = await writeXlsx([{ name: "Products", rows: grid }]);
      return new Response(bytes as BodyInit, { headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": 'attachment; filename="looq-products-template.xlsx"', "cache-control": "no-store" } });
    }
    return new Response("\uFEFF" + toCsv(grid), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="looq-products-template.csv"', "cache-control": "no-store" } });
  }, { access: "admin" });

  /* ---- import (dry run only: sheets/Excel are the source of truth) ---- */
  r.post("/api/admin/import", async (c) => {
    const filename = (c.query("filename") ?? "products.csv").slice(0, 200);
    const ext = /\.(csv|xlsx)$/i.exec(filename)?.[1]?.toLowerCase();
    if (!ext) throw new HttpError(422, "bad_file_type", "Upload a .csv or .xlsx file.");
    const dry = /^(1|true|yes)$/i.test(c.query("dryRun") ?? "");
    const bytes = await c.bytes(MAX_IMPORT);
    if (!bytes.length) throw badRequest("empty_file", "The file is empty.");
    const { grid, sheet } = await gridFromBytes(bytes, ext === "xlsx", undefined, filename);
    const headers = (grid[0] ?? []).map((h) => String(h ?? "").trim());
    const sug = suggestMapping(headers, grid.slice(1, 6));
    const saved = await loadSavedMapping(c.svc, c.tenant.id);
    const usable = saved && saved.confirmed && Object.values(saved.mappings).every((h) => !h || headers.includes(h)) ? saved : null;
    const override = sug.autoConfirmable ? mapFromSuggestions(headers, sug, null, { confirmed: false }) : usable ?? mapFromSuggestions(headers, sug, null, { confirmed: false });
    const ev = await evaluateGrid(c.svc, c.tenant, grid, sheet, { override });
    const report = ev.report ?? ({ ok: false, live: false, source: ext, rowCount: 0, productCount: 0, variantCount: 0, columnsFound: [], missingRequired: [], unknownColumns: [], issues: [] } as unknown as ValidationReport);
    if (dry) return json({ report, imported: 0, dryRun: true });
    throw conflict("read_only_source", "Products are read from your connected Google Sheet / Excel file, so they can't be imported here. Edit your sheet or file instead and it will refresh automatically.", { report });
  }, { access: "admin", maxBody: MAX_IMPORT, rate: { limit: 30, windowSec: 60, name: "import" } });

  /* ---- admin product list (incl. drafts) ---- */
  r.get("/api/admin/products", async (c) => {
    const snap = await getCatalog(c.svc, c.tenant);
    const limit = Math.min(100, Math.max(1, Math.floor(Number(c.query("limit")) || 24)));
    const page = Math.max(1, Math.floor(Number(c.query("page")) || 1));
    const q = (c.query("q") ?? "").trim().slice(0, 200) || undefined;
    const status = c.query("status");
    const spons = await sponsoredSet(c);
    const flag = (p: Product): Product => ({ ...p, sponsored: spons.has(p.id) || spons.has(p.handle) });
    let out: ProductPage;
    if (!snap.live) out = { items: [], total: 0, page, limit, nextCursor: null, categories: [] };
    else if (status === "active" || status === "draft" || status === "archived") {
      const all: Product[] = [];
      let cursor: string | undefined;
      for (let g = 0; g < 100; g++) {
        const pg = snap.index.query({ q, includeInactive: true, limit: 60, cursor, page: cursor ? undefined : 1 });
        all.push(...pg.items);
        if (!pg.nextCursor) break;
        cursor = pg.nextCursor;
      }
      const f = all.filter((p) => p.status === status);
      out = { items: f.slice((page - 1) * limit, page * limit), total: f.length, page, limit, nextCursor: page * limit < f.length ? String(page + 1) : null, categories: [] };
    } else out = snap.index.query({ q, includeInactive: true, limit, page });
    return json({ ...out, items: out.items.map(flag) });
  }, { access: "admin" });

  /* ---- Google Sheet change webhook (Apps Script onEdit) ---- */
  r.post("/webhooks/gsheet", async (c) => {
    const secret = c.svc.env.GSHEET_WEBHOOK_SECRET;
    if (!secret) throw unavailable("webhook_disabled", "Sheet webhook is not configured on this server");
    const sent = c.header("x-webhook-secret") ?? "";
    if (!sent || !safeEqual(sent, secret)) throw new HttpError(401, "unauthorized", "Bad webhook secret");
    await c.bytes(4 * 1024).catch(() => undefined);
    invalidateCatalog(c.tenant.id);
    background(c.svc, "gsheet-webhook", getCatalog(c.svc, c.tenant, { force: true }));
    return json({ ok: true }, 202);
  }, { noCsrf: true, rate: { limit: 60, windowSec: 60, name: "gsheet-webhook" }, maxBody: 4 * 1024 });
}
