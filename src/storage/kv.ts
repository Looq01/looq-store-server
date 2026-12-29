import type { SqlDb } from "./sql.js";
/** Short-lived key/value store. D1-backed on Workers (KV's free writes run out fast), in-memory on Node. */
export interface KvStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
}
export class MemoryKv implements KvStore {
  private m = new Map<string, { v: string; exp: number }>();
  async get(k: string) { const e = this.m.get(k); if (!e) return null; if (e.exp && e.exp < Date.now()) { this.m.delete(k); return null; } return e.v; }
  async put(k: string, v: string, ttl?: number) {
    if (this.m.size > 20000) for (const [key, e] of this.m) { if (e.exp && e.exp < Date.now()) this.m.delete(key); }
    this.m.set(k, { v, exp: ttl ? Date.now() + ttl * 1000 : 0 });
  }
  async delete(k: string) { this.m.delete(k); }
}
export class CfKv implements KvStore {
  constructor(private kv: KVNamespace) {}
  get(k: string) { return this.kv.get(k); }
  // Workers KV requires expirationTtl >= 60
  put(k: string, v: string, ttl?: number) { return this.kv.put(k, v, ttl ? { expirationTtl: Math.max(60, Math.floor(ttl)) } : undefined); }
  delete(k: string) { return this.kv.delete(k); }
}

/** The same store on top of D1 (table kv_store). `exp` is unix seconds; 0 never expires. Expired rows are swept now and then. */
export class D1Kv implements KvStore {
  constructor(private db: SqlDb) {}
  private now() { return Math.floor(Date.now() / 1000); }
  async get(k: string) {
    const r = await this.db.first<{ v: string }>("SELECT v FROM kv_store WHERE k = ? AND (exp = 0 OR exp > ?)", k, this.now());
    return r ? r.v : null;
  }
  async put(k: string, v: string, ttl?: number) {
    if (Math.random() < 0.005) await this.db.run("DELETE FROM kv_store WHERE exp > 0 AND exp <= ?", this.now()).catch(() => {});
    await this.db.run("INSERT INTO kv_store (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp", k, v, ttl ? this.now() + Math.max(1, Math.floor(ttl)) : 0);
  }
  async delete(k: string) { await this.db.run("DELETE FROM kv_store WHERE k = ?", k); }
}
