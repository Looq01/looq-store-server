/** Source connector contract. Web-standard APIs only (the single node:* escape hatch lives in localfile.ts). */
import type { Order, OrderStatus, Product, SourceCapabilities, ValidationReport } from "../contract/index.js";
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

/** Block loopback/private/link-local hosts (SSRF guard for user-supplied URLs). */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan") || h.endsWith(".home.arpa")) return true;
  if (h.includes(":")) { // IPv6
    if (h === "::1" || h === "::" || h.startsWith("fe80") || h.startsWith("fc") || h.startsWith("fd")) return true;
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    return m ? isPrivateHost(m[1]) : false;
  }
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true; // decimal/hex IP tricks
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
