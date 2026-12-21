/** Tiny async SQL interface implemented by Cloudflare D1 and node:sqlite. SQL is SQLite dialect, `?` placeholders. */
export interface SqlDb {
  run(sql: string, ...params: unknown[]): Promise<{ changes: number }>;
  all<T = Record<string, any>>(sql: string, ...params: unknown[]): Promise<T[]>;
  first<T = Record<string, any>>(sql: string, ...params: unknown[]): Promise<T | null>;
}
export class D1Sql implements SqlDb {
  constructor(private db: D1Database) {}
  async run(sql: string, ...p: unknown[]) { const r = await this.db.prepare(sql).bind(...p).run(); return { changes: r.meta?.changes ?? 0 }; }
  async all<T>(sql: string, ...p: unknown[]) { const r = await this.db.prepare(sql).bind(...p).all<T>(); return (r.results ?? []) as T[]; }
  async first<T>(sql: string, ...p: unknown[]) { return (await this.db.prepare(sql).bind(...p).first<T>()) ?? null; }
}
