/** Node-only: node:sqlite adapter + migration runner. Never imported from the Worker entry. */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SqlDb } from "./sql.js";

export class NodeSqlite implements SqlDb {
  private db: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  }
  async run(sql: string, ...p: unknown[]) { return { changes: Number(this.db.prepare(sql).run(...(p as any[])).changes) }; }
  async all<T>(sql: string, ...p: unknown[]) { return this.db.prepare(sql).all(...(p as any[])) as T[]; }
  async first<T>(sql: string, ...p: unknown[]) { return ((this.db.prepare(sql).get(...(p as any[])) as T | undefined) ?? null); }
  exec(sql: string) { this.db.exec(sql); }

  /** Applies migrations/*.sql in filename order (same files `wrangler d1 migrations apply` uses). */
  migrate(dir: string) {
    this.db.exec("CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    const done = new Set((this.db.prepare("SELECT name FROM _migrations").all() as { name: string }[]).map((r) => r.name));
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
      if (done.has(f)) continue;
      this.db.exec("BEGIN");
      try {
        this.db.exec(readFileSync(join(dir, f), "utf8"));
        this.db.prepare("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)").run(f, new Date().toISOString());
        this.db.exec("COMMIT");
      } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    }
  }
}
