/** DB access for the integrations module. Every query is tenant scoped except the two that start from a secret (link code, chat id). */
import type { NotifyPrefs } from "../contract/index.js";
import type { Services } from "../services.js";
import { randomToken, sha256Hex } from "../crypto/index.js";

export const nowSec = () => Math.floor(Date.now() / 1000);
export const LINK_TTL = 10 * 60;
export const PENDING_TTL = 10 * 60;

export const DEFAULT_PREFS: NotifyPrefs = {
  newOrder: true, orderStatus: false, payment: true, lowStock: true, syncFailed: true, dailySummary: { enabled: false, hour: 9 },
};
export function mergePrefs(raw: unknown): NotifyPrefs {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<NotifyPrefs>;
  const b = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  const ds = (r.dailySummary && typeof r.dailySummary === "object" ? r.dailySummary : {}) as Partial<NotifyPrefs["dailySummary"]>;
  const hour = Number.isInteger(ds.hour) && ds.hour! >= 0 && ds.hour! <= 23 ? ds.hour! : DEFAULT_PREFS.dailySummary.hour;
  return {
    newOrder: b(r.newOrder, DEFAULT_PREFS.newOrder), orderStatus: b(r.orderStatus, DEFAULT_PREFS.orderStatus), payment: b(r.payment, DEFAULT_PREFS.payment),
    lowStock: b(r.lowStock, DEFAULT_PREFS.lowStock), syncFailed: b(r.syncFailed, DEFAULT_PREFS.syncFailed),
    dailySummary: { enabled: b(ds.enabled, false), hour },
  };
}
const parsePrefs = (json: string | null | undefined): NotifyPrefs => { try { return mergePrefs(json ? JSON.parse(json) : {}); } catch { return mergePrefs({}); } };

/* ---------------- link codes ---------------- */
/** Creates a fresh single-use code for (tenant, admin); older unused codes of that admin are invalidated. Returns the raw code (never stored). */
export async function createLinkCode(svc: Services, tenantId: string, userId: string): Promise<{ code: string; expiresAt: number }> {
  const now = nowSec();
  const code = randomToken(18);
  await svc.db.run("UPDATE telegram_links SET used_at = ? WHERE tenant_id = ? AND user_id = ? AND used_at IS NULL", now, tenantId, userId);
  await svc.db.run("INSERT INTO telegram_links (code_hash, tenant_id, user_id, expires_at, created_at) VALUES (?,?,?,?,?)", await sha256Hex(code), tenantId, userId, now + LINK_TTL, now);
  if (Math.random() < 0.05) await svc.db.run("DELETE FROM telegram_links WHERE expires_at < ?", now - 86400).catch(() => {});
  return { code, expiresAt: now + LINK_TTL };
}
export type LinkResult = { ok: true; tenantId: string; userId: string } | { ok: false; reason: "invalid" | "expired" | "used" };
/** Atomically consumes a code (single use even under concurrent /start). */
export async function consumeLinkCode(svc: Services, code: string): Promise<LinkResult> {
  const h = await sha256Hex(code);
  const row = await svc.db.first<{ tenant_id: string; user_id: string; expires_at: number; used_at: number | null }>("SELECT tenant_id, user_id, expires_at, used_at FROM telegram_links WHERE code_hash = ?", h);
  if (!row) return { ok: false, reason: "invalid" };
  if (row.used_at) return { ok: false, reason: "used" };
  const now = nowSec();
  if (row.expires_at <= now) return { ok: false, reason: "expired" };
  const r = await svc.db.run("UPDATE telegram_links SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?", now, h, now);
  return r.changes === 1 ? { ok: true, tenantId: row.tenant_id, userId: row.user_id } : { ok: false, reason: "used" };
}

/* ---------------- connections ---------------- */
export interface Connection { tenantId: string; userId: string; chatId: string; username?: string; prefs: NotifyPrefs; connectedAt: string; name?: string; lastSummaryDay?: string | null }
const toConn = (r: any): Connection => ({
  tenantId: r.tenant_id, userId: r.user_id, chatId: r.chat_id, username: r.tg_username ?? undefined, prefs: parsePrefs(r.prefs_json),
  connectedAt: r.connected_at, name: r.name ?? undefined, lastSummaryDay: r.last_summary_day,
});
// users joined so a demoted/disabled admin silently stops receiving anything
const SELECT_CONN = `SELECT c.*, u.name AS name FROM telegram_connections c JOIN users u ON u.tenant_id = c.tenant_id AND u.id = c.user_id AND u.disabled = 0 AND u.role IN ('admin','staff')`;

export async function connectChat(svc: Services, tenantId: string, userId: string, chatId: string, username?: string): Promise<{ replacedOtherStore: boolean }> {
  const other = await svc.db.first<{ tenant_id: string; user_id: string }>("SELECT tenant_id, user_id FROM telegram_connections WHERE chat_id = ?", chatId);
  const replacedOtherStore = !!other && other.tenant_id !== tenantId;
  // one chat <-> one connection; relinking moves it
  await svc.db.run("DELETE FROM telegram_connections WHERE chat_id = ? AND NOT (tenant_id = ? AND user_id = ?)", chatId, tenantId, userId);
  const prev = await svc.db.first<{ prefs_json: string }>("SELECT prefs_json FROM telegram_connections WHERE tenant_id = ? AND user_id = ?", tenantId, userId);
  await svc.db.run(
    `INSERT INTO telegram_connections (tenant_id, user_id, chat_id, tg_username, prefs_json, connected_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(tenant_id, user_id) DO UPDATE SET chat_id = excluded.chat_id, tg_username = excluded.tg_username, connected_at = excluded.connected_at`,
    tenantId, userId, chatId, username ?? null, prev?.prefs_json ?? JSON.stringify(DEFAULT_PREFS), new Date().toISOString());
  return { replacedOtherStore };
}
export async function connectionByChat(svc: Services, chatId: string): Promise<Connection | null> {
  // no admin join here: the bot itself checks the role so a revoked admin gets a clear message and is unlinked
  const r = await svc.db.first("SELECT c.*, u.name AS name FROM telegram_connections c LEFT JOIN users u ON u.tenant_id = c.tenant_id AND u.id = c.user_id WHERE c.chat_id = ?", chatId);
  return r ? toConn(r) : null;
}
export async function connectionOf(svc: Services, tenantId: string, userId: string): Promise<Connection | null> {
  const r = await svc.db.first(`${SELECT_CONN} WHERE c.tenant_id = ? AND c.user_id = ?`, tenantId, userId);
  return r ? toConn(r) : null;
}
export async function listConnections(svc: Services, tenantId: string): Promise<Connection[]> {
  return (await svc.db.all(`${SELECT_CONN} WHERE c.tenant_id = ? ORDER BY c.connected_at`, tenantId)).map(toConn);
}
export async function connectionsFor(svc: Services, tenantId: string, to: string[] | "all-admins"): Promise<Connection[]> {
  const all = await listConnections(svc, tenantId);
  return to === "all-admins" ? all : all.filter((c) => to.includes(c.userId));
}
export async function savePrefs(svc: Services, tenantId: string, userId: string, prefs: NotifyPrefs): Promise<void> {
  await svc.db.run("UPDATE telegram_connections SET prefs_json = ? WHERE tenant_id = ? AND user_id = ?", JSON.stringify(prefs), tenantId, userId);
}
export async function deleteConnection(svc: Services, tenantId: string, userId: string): Promise<boolean> {
  return (await svc.db.run("DELETE FROM telegram_connections WHERE tenant_id = ? AND user_id = ?", tenantId, userId)).changes > 0;
}
export async function deleteConnectionByChat(svc: Services, chatId: string): Promise<void> {
  await svc.db.run("DELETE FROM telegram_connections WHERE chat_id = ?", chatId);
}
/** All connections of all tenants that opted in to the daily summary (the cron walks these). */
export async function allConnections(svc: Services, limit = 5000): Promise<Connection[]> {
  return (await svc.db.all(`${SELECT_CONN} LIMIT ?`, limit)).map(toConn);
}
export async function claimSummaryDay(svc: Services, c: Connection, day: string): Promise<boolean> {
  return (await svc.db.run("UPDATE telegram_connections SET last_summary_day = ? WHERE tenant_id = ? AND user_id = ? AND (last_summary_day IS NULL OR last_summary_day <> ?)", day, c.tenantId, c.userId, day)).changes === 1;
}

/* ---------------- update idempotency ---------------- */
/** true = first time we see this update_id. */
export async function claimUpdate(svc: Services, updateId: number): Promise<boolean> {
  const now = nowSec();
  const r = await svc.db.run("INSERT OR IGNORE INTO telegram_updates (update_id, received_at) VALUES (?,?)", updateId, now);
  if (Math.random() < 0.02) await svc.db.run("DELETE FROM telegram_updates WHERE received_at < ?", now - 3 * 86400).catch(() => {});
  return r.changes === 1;
}

/* ---------------- pending (confirm) actions ---------------- */
export type PendingKind = "order_status" | "stock_adjust" | "draft_copy";
export interface PendingRow { tenantId: string; userId: string; kind: PendingKind; payload: any; summary: string }
export async function createPending(svc: Services, p: { tenantId: string; userId: string; chatId: string; tgUserId: string; kind: PendingKind; payload: unknown; summary: string }): Promise<string> {
  const token = randomToken(9);
  const now = nowSec();
  await svc.db.run(
    "INSERT INTO telegram_pending_actions (token_hash, tenant_id, user_id, chat_id, tg_user_id, kind, payload_json, summary, expires_at) VALUES (?,?,?,?,?,?,?,?,?)",
    await sha256Hex(token), p.tenantId, p.userId, p.chatId, p.tgUserId, p.kind, JSON.stringify(p.payload), p.summary, now + PENDING_TTL);
  if (Math.random() < 0.05) await svc.db.run("DELETE FROM telegram_pending_actions WHERE expires_at < ?", now - 86400).catch(() => {});
  return token;
}
/** Claims the token iff it matches this chat AND this telegram user, is unexpired and unused. Atomic: a double tap executes once. */
export async function claimPending(svc: Services, token: string, chatId: string, tgUserId: string): Promise<PendingRow | null> {
  const h = await sha256Hex(token), now = nowSec();
  const row = await svc.db.first<any>("SELECT * FROM telegram_pending_actions WHERE token_hash = ?", h);
  if (!row || row.chat_id !== chatId || row.tg_user_id !== tgUserId || row.used_at || row.expires_at <= now) return null;
  const r = await svc.db.run("UPDATE telegram_pending_actions SET used_at = ? WHERE token_hash = ? AND chat_id = ? AND tg_user_id = ? AND used_at IS NULL AND expires_at > ?", now, h, chatId, tgUserId, now);
  if (r.changes !== 1) return null;
  let payload: any = null; try { payload = JSON.parse(row.payload_json); } catch { /* corrupt */ }
  return { tenantId: row.tenant_id, userId: row.user_id, kind: row.kind, payload, summary: row.summary };
}

/* ---------------- audit ---------------- */
/** `detail` must never contain tokens/keys/secrets or free-form customer text. Failures are swallowed. */
export async function audit(svc: Services, tenantId: string, actor: string, channel: string, action: string, detail?: Record<string, unknown>): Promise<void> {
  try {
    await svc.db.run("INSERT INTO integration_audit (tenant_id, actor, channel, action, detail_json, created_at) VALUES (?,?,?,?,?,?)", tenantId, actor, channel, action, detail ? JSON.stringify(detail) : null, new Date().toISOString());
  } catch (e) { console.error("[audit]", e instanceof Error ? e.message : e); }
}

/* ---------------- admin lookup ---------------- */
export async function adminUser(svc: Services, tenantId: string, userId: string): Promise<{ id: string; name: string; role: string } | null> {
  return svc.db.first("SELECT id, name, role FROM users WHERE tenant_id = ? AND id = ? AND disabled = 0 AND role IN ('admin','staff')", tenantId, userId);
}
