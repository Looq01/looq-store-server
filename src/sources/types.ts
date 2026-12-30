/** Source connector contract. Web-standard APIs only (the single node:* escape hatch lives in localfile.ts). */
import type { Order, OrderStatus, Product, SourceCapabilities, ValidationIssue, ValidationReport } from "../contract/index.js";
import type { Services } from "../services.js";
import type { Tenant, SourceKind } from "../tenancy/tenants.js";
import { HttpError } from "../http/errors.js";

export type { SourceKind };

/** A tabular source returns a raw grid (row 0 = headers) that goes through the mapping pipeline. */
export interface TabularLoad {
  kind: "tabular";
  grid: string[][];
  /** Tab / sheet / file name shown to the owner. */
  sheet: string;
  /** Cheap change marker (Drive modifiedTime, ETag, mtime…). */
  revision?: string;
  /** Source confirmed nothing changed since `opts.revision`: the caller keeps its cached grid. */
  unchanged?: boolean;
}
/** Medusa / demo return finished products. */
export interface ProductsLoad {
  kind: "products";
  products: Product[];
  report?: ValidationReport | null;
}
export type LoadResult = TabularLoad | ProductsLoad;

export interface LoadOpts {
  /** Skip every cheap "unchanged" shortcut. */
  force?: boolean;
  /** Revision of the grid the caller already holds. */
  revision?: string;
}

export interface SourceWriteInfo {
  capabilities: SourceCapabilities;
  /** Orders can be mirrored into the owner's sheet/file (or stored in the platform DB for demo). */
  canWriteOrders: boolean;
  /** Why checkout is disabled / orders are DB-only. */
  reason?: string;
}

export interface MirrorStockDelta {
  productHandle: string;
  variantId: string;
  sku?: string;
  delta: number;
  reason: string;
  orderId?: string;
  actor?: string;
  at?: string;
}

export interface CatalogSource {
  kind: SourceKind;
  label: string;
  capabilities(svc: Services, tenant: Tenant): Promise<SourceWriteInfo>;
  load(svc: Services, tenant: Tenant, opts: LoadOpts): Promise<LoadResult>;
  /** Optional write-backs (never touch the owner's product tab). */
  mirrorOrder?(svc: Services, tenant: Tenant, order: Order): Promise<void>;
  mirrorStatus?(svc: Services, tenant: Tenant, orderId: string, status: OrderStatus): Promise<void>;
  mirrorStockDelta?(svc: Services, tenant: Tenant, d: MirrorStockDelta): Promise<void>;
}

/** Connector problem with a message that is safe to show to the owner. */
export class SourceError extends HttpError {
  constructor(code: string, message: string, status = 502) {
    super(status, code, message);
  }
}

/** Per-tenant in-isolate promise chain: serialises sheet/file writes. */
const chains = new Map<string, Promise<unknown>>();
export function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  chains.set(key, next);
  next.finally(() => { if (chains.get(key) === next) chains.delete(key); }).catch(() => undefined);
  return next;
}

const PRIVATE_NAME_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".home.arpa", ".corp", ".intranet", ".private", ".arpa"];
const REBINDING_DNS = /(^|\.)(nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|traefik\.me)$/;

function privateV4(a: number, b: number, c: number): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 168) || (a === 192 && b === 88 && c === 99)
    || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}
/** "a:b::c:1.2.3.4" -> 8 groups, or null when it isn't a valid IPv6 literal. */
function parseV6(h: string): number[] | null {
  let s = h.split("%")[0];
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) {
    const o = v4.slice(1, 5).map(Number);
    if (o.some((n) => n > 255)) return null;
    s = s.slice(0, v4.index) + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const grp = (x: string) => (x === "" ? [] : x.split(":"));
  const head = grp(halves[0]), tail = halves.length === 2 ? grp(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8) || (halves.length === 2 && fill < 1)) return null;
  const all = [...head, ...Array(fill).fill("0"), ...tail];
  if (all.length !== 8 || all.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return all.map((g) => parseInt(g, 16));
}
function privateV6(h: string): boolean {
  const g = parseV6(h);
  if (!g) return true; // unparseable: refuse
  const v4 = (hi: number, lo: number) => privateV4(hi >> 8, hi & 255, lo >> 8);
  if (g.every((x) => x === 0) || (g.slice(0, 7).every((x) => x === 0) && g[7] === 1)) return true; // :: and ::1
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xff00) === 0xff00) return true; // link-local, unique-local, multicast
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return v4(g[6], g[7]) || g[5] === 0; // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible)
  if (g[0] === 0x64 && g[1] === 0xff9b) return true; // NAT64: can reach private v4 through a gateway
  if (g[0] === 0x2002) return v4(g[1], g[2]); // 6to4 embeds a v4 address
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return true; // Teredo, documentation
  return false;
}

/** Block loopback/private/link-local/reserved hosts (SSRF guard for user-supplied URLs). Takes a URL hostname or a bare IP. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h || h === "localhost" || h === "metadata" || PRIVATE_NAME_SUFFIXES.some((x) => h.endsWith(x)) || REBINDING_DNS.test(h)) return true;
  if (h.includes(":")) return privateV6(h); // IPv6 (URL() writes IPv4-mapped addresses in hex: ::ffff:7f00:1)
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (m) return m.slice(1, 5).some((n) => Number(n) > 255) || privateV4(Number(m[1]), Number(m[2]), Number(m[3]));
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h) || /^[0-9.]+$/.test(h)) return true; // decimal/hex/short IPv4 tricks
  return !h.includes("."); // bare hostnames
}

/** https-only, public host. Returns the parsed URL or throws. */
export function assertPublicHttpsUrl(raw: string, what = "URL"): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new SourceError("bad_url", `${what} is not a valid URL`, 422); }
  if (u.protocol !== "https:") throw new SourceError("bad_url", `${what} must use https`, 422);
  if (u.username || u.password) throw new SourceError("bad_url", `${what} must not contain credentials`, 422);
  if (isPrivateHost(u.hostname)) throw new SourceError("bad_url", `${what} must point to a public host`, 422);
  return u;
}

export const MAX_GRID_ROWS = 50_000;
/** Google Sheets are read as A:BZ = 78 columns. */
export const MAX_GRID_COLS = 78;
export const MAX_GRID_LAST_COL = "BZ";

/* ---- "the source had more than we read": remembered per grid, reported as warnings on the validation report ---- */
export interface GridLimits {
  /** Data rows (header excluded) the source really has. `atLeast` = we stopped counting. */
  rows?: { total: number; atLeast?: boolean };
  /** Columns the sheet really has (only known for Google Sheets). */
  cols?: { total: number };
}
/** Keyed by the grid array itself: the grid is cached and handed around as-is, and the entry dies with it. */
const gridLimits = new WeakMap<string[][], GridLimits>();
export function noteGridLimits(grid: string[][], l: GridLimits): string[][] {
  if (l.rows || l.cols) gridLimits.set(grid, l);
  return grid;
}
const fmtN = (n: number) => n.toLocaleString("en-IN");
/** Plain-language warnings for a grid that was cut short. `noun` is what the owner calls it ("sheet" | "file"). */
export function gridLimitIssues(grid: string[][], sheet: string, noun: "sheet" | "file" = "sheet"): ValidationIssue[] {
  const l = gridLimits.get(grid);
  if (!l) return [];
  const out: ValidationIssue[] = [];
  if (l.rows) {
    out.push({
      severity: "warning", code: "rows_truncated", sheet,
      message: `Your ${noun} has ${l.rows.atLeast ? "more than " : ""}${fmtN(l.rows.total)} rows. Only the first ${fmtN(MAX_GRID_ROWS)} are used — the rest are not in your shop. Move old or unused products to another ${noun === "sheet" ? "tab" : "file"} to bring it under ${fmtN(MAX_GRID_ROWS)}.`,
    });
  }
  if (l.cols) {
    out.push({
      severity: "warning", code: "columns_truncated", sheet,
      message: `Your sheet has ${fmtN(l.cols.total)} columns. Only the first ${MAX_GRID_COLS} (up to column ${MAX_GRID_LAST_COL}) are used — anything to the right of column ${MAX_GRID_LAST_COL} is not in your shop. Move those columns to the left or delete the ones you do not need.`,
    });
  }
  return out;
}

/* ---- zod helpers that keep input/output types apart (schemas with defaults/transforms) ---- */
import type { z } from "zod";
export function parseZ<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const r = schema.safeParse(raw);
  if (!r.success) throw new HttpError(422, "validation_failed", "Some fields are invalid", r.error.flatten());
  return r.data;
}
export async function bodyZ<S extends z.ZodTypeAny>(c: { text(max?: number): Promise<string> }, schema: S, max?: number): Promise<z.output<S>> {
  const t = await c.text(max);
  let raw: unknown;
  try { raw = t ? JSON.parse(t) : {}; } catch { throw new HttpError(400, "invalid_json", "Request body must be valid JSON"); }
  return parseZ(schema, raw);
}
