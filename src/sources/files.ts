/** CSV / Excel connector: file URL (any runtime) or local path (Node only, via localfile.ts). */
import type { Order, OrderStatus } from "../contract/index.js";
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { parseCsv, safeRow } from "../catalog/csv.js";
import { patchXlsx, readXlsxSheets, type WriteSheet } from "../catalog/xlsx.js";
import { orderRow, itemRows, ORDER_TABS } from "./gsheet.js";
import { localFilesAvailable, localRevision, readLocalFile, writeLocalFileAtomic } from "./localfile.js";
import {
  MAX_GRID_ROWS, SourceError, assertPublicHttpsUrl, isPrivateHost, noteGridLimits, serialize,
  type CatalogSource, type LoadOpts, type LoadResult, type MirrorStockDelta, type SourceWriteInfo,
} from "./types.js";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const DB_ONLY_REASON = "Orders are kept in the platform database and can be downloaded from admin.";

const isXlsxName = (s: string) => /\.xlsx(\?|#|$)/i.test(s);

function fileName(tenant: Tenant): string {
  const s = tenant.config.source;
  const raw = s.filePath ?? s.fileUrl ?? "products";
  try { return decodeURIComponent(new URL(raw).pathname.split("/").pop() || "products"); } catch { return raw.split(/[\\/]/).pop() || "products"; }
}
function isExcel(tenant: Tenant): boolean {
  const s = tenant.config.source;
  return s.kind === "excel" || isXlsxName(s.filePath ?? "") || (s.kind !== "csv" && isXlsxName(s.fileUrl ?? ""));
}

/** Allowed in prod: https + public host. Dev (NODE_ENV=development): http and private hosts too. */
function checkFileUrl(svc: Services, raw: string): URL {
  if (svc.env.NODE_ENV === "development") {
    let u: URL;
    try { u = new URL(raw); } catch { throw new SourceError("bad_url", "File URL is not valid", 422); }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new SourceError("bad_url", "File URL must be http(s)", 422);
    return u;
  }
  const u = assertPublicHttpsUrl(raw, "File URL");
  if (isPrivateHost(u.hostname)) throw new SourceError("bad_url", "File URL must point to a public host", 422);
  return u;
}

async function readCapped(res: Response): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_FILE_BYTES) throw new SourceError("file_too_large", "The file is larger than 10 MB.", 413);
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_FILE_BYTES) { await reader.cancel(); throw new SourceError("file_too_large", "The file is larger than 10 MB.", 413); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/** Bytes from the URL (ETag/Last-Modified conditional) or null when unchanged. Revision = "etag|last-modified". */
async function fetchFile(svc: Services, url: string, prevRevision?: string, force?: boolean): Promise<{ bytes: Uint8Array | null; revision: string }> {
  const u = checkFileUrl(svc, url);
  const headers: Record<string, string> = { accept: "text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,*/*" };
  if (!force && prevRevision) {
    const [etag, lm] = prevRevision.split("|");
    if (etag) headers["if-none-match"] = etag;
    if (lm) headers["if-modified-since"] = lm;
  }
  // redirects are followed by hand (max 4), re-checking every hop: a public URL must not be able to bounce us to an internal address
  let res: Response | undefined;
  let target = u;
  for (let hop = 0; hop < 5; hop++) {
    try {
      res = await fetch(target, { headers, redirect: "manual", signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      throw new SourceError("file_unreachable", `Could not download the file: ${e instanceof Error ? e.message : "network error"}`, 502);
    }
    const loc = res.status >= 300 && res.status < 400 && res.status !== 304 ? res.headers.get("location") : null;
    if (!loc) break;
    void res.body?.cancel().catch(() => {});
    let next: string;
    try { next = new URL(loc, target).toString(); } catch { throw new SourceError("file_unreachable", "The file URL redirects to an invalid address.", 502); }
    target = checkFileUrl(svc, next);
    if (hop === 4) throw new SourceError("file_unreachable", "The file URL redirects too many times.", 502);
  }
  if (!res) throw new SourceError("file_unreachable", "Could not download the file.", 502);
  if (res.status === 304) return { bytes: null, revision: prevRevision ?? "" };
  if (!res.ok) throw new SourceError("file_unreachable", `The file URL answered ${res.status}. Check the link and that it is public.`, res.status === 404 ? 404 : 502);
  const bytes = await readCapped(res);
  const revision = `${res.headers.get("etag") ?? ""}|${res.headers.get("last-modified") ?? ""}`;
  return { bytes, revision: revision === "|" ? "" : revision };
}

/** Cut a parsed grid at the row cap. When rows are dropped the grid remembers how many there really were (see gridLimitIssues). */
function capRows(rows: string[][]): string[][] {
  if (rows.length <= MAX_GRID_ROWS + 1) return rows;
  return noteGridLimits(rows.slice(0, MAX_GRID_ROWS + 1), { rows: { total: rows.length - 1 } });
}

export async function gridFromBytes(bytes: Uint8Array, excel: boolean, productsTab: string | undefined, name: string): Promise<{ grid: string[][]; sheet: string }> {
  if (excel) {
    let sheets;
    try { sheets = await readXlsxSheets(bytes); } catch (e) { throw new SourceError("bad_xlsx", `Could not read the Excel file: ${e instanceof Error ? e.message : "invalid file"}`, 422); }
    const hit = productsTab
      ? sheets.find((s) => s.name === productsTab) ?? sheets.find((s) => s.name.toLowerCase() === productsTab.toLowerCase())
      : sheets.find((s) => !s.name.toLowerCase().startsWith("looq_"));
    if (!hit) throw new SourceError("tab_not_found", productsTab ? `The tab "${productsTab}" was not found in the workbook.` : "The workbook has no product sheet.", 422);
    return { grid: capRows(hit.rows), sheet: hit.name };
  }
  let text = new TextDecoder("utf-8").decode(bytes);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { grid: capRows(parseCsv(text)), sheet: name };
}

async function load(svc: Services, tenant: Tenant, opts: LoadOpts): Promise<LoadResult> {
  const s = tenant.config.source;
  const excel = isExcel(tenant);
  const name = fileName(tenant);
  if (s.filePath) {
    const rev = await localRevision(s.filePath);
    if (!opts.force && opts.revision === rev) return { kind: "tabular", grid: [], sheet: name, revision: rev, unchanged: true };
    const f = await readLocalFile(s.filePath);
    return { kind: "tabular", ...(await gridFromBytes(f.bytes, excel, s.productsTab, name)), revision: f.revision };
  }
  if (!s.fileUrl) throw new SourceError("file_not_configured", "No file is connected yet. Add a CSV/Excel file URL in Settings → Source.", 409);
  const r = await fetchFile(svc, s.fileUrl, opts.revision, opts.force);
  if (!r.bytes) return { kind: "tabular", grid: [], sheet: name, revision: r.revision, unchanged: true };
  return { kind: "tabular", ...(await gridFromBytes(r.bytes, excel, s.productsTab, name)), revision: r.revision };
}

/* ---------------- order mirroring into a LOCAL .xlsx (Node) ---------------- */
async function canMirrorLocal(tenant: Tenant): Promise<boolean> {
  const s = tenant.config.source;
  return !!s.filePath && isXlsxName(s.filePath) && (await localFilesAvailable());
}

async function syncLocalXlsx(svc: Services, tenant: Tenant, overrides: { order?: Order; status?: { id: string; status: OrderStatus } } = {}): Promise<void> {
  const path = tenant.config.source.filePath;
  if (!path || !(await canMirrorLocal(tenant))) return;
  await serialize(`file:${tenant.id}`, async () => {
    const rows = await svc.db.all<{ data_json: string }>("SELECT data_json FROM orders WHERE tenant_id = ? ORDER BY created_at, id", tenant.id);
    const orders: Order[] = [];
    for (const r of rows) { try { orders.push(JSON.parse(r.data_json) as Order); } catch { /* skip corrupt */ } }
    if (overrides.order && !orders.some((o) => o.id === overrides.order!.id)) orders.push(overrides.order);
    if (overrides.status) { const o = orders.find((x) => x.id === overrides.status!.id); if (o) o.status = overrides.status.status; }
    const stock = await svc.db.all<{ created_at: string; variant_key: string; delta: number; reason: string; order_id: string | null }>(
      "SELECT created_at, variant_key, delta, reason, order_id FROM stock_adjustments WHERE tenant_id = ? ORDER BY id", tenant.id);
    const sheets: WriteSheet[] = [
      { name: "looq_orders", rows: [[...ORDER_TABS.looq_orders], ...orders.map(orderRow)] },
      { name: "looq_order_items", rows: [[...ORDER_TABS.looq_order_items], ...orders.flatMap(itemRows)] },
      { name: "looq_stock_log", rows: [[...ORDER_TABS.looq_stock_log], ...stock.map((r) => {
        const i = r.variant_key.indexOf(":");
        return safeRow([r.created_at, i < 0 ? r.variant_key : r.variant_key.slice(0, i), i < 0 ? "" : r.variant_key.slice(i + 1), "", r.delta, r.reason, r.order_id ?? "", ""]);
      })] },
    ];
    const original = (await readLocalFile(path)).bytes;
    await writeLocalFileAtomic(path, await patchXlsx(original, sheets));
  });
}

export const filesSource = (kind: "csv" | "excel"): CatalogSource => ({
  kind,
  label: kind === "csv" ? "CSV (read-only)" : "Excel",
  async capabilities(_svc, tenant): Promise<SourceWriteInfo> {
    const s = tenant.config.source;
    const configured = !!(s.fileUrl || s.filePath);
    const mirror = await canMirrorLocal(tenant);
    return {
      capabilities: { read: configured, write: mirror, realtime: !!s.filePath, catalogEdit: false },
      canWriteOrders: mirror,
      reason: mirror ? undefined : DB_ONLY_REASON,
    };
  },
  load,
  async mirrorOrder(svc, tenant, order) { await syncLocalXlsx(svc, tenant, { order }); },
  async mirrorStatus(svc, tenant, orderId, status) { await syncLocalXlsx(svc, tenant, { status: { id: orderId, status } }); },
  async mirrorStockDelta(svc, tenant, _d: MirrorStockDelta) { await syncLocalXlsx(svc, tenant); },
});
