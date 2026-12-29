import type { SqlDb } from "./sql.js";

/**
 * Expiring counter in the SQL database (table `counters`): one atomic upsert per hit, no read first.
 * Used for limits that must hold across Worker isolates; D1 allows 100x more free writes a day than KV.
 * Returns the new count, or 0 if the database could not be reached (callers then let the request through).
 */
export async function bumpCounter(db: SqlDb, key: string, ttlSec: number): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  if (Math.random() < 0.005) await db.run("DELETE FROM counters WHERE exp < ?", now).catch(() => {});
  const r = await db.first<{ n: number }>(
    "INSERT INTO counters (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = CASE WHEN counters.exp < ? THEN 1 ELSE counters.n + 1 END, exp = CASE WHEN counters.exp < ? THEN excluded.exp ELSE counters.exp END RETURNING n",
    key, now + ttlSec, now, now,
  ).catch(() => null);
  return Number(r?.n ?? 0);
}
