/** Google Sheets connector: service-account JWT + Sheets API v4 over fetch. Web Crypto only. */
import type { Order, OrderStatus } from "../contract/index.js";
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { decryptString, signJwtRS256 } from "../crypto/index.js";
import { _resetOauthState, dropCachedToken, getConnection, googleSheetsCreds, oauthAccessToken } from "./gsheetOauth.js";
import { safeRow } from "../catalog/csv.js";
import {
  MAX_GRID_COLS, MAX_GRID_LAST_COL, MAX_GRID_ROWS, SourceError, noteGridLimits, serialize,
  type CatalogSource, type LoadOpts, type LoadResult, type MirrorStockDelta, type SourceWriteInfo,
} from "./types.js";

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPES = "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.metadata.readonly";

/** Tabs the platform owns inside the owner's spreadsheet. The product tab is NEVER written. */
export const ORDER_TABS = {
  looq_orders: ["order_id", "number", "status", "payment_method", "payment_status", "subtotal", "shipping", "total", "currency", "customer_name", "phone", "email", "address", "city", "state", "pincode", "country", "delivery", "created_at", "updated_at"],
  looq_order_items: ["order_id", "number", "product_id", "variant_id", "sku", "title", "variant", "qty", "unit_price", "line_total"],
  looq_stock_log: ["at", "product_handle", "variant_id", "sku", "delta", "reason", "order_id", "actor"],
  looq_order_events: ["at", "order_id", "number", "event", "detail"],
} as const;
export type OrderTab = keyof typeof ORDER_TABS;
/** column index (0-based) of status / updated_at in looq_orders */
const STATUS_COL = ORDER_TABS.looq_orders.indexOf("status");
const UPDATED_COL = ORDER_TABS.looq_orders.indexOf("updated_at");

/* ---------------- credentials ---------------- */
export interface SaCreds { email: string; privateKey: string }

export async function getCreds(svc: Services, tenant: Tenant): Promise<SaCreds | null> {
  const enc = tenant.config.googleSaEncrypted;
  if (enc && svc.env.SESSION_SECRET) {
    try {
      const j = JSON.parse(await decryptString(svc.env.SESSION_SECRET, enc));
      if (j.client_email && j.private_key) return { email: String(j.client_email), privateKey: String(j.private_key) };
    } catch { /* fall through to the platform account */ }
  }
  if (svc.env.GOOGLE_SA_EMAIL && svc.env.GOOGLE_SA_PRIVATE_KEY) return { email: svc.env.GOOGLE_SA_EMAIL, privateKey: svc.env.GOOGLE_SA_PRIVATE_KEY };
  return null;
}
export async function serviceAccountEmail(svc: Services, tenant: Tenant): Promise<string | null> {
  return (await getCreds(svc, tenant))?.email ?? null;
}

/** True when this store's sheet is read with the owner's own Google account (Connect Google Sheet) instead of the shared robot. */
export const usesOauth = (tenant: Tenant): boolean => tenant.config.source.auth === "oauth";

const tokenMem = new Map<string, { token: string; exp: number }>();
async function accessToken(svc: Services, creds: SaCreds): Promise<string> {
  const now = Date.now();
  const mem = tokenMem.get(creds.email);
  if (mem && mem.exp - 5 * 60_000 > now) return mem.token;
  const kvKey = `gsa:token:${creds.email}`;
  try {
    const raw = await svc.kv.get(kvKey);
    if (raw) {
      const p = JSON.parse(raw) as { token: string; exp: number };
      if (p.exp - 5 * 60_000 > now) { tokenMem.set(creds.email, p); return p.token; }
    }
  } catch { /* kv is best effort */ }
  const iat = Math.floor(now / 1000);
  const assertion = await signJwtRS256(creds.privateKey, {}, { iss: creds.email, scope: SCOPES, aud: TOKEN_URL, iat, exp: iat + 3600 });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new SourceError("google_auth_failed", "Google rejected the service account credentials. Check GOOGLE_SA_EMAIL / GOOGLE_SA_PRIVATE_KEY.", 502);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  const entry = { token: j.access_token, exp: now + (j.expires_in ?? 3600) * 1000 };
  tokenMem.set(creds.email, entry);
  try { await svc.kv.put(kvKey, JSON.stringify(entry), Math.max(60, Math.floor((entry.exp - 5 * 60_000 - now) / 1000))); } catch { /* ignore */ }
  return entry.token;
}

/* ---------------- sheet URL ---------------- */
export function parseSheetUrl(input: string): { spreadsheetId: string; gid?: number } | null {
  const s = (input ?? "").trim();
  const m = /spreadsheets\/d\/([A-Za-z0-9_-]{20,})/.exec(s);
  const id = m?.[1] ?? (/^[A-Za-z0-9_-]{30,}$/.test(s) ? s : undefined);
  if (!id) return null;
  const g = /[#&?]gid=(\d+)/.exec(s);
  return { spreadsheetId: id, gid: g ? Number(g[1]) : undefined };
}
function sheetRef(tenant: Tenant): { spreadsheetId: string; gid?: number } {
  const src = tenant.config.source;
  const p = src.sheetUrl ? parseSheetUrl(src.sheetUrl) : null;
  const id = src.spreadsheetId ?? p?.spreadsheetId;
  if (!id) throw new SourceError("sheet_not_configured", "No Google Sheet is connected yet. Paste the sheet link in Settings → Source.", 409);
  return { spreadsheetId: id, gid: p?.gid };
}
const q = (tab: string) => `'${tab.replace(/'/g, "''")}'`;

/* ---------------- HTTP ---------------- */
async function gfetch(svc: Services, tenant: Tenant, url: string, init: RequestInit = {}, retry = true): Promise<any> {
  const oauth = usesOauth(tenant);
  let creds: SaCreds | null = null;
  let token: string;
  if (oauth) token = await oauthAccessToken(svc, tenant.id);
  else {
    creds = await getCreds(svc, tenant);
    if (!creds) throw new SourceError("google_not_configured", "Google Sheets access is not configured on this server (missing service account).", 503);
    token = await accessToken(svc, creds);
  }
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}`, ...(init.body ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new SourceError("google_unreachable", `Could not reach Google Sheets: ${e instanceof Error ? e.message : "network error"}`, 502);
  }
  if (res.ok) return res.status === 204 ? {} : res.json();
  if (retry && (res.status === 429 || res.status === 503)) {
    await new Promise((r) => setTimeout(r, 800));
    return gfetch(svc, tenant, url, init, false);
  }
  if (res.status === 401) {
    if (creds) tokenMem.delete(creds.email);
    else { dropCachedToken(tenant.id); if (retry) return gfetch(svc, tenant, url, init, false); }
  }
  if (res.status === 403 || res.status === 404) {
    throw new SourceError("sheet_no_access", creds
      ? `Google says the sheet is not accessible. Share the sheet with ${creds.email} as Editor, then press "Check sheet".`
      : "Google says the sheet is not accessible with the connected Google account. Press \"Change sheet\" in Settings → Source and pick it again.", res.status === 404 ? 404 : 403);
  }
  let detail = "";
  try { detail = ((await res.json()) as any)?.error?.message ?? ""; } catch { /* ignore */ }
  throw new SourceError("google_error", `Google Sheets error ${res.status}${detail ? `: ${detail.slice(0, 160)}` : ""}`, 502);
}

interface SheetMeta { sheetId: number; title: string; rows: number; cols: number }
async function listTabs(svc: Services, tenant: Tenant, spreadsheetId: string): Promise<SheetMeta[]> {
  const j = await gfetch(svc, tenant, `${SHEETS}/${spreadsheetId}?fields=sheets.properties(sheetId,title,gridProperties(rowCount,columnCount))`);
  return ((j.sheets ?? []) as any[]).map((s) => ({ sheetId: s.properties.sheetId, title: s.properties.title, rows: s.properties.gridProperties?.rowCount ?? 0, cols: s.properties.gridProperties?.columnCount ?? 0 }));
}
async function driveRevision(svc: Services, tenant: Tenant, spreadsheetId: string): Promise<string | undefined> {
  try {
    const j = await gfetch(svc, tenant, `${DRIVE}/${spreadsheetId}?fields=modifiedTime,version&supportsAllDrives=true`, {}, false);
    return j.modifiedTime ? `${j.modifiedTime}#${j.version ?? ""}` : undefined;
  } catch (e) {
    if (e instanceof SourceError && e.code === "sheet_no_access") throw e;
    return undefined; // Drive API not enabled: fall back to always re-reading
  }
}

/* ---------------- circuit breaker (per tenant, in isolate memory) ---------------- */
const breaker = new Map<string, { fails: number; openUntil: number }>();
const BREAKER_FAILS = 3;
const BREAKER_MS = 60_000;
function breakerCheck(tenantId: string) {
  const b = breaker.get(tenantId);
  if (b && b.openUntil > Date.now()) throw new SourceError("circuit_open", "Google Sheets is temporarily unreachable; showing the last known catalogue.", 503);
}
function breakerOk(tenantId: string) { breaker.delete(tenantId); }
function breakerFail(tenantId: string) {
  const b = breaker.get(tenantId) ?? { fails: 0, openUntil: 0 };
  b.fails++;
  if (b.fails >= BREAKER_FAILS) { b.openUntil = Date.now() + BREAKER_MS; b.fails = 0; }
  breaker.set(tenantId, b);
}
/** One cell, read with the platform robot (used to prove a pasted sheet belongs to the store claiming it). */
export async function readSheetCellAsRobot(svc: Services, tenant: Tenant, spreadsheetId: string, range: string): Promise<string> {
  const robot: Tenant = { ...tenant, config: { ...tenant.config, source: { kind: "gsheet", spreadsheetId } } };
  const j = await gfetch(svc, robot, `${SHEETS}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`);
  return String(j?.values?.[0]?.[0] ?? "").trim();
}

export const _resetGsheetState = () => { breaker.clear(); tokenMem.clear(); ensured.clear(); _resetOauthState(); };

/* ---------------- read ---------------- */
async function loadSheet(svc: Services, tenant: Tenant, opts: LoadOpts): Promise<LoadResult> {
  const ref = sheetRef(tenant);
  const revision = await driveRevision(svc, tenant, ref.spreadsheetId);
  if (!opts.force && revision && opts.revision === revision) return { kind: "tabular", grid: [], sheet: tenant.config.source.productsTab ?? "", revision, unchanged: true };
  const tabs = await listTabs(svc, tenant, ref.spreadsheetId);
  let tab: SheetMeta | undefined;
  const wanted = tenant.config.source.productsTab;
  if (wanted) tab = tabs.find((t) => t.title === wanted) ?? tabs.find((t) => t.title.toLowerCase() === wanted.toLowerCase());
  else if (ref.gid != null) tab = tabs.find((t) => t.sheetId === ref.gid);
  tab ??= wanted ? undefined : tabs.find((t) => !t.title.toLowerCase().startsWith("looq_"));
  if (!tab) throw new SourceError("tab_not_found", wanted ? `The tab "${wanted}" was not found in the sheet.` : "The sheet has no product tab.", 422);
  const range = `${q(tab.title)}!A1:${MAX_GRID_LAST_COL}${MAX_GRID_ROWS + 1}`; // 78 columns: a sheet of millions of cells must not blow the memory
  const j = await gfetch(svc, tenant, `${SHEETS}/${ref.spreadsheetId}/values/${encodeURIComponent(range)}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`);
  const grid = ((j.values ?? []) as unknown[][]).map((r) => r.map((c) => (c == null ? "" : String(c))));
  noteGridLimits(grid, {
    rows: await rowsBeyondCap(svc, tenant, ref.spreadsheetId, tab, grid.length),
    cols: await columnsBeyondCap(svc, tenant, ref.spreadsheetId, tab),
  });
  return { kind: "tabular", grid, sheet: tab.title, revision };
}

/** 1 -> A, 26 -> Z, 27 -> AA */
function colLetters(n: number): string {
  let s = "";
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
const EXTRA_COUNT_ROWS = 500_000;

/**
 * Did the sheet have data below the last row we read? The tab's rowCount includes blank rows (often thousands), so it is
 * only a hint: a second, one-column read counts the rows that really hold something. Never fails the load.
 */
async function rowsBeyondCap(svc: Services, tenant: Tenant, spreadsheetId: string, tab: SheetMeta, gridRows: number): Promise<{ total: number; atLeast?: boolean } | undefined> {
  if (gridRows < MAX_GRID_ROWS + 1 || tab.rows <= MAX_GRID_ROWS + 1) return undefined;
  const last = Math.min(tab.rows, MAX_GRID_ROWS + 1 + EXTRA_COUNT_ROWS);
  try {
    const j = await gfetch(svc, tenant, `${SHEETS}/${spreadsheetId}/values/${encodeURIComponent(`${q(tab.title)}!A${MAX_GRID_ROWS + 2}:A${last}`)}?majorDimension=COLUMNS`, {}, false);
    const extra = ((j.values?.[0] ?? []) as unknown[]).length; // the API drops trailing blank rows
    if (!extra) return undefined;
    return { total: MAX_GRID_ROWS + extra, atLeast: extra >= last - (MAX_GRID_ROWS + 1) && tab.rows > last ? true : undefined }; // window full and the tab goes on: we stopped counting
  } catch {
    return { total: tab.rows - 1, atLeast: true }; // could not count: Google says the tab is taller than we read
  }
}

/** Is there anything in the header row to the right of column BZ? (Only then do we know columns were lost.) */
async function columnsBeyondCap(svc: Services, tenant: Tenant, spreadsheetId: string, tab: SheetMeta): Promise<{ total: number } | undefined> {
  if (tab.cols <= MAX_GRID_COLS) return undefined;
  try {
    const j = await gfetch(svc, tenant, `${SHEETS}/${spreadsheetId}/values/${encodeURIComponent(`${q(tab.title)}!${colLetters(MAX_GRID_COLS + 1)}1:${colLetters(tab.cols)}1`)}?majorDimension=ROWS`, {}, false);
    const header = ((j.values?.[0] ?? []) as unknown[]).map((x) => String(x ?? "").trim());
    let last = header.length;
    while (last > 0 && !header[last - 1]) last--;
    return last ? { total: MAX_GRID_COLS + last } : undefined;
  } catch {
    return undefined; // not knowing is not a reason to warn
  }
}

/* ---------------- write: order tabs ---------------- */
const ensured = new Map<string, number>();
export async function ensureOrderTabs(svc: Services, tenant: Tenant): Promise<void> {
  const ref = sheetRef(tenant);
  const k = `${tenant.id}:${ref.spreadsheetId}`;
  if ((ensured.get(k) ?? 0) > Date.now()) return;
  const tabs = await listTabs(svc, tenant, ref.spreadsheetId);
  const have = new Set(tabs.map((t) => t.title));
  const missing = (Object.keys(ORDER_TABS) as OrderTab[]).filter((t) => !have.has(t));
  if (missing.length) {
    await gfetch(svc, tenant, `${SHEETS}/${ref.spreadsheetId}:batchUpdate`, {
      method: "POST",
      body: JSON.stringify({ requests: missing.map((title) => ({ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1, columnCount: Math.max(10, ORDER_TABS[title].length) } } } })) }),
    });
    await gfetch(svc, tenant, `${SHEETS}/${ref.spreadsheetId}/values:batchUpdate`, {
      method: "POST",
      body: JSON.stringify({ valueInputOption: "RAW", data: missing.map((title) => ({ range: `${q(title)}!A1`, majorDimension: "ROWS", values: [[...ORDER_TABS[title]]] })) }),
    });
  }
  ensured.set(k, Date.now() + 10 * 60_000);
}

async function append(svc: Services, tenant: Tenant, tab: OrderTab, rows: (string | number)[][]) {
  if (!rows.length) return;
  const ref = sheetRef(tenant);
  await gfetch(svc, tenant, `${SHEETS}/${ref.spreadsheetId}/values/${encodeURIComponent(`${q(tab)}!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: "POST",
    body: JSON.stringify({ majorDimension: "ROWS", values: rows }),
  });
}
async function columnA(svc: Services, tenant: Tenant, tab: OrderTab): Promise<string[]> {
  const ref = sheetRef(tenant);
  const j = await gfetch(svc, tenant, `${SHEETS}/${ref.spreadsheetId}/values/${encodeURIComponent(`${q(tab)}!A:A`)}?majorDimension=COLUMNS`);
  return ((j.values?.[0] ?? []) as unknown[]).map((x) => String(x ?? ""));
}

const addr = (o: Order) => [o.address.line1, o.address.line2].filter(Boolean).join(", ");
/** Every row written into the owner's sheet / workbook goes through safeRow: customer text must never become a formula. */
export const orderRow = (o: Order): (string | number)[] => safeRow([
  o.id, o.number, o.status, o.paymentMethod, o.paymentStatus, o.subtotal, o.shipping, o.total, o.currency,
  o.address.fullName, o.address.phone, o.address.email ?? "", addr(o), o.address.city, o.address.state, o.address.pincode, o.address.country,
  o.delivery, o.createdAt, o.updatedAt,
]);
export const itemRows = (o: Order): (string | number)[][] =>
  o.lines.map((l) => safeRow([o.id, o.number, l.productId, l.variantId, l.sku ?? "", l.title, l.variantLabel ?? "", l.qty, l.unitPrice, l.lineTotal]));

async function mirrorOrder(svc: Services, tenant: Tenant, order: Order): Promise<void> {
  await serialize(`gsheet:${tenant.id}`, async () => {
    await ensureOrderTabs(svc, tenant);
    const ids = await columnA(svc, tenant, "looq_orders");
    if (ids.includes(order.id)) return; // idempotent
    await append(svc, tenant, "looq_orders", [orderRow(order)]);
    await append(svc, tenant, "looq_order_items", itemRows(order));
    await append(svc, tenant, "looq_order_events", [safeRow([new Date().toISOString(), order.id, order.number, "created", order.status])]);
  });
}
async function mirrorStatus(svc: Services, tenant: Tenant, orderId: string, status: OrderStatus): Promise<void> {
  await serialize(`gsheet:${tenant.id}`, async () => {
    await ensureOrderTabs(svc, tenant);
    const ref = sheetRef(tenant);
    const ids = await columnA(svc, tenant, "looq_orders");
    const idx = ids.indexOf(orderId);
    const now = new Date().toISOString();
    if (idx >= 1) {
      const col = (i: number) => String.fromCharCode(65 + i);
      await gfetch(svc, tenant, `${SHEETS}/${ref.spreadsheetId}/values:batchUpdate`, {
        method: "POST",
        body: JSON.stringify({
          valueInputOption: "RAW",
          data: [
            { range: `${q("looq_orders")}!${col(STATUS_COL)}${idx + 1}`, values: [[status]] },
            { range: `${q("looq_orders")}!${col(UPDATED_COL)}${idx + 1}`, values: [[now]] },
          ],
        }),
      });
    }
    await append(svc, tenant, "looq_order_events", [safeRow([now, orderId, "", "status", status])]);
  });
}
async function mirrorStockDelta(svc: Services, tenant: Tenant, d: MirrorStockDelta): Promise<void> {
  await serialize(`gsheet:${tenant.id}`, async () => {
    await ensureOrderTabs(svc, tenant);
    await append(svc, tenant, "looq_stock_log", [safeRow([d.at ?? new Date().toISOString(), d.productHandle, d.variantId, d.sku ?? "", d.delta, d.reason, d.orderId ?? "", d.actor ?? ""])]);
  });
}

/* ---------------- source ---------------- */
export const gsheetSource: CatalogSource = {
  kind: "gsheet",
  label: "Google Sheet",
  async capabilities(svc, tenant): Promise<SourceWriteInfo> {
    if (usesOauth(tenant)) {
      const configured = !!(tenant.config.source.sheetUrl || tenant.config.source.spreadsheetId);
      if (!googleSheetsCreds(svc) || !(await getConnection(svc, tenant.id))) {
        return { capabilities: { read: false, write: false, realtime: false, catalogEdit: false }, canWriteOrders: false, reason: "The Google account for this sheet is disconnected. Reconnect it in Settings → Source." };
      }
      return {
        capabilities: { read: configured, write: configured, realtime: configured, catalogEdit: false },
        canWriteOrders: configured,
        reason: configured ? undefined : "Connect a Google Sheet to enable checkout.",
      };
    }
    const creds = await getCreds(svc, tenant);
    if (!creds) {
      return { capabilities: { read: false, write: false, realtime: false, catalogEdit: false }, canWriteOrders: false, reason: "Google Sheets access is not configured on this server." };
    }
    const configured = !!(tenant.config.source.sheetUrl || tenant.config.source.spreadsheetId);
    return {
      capabilities: { read: configured, write: configured, realtime: configured, catalogEdit: false },
      canWriteOrders: configured,
      reason: configured ? undefined : "Connect a Google Sheet to enable checkout.",
    };
  },
  async load(svc, tenant, opts) {
    breakerCheck(tenant.id);
    try {
      const r = await loadSheet(svc, tenant, opts);
      breakerOk(tenant.id);
      return r;
    } catch (e) {
      // access/config errors are the owner's to fix, they do not count as outages
      if (!(e instanceof SourceError) || !["sheet_no_access", "sheet_not_configured", "tab_not_found", "google_not_configured", "google_reconnect_required"].includes(e.code)) breakerFail(tenant.id);
      throw e;
    }
  },
  mirrorOrder,
  mirrorStatus,
  mirrorStockDelta,
};
