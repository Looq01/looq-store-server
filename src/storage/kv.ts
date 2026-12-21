/** Cache + rate-limit store. Cloudflare KV on Workers, in-memory on Node. */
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
