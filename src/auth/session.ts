import type { User, UserRole } from "../contract/index.js";
import type { Services } from "../services.js";
import { randomToken, sha256Hex } from "../crypto/index.js";

export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;

export function rowToUser(r: any): User & { disabled: boolean } {
  return {
    id: r.id, email: r.email, name: r.name, phone: r.phone ?? undefined, role: r.role as UserRole,
    emailVerified: !!r.email_verified, provider: r.provider, createdAt: r.created_at, disabled: !!r.disabled,
  };
}

/** Creates a session; returns the opaque token (only its hash is stored) and the CSRF token. */
export async function createSession(svc: Services, tenantId: string, userId: string): Promise<{ token: string; csrf: string; expiresAt: number }> {
  const token = randomToken(32);
  const csrf = randomToken(24);
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + SESSION_TTL_SECONDS;
  if (Math.random() < 0.02) await svc.db.run("DELETE FROM sessions WHERE expires_at < ?", now - 86400).catch(() => {}); // sessions are never purged otherwise
  await svc.db.run("INSERT INTO sessions (id_hash, tenant_id, user_id, csrf, created_at, expires_at) VALUES (?,?,?,?,?,?)", await sha256Hex(token), tenantId, userId, csrf, now, expiresAt);
  if (Math.random() < 0.02) await svc.db.run("DELETE FROM sessions WHERE expires_at < ?", now).catch(() => {}); // expired sessions were never purged
  // one row per sign-in for the platform owner's dashboard; kept for a year
  await svc.db.run("INSERT INTO login_events (tenant_id, user_id, at) VALUES (?, ?, ?)", tenantId, userId, now).catch(() => {});
  if (Math.random() < 0.01) await svc.db.run("DELETE FROM login_events WHERE at < ?", now - 365 * 86400).catch(() => {});
  return { token, csrf, expiresAt };
}

export interface SessionInfo { user: User & { disabled: boolean }; csrf: string; idHash: string }
export async function loadSession(svc: Services, tenantId: string, token: string): Promise<SessionInfo | null> {
  const idHash = await sha256Hex(token);
  const now = Math.floor(Date.now() / 1000);
  const r = await svc.db.first<any>(
    `SELECT s.csrf AS csrf, u.* FROM sessions s JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
     WHERE s.id_hash = ? AND s.tenant_id = ? AND s.expires_at > ?`, idHash, tenantId, now);
  if (!r || r.disabled) return null;
  return { user: rowToUser(r), csrf: r.csrf, idHash };
}
export async function revokeSession(svc: Services, idHash: string) { await svc.db.run("DELETE FROM sessions WHERE id_hash = ?", idHash); }
export async function revokeAllSessions(svc: Services, tenantId: string, userId: string, exceptIdHash?: string) {
  if (exceptIdHash) await svc.db.run("DELETE FROM sessions WHERE tenant_id = ? AND user_id = ? AND id_hash <> ?", tenantId, userId, exceptIdHash);
  else await svc.db.run("DELETE FROM sessions WHERE tenant_id = ? AND user_id = ?", tenantId, userId);
}
