/** Stock ledger. `stock_adjustments.delta` is SIGNED (a sale is negative); the catalogue overlay adds it to the source's base stock. */
import type { Product, Variant } from "../contract/index.js";
import type { Services } from "../services.js";
import { background, emit } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { conflict, notFound } from "../http/errors.js";
import { getCatalog, type CatalogSnapshot } from "../catalog/service.js";
import { mirrorStockDelta } from "../sources/index.js";
import { publish } from "./events.js";
import { nowIso } from "./util.js";

export interface StockMove { product: Product; variant: Variant; delta: number; reason: string; orderId?: string; actor: string }

export const variantKey = (p: Product, v: Variant) => `${p.handle}:${v.id}`;
export const lowStockThreshold = (tenant: Tenant): number => {
  const n = Number((tenant.config as unknown as { lowStockThreshold?: number }).lowStockThreshold);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 5;
};

/** Multi-row INSERTs, 10 rows (90 bound params) per statement: Cloudflare D1 allows at most 100 bound parameters per query. */
export async function insertMoves(svc: Services, tenantId: string, moves: StockMove[]): Promise<void> {
  const at = nowIso();
  for (let i = 0; i < moves.length; i += 10) {
    const chunk = moves.slice(i, i + 10);
    const sql = `INSERT INTO stock_adjustments (tenant_id, variant_key, delta, reason, order_id, created_at, product_id, variant_id, actor) VALUES ${chunk.map(() => "(?,?,?,?,?,?,?,?,?)").join(",")}`;
    await svc.db.run(sql, ...chunk.flatMap((m) => [tenantId, variantKey(m.product, m.variant), m.delta, m.reason, m.orderId ?? null, at, m.product.id, m.variant.id, m.actor]));
  }
}

/**
 * Takes stock for every move, or takes none of it.
 *
 * Reading the stock and then writing the sale are two steps, and two shoppers racing for the last item can both pass
 * the read before either writes (they may even be served by different isolates, which share no memory). So the check
 * lives INSIDE the INSERT: SQLite applies one statement at a time, the loser matches no row and inserts nothing, and
 * `changes === 0` is how we learn we lost. `base` is the source (sheet) value the ledger is summed on top of — the
 * database holds only deltas, so the caller must supply it. A line that fails after earlier lines were taken gives
 * those back with reversing rows, because the ledger is append-only and must never be rewritten.
 */
export async function takeStock(
  svc: Services, tenantId: string, moves: StockMove[], base: Map<string, number> | undefined,
): Promise<{ ok: true } | { ok: false; move: StockMove }> {
  const at = nowIso();
  const taken: StockMove[] = [];
  const giveBack = async () => {
    if (taken.length) await insertMoves(svc, tenantId, taken.map((t) => ({ ...t, delta: -t.delta, reason: "oversell_rollback" })));
  };
  for (const m of moves) {
    const key = variantKey(m.product, m.variant);
    const b = base?.get(key);
    // Only a sale needs guarding. A restock (delta >= 0) and a variant whose base we don't know just append.
    if (m.delta >= 0 || b == null) { await insertMoves(svc, tenantId, [m]); taken.push(m); continue; }
    const r = await svc.db.run(
      `INSERT INTO stock_adjustments (tenant_id, variant_key, delta, reason, order_id, created_at, product_id, variant_id, actor)
       SELECT ?,?,?,?,?,?,?,?,?
       WHERE ? + COALESCE((SELECT SUM(delta) FROM stock_adjustments WHERE tenant_id = ? AND variant_key = ?), 0) + ? >= 0`,
      tenantId, key, m.delta, m.reason, m.orderId ?? null, at, m.product.id, m.variant.id, m.actor,
      b, tenantId, key, m.delta);
    if (r.changes === 0) { await giveBack(); return { ok: false, move: m }; }
    taken.push(m);
  }
  return { ok: true };
}

/** Updates the in-memory index, mirrors to the owner's sheet (best effort), emits stock.low when a threshold is crossed. */
export function afterMoves(svc: Services, tenant: Tenant, snap: CatalogSnapshot, moves: StockMove[]): void {
  const threshold = lowStockThreshold(tenant);
  const at = nowIso();
  for (const m of moves) {
    const before = m.variant.stock;
    snap.index.adjustStock(m.product.id, m.variant.id, m.delta);
    const after = snap.index.get(m.product.id)?.variants.find((v) => v.id === m.variant.id)?.stock ?? null;
    background(svc, "mirror-stock", mirrorStockDelta(svc, tenant, { productHandle: m.product.handle, variantId: m.variant.id, sku: m.variant.sku, delta: m.delta, reason: m.reason, orderId: m.orderId, actor: m.actor, at }));
    publish(tenant.id, { type: "stock.changed", productId: m.product.id, variantId: m.variant.id, stock: after, at });
    if (before != null && after != null && before > threshold && after <= threshold) emit(svc, { type: "stock.low", tenantId: tenant.id, productId: m.product.id, title: m.product.title, stock: after });
  }
}

/** Reads the ledger's net movement for one variant. Only ever used to decide *what* to attempt; the write re-checks it. */
async function ledgerSum(svc: Services, tenantId: string, key: string): Promise<number> {
  const r = await svc.db.first<{ s: number | null }>("SELECT COALESCE(SUM(delta), 0) AS s FROM stock_adjustments WHERE tenant_id = ? AND variant_key = ?", tenantId, key);
  return Number(r?.s ?? 0) || 0;
}

const MAX_SET_ATTEMPTS = 6;

/**
 * The owner's manual "adjust by N" / "set to N" (admin screen, AI assistant, Telegram). Same rule as a sale: stock can
 * never be driven below zero, and the check lives in the database, not in a read made a moment earlier. Takes the
 * snapshot as a parameter so the whole decision can be exercised without a live catalogue; `adjustStock` is the entry
 * point everything else calls.
 *
 * `delta` form: a guarded INSERT exactly like `takeStock` (a restock, delta >= 0, can never overdraw so it just appends).
 *
 * `set` form: "make it exactly N" is inherently read-modify-write, because the delta to write depends on the current
 * value. A single guarded INSERT can't express it without the writer knowing the delta it wrote (the in-memory index and
 * the sheet mirror need that number), so it is a compare-and-set on the ledger instead: read the ledger sum S, work out
 * delta = N - (base + S), then INSERT that delta only `WHERE` the ledger sum is still S. If another writer slipped a row
 * in between, `changes === 0`, we re-read and recompute against the new truth. A set computes its delta from the live
 * ledger (not the cached snapshot, which another isolate may have made stale), so the result is exactly N — even if
 * the ledger was already negative from before this guard existed. Retries are bounded: each one is lost only to a
 * writer that made progress, so a handful covers any realistic contention and a persistent loser gets a clear,
 * retryable error rather than an unbounded loop.
 */
export async function adjustStockOn(
  svc: Services, tenant: Tenant, snap: CatalogSnapshot, productId: string, variantId: string,
  o: { delta?: number; set?: number }, reason: string, actor: string,
): Promise<{ stock: number | null }> {
  const product = snap.index.get(productId);
  if (!product) throw notFound("product_not_found", "No such product");
  const variant = product.variants.find((v) => v.id === variantId);
  if (!variant) throw notFound("variant_not_found", "No such variant");
  if (variant.stock === null) throw conflict("stock_untracked", "This variant has no stock column value in the source, so its stock isn't tracked. Add a stock number in your sheet to track it.");
  const key = variantKey(product, variant);
  const setTo = o.set !== undefined ? Math.floor(o.set) : undefined;
  const wantDelta = Math.floor(o.delta ?? 0);
  if (setTo !== undefined ? !Number.isFinite(setTo) : !Number.isFinite(wantDelta)) throw conflict("bad_stock", "Provide a number");
  const tooLow = (effective: number) => conflict("stock_negative", `Stock can't go below zero (current: ${Math.max(0, effective)})`);
  const at = nowIso();
  const mk = (delta: number): StockMove => ({ product, variant, delta, reason: reason.slice(0, 120), actor: actor.slice(0, 120) });
  const cols = "INSERT INTO stock_adjustments (tenant_id, variant_key, delta, reason, order_id, created_at, product_id, variant_id, actor)";
  const sumSql = "COALESCE((SELECT SUM(delta) FROM stock_adjustments WHERE tenant_id = ? AND variant_key = ?), 0)";
  // The source (sheet) value the ledger is summed on top of. The catalogue overlay recorded it; fall back to deriving it.
  const baseOf = async () => snap.baseStock?.get(key) ?? variant.stock! - (await ledgerSum(svc, tenant.id, key));

  let move: StockMove | undefined;
  let result: number;

  if (setTo === undefined) {
    if (wantDelta === 0) return { stock: variant.stock };
    const m = mk(wantDelta);
    if (wantDelta >= 0) {
      await insertMoves(svc, tenant.id, [m]);
    } else {
      const base = await baseOf();
      const r = await svc.db.run(
        `${cols} SELECT ?,?,?,?,?,?,?,?,?
         WHERE ? + ${sumSql} + ? >= 0`,
        tenant.id, key, m.delta, m.reason, null, at, product.id, variant.id, m.actor,
        base, tenant.id, key, m.delta);
      if (r.changes === 0) throw tooLow(base + (await ledgerSum(svc, tenant.id, key)));
    }
    move = m;
    result = 0; // read back from the index below
  } else {
    if (setTo < 0) throw tooLow(variant.stock);
    result = setTo;
    for (let attempt = 1; ; attempt++) {
      const sum = await ledgerSum(svc, tenant.id, key);
      const base = snap.baseStock?.get(key) ?? variant.stock - sum;
      const delta = setTo - (base + sum);
      if (delta === 0) break; // already exactly N
      const m = mk(delta);
      const r = await svc.db.run(
        `${cols} SELECT ?,?,?,?,?,?,?,?,?
         WHERE ${sumSql} = ?`,
        tenant.id, key, m.delta, m.reason, null, at, product.id, variant.id, m.actor,
        tenant.id, key, sum);
      if (r.changes > 0) { move = m; break; }
      if (attempt >= MAX_SET_ATTEMPTS) throw conflict("stock_busy", "Stock for this item is being changed by someone else right now. Please try again.");
    }
  }

  if (move) afterMoves(svc, tenant, snap, [move]);
  if (setTo !== undefined) return { stock: result };
  return { stock: snap.index.get(product.id)?.variants.find((v) => v.id === variantId)?.stock ?? null };
}

export async function adjustStock(
  svc: Services, tenant: Tenant, productId: string, variantId: string,
  o: { delta?: number; set?: number }, reason: string, actor: string,
): Promise<{ stock: number | null }> {
  return adjustStockOn(svc, tenant, await getCatalog(svc, tenant), productId, variantId, o, reason, actor);
}

export async function lowStock(svc: Services, tenant: Tenant, threshold: number): Promise<{ productId: string; title: string; variantId: string; stock: number }[]> {
  const snap = await getCatalog(svc, tenant);
  const out: { productId: string; title: string; variantId: string; stock: number }[] = [];
  for (const p of snap.products) {
    if (p.status !== "active") continue;
    for (const v of p.variants) if (v.stock !== null && v.stock <= threshold) out.push({ productId: p.id, title: v.label && p.variants.length > 1 ? `${p.title} (${v.label})` : p.title, variantId: v.id, stock: v.stock });
  }
  out.sort((a, b) => a.stock - b.stock || a.title.localeCompare(b.title));
  return out.slice(0, 500);
}

export interface StockLogRow { id: number; productId: string | null; variantId: string | null; variantKey: string; delta: number; reason: string; orderId: string | null; actor: string | null; createdAt: string }
export async function stockLog(svc: Services, tenant: Tenant, o: { limit: number; offset: number; productId?: string }): Promise<{ items: StockLogRow[]; total: number }> {
  const where = o.productId ? "tenant_id = ? AND product_id = ?" : "tenant_id = ?";
  const args = o.productId ? [tenant.id, o.productId] : [tenant.id];
  const rows = await svc.db.all<any>(`SELECT id, product_id, variant_id, variant_key, delta, reason, order_id, actor, created_at FROM stock_adjustments WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, ...args, o.limit, o.offset);
  const total = await svc.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM stock_adjustments WHERE ${where}`, ...args);
  return {
    items: rows.map((r) => ({ id: r.id, productId: r.product_id, variantId: r.variant_id, variantKey: r.variant_key, delta: r.delta, reason: r.reason, orderId: r.order_id, actor: r.actor, createdAt: r.created_at })),
    total: total?.n ?? rows.length,
  };
}
