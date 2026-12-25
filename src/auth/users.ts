import type { User, UserRole } from "../contract/index.js";
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import type { Ctx } from "../http/router.js";
import { isTrue } from "../env.js";
import { randomId, randomToken, sha256Hex } from "../crypto/index.js";
import { serializeCookie } from "../http/cookies.js";
import { unavailable } from "../http/errors.js";
import { rowToUser, SESSION_TTL_SECONDS } from "./session.js";

export const nowSec = () => Math.floor(Date.now() / 1000);

/** Every column except password_hash is safe to hand to serializers; callers must still go through publicUser(). */
export interface UserRow {
  id: string; tenant_id: string; email: string; name: string; phone: string | null; role: UserRole;
  password_hash: string | null; provider: string; google_sub: string | null; email_verified: number; disabled: number;
  failed_logins: number; locked_until: number; created_at: string;
}

/** The only shape of a user that ever leaves the server. */
export function publicUser(r: UserRow): User {
  const { disabled: _d, ...u } = rowToUser(r);
  return u;
}
export function adminUser(r: UserRow): User & { disabled: boolean } {
  return rowToUser(r);
}

export const findUserByEmail = (svc: Services, tenantId: string, email: string) =>
  svc.db.first<UserRow>("SELECT * FROM users WHERE tenant_id = ? AND email = ?", tenantId, email);
export const findUserById = (svc: Services, tenantId: string, id: string) =>
  svc.db.first<UserRow>("SELECT * FROM users WHERE tenant_id = ? AND id = ?", tenantId, id);

export interface NewUser {
  email: string; name: string; passwordHash?: string | null; role?: UserRole;
  provider?: "password" | "google"; googleSub?: string | null; verified: boolean;
}
/** Inserts a user; returns null when the (tenant, email) pair already exists. */
export async function createUser(svc: Services, tenantId: string, u: NewUser): Promise<UserRow | null> {
  const id = randomId("u");
  try {
    await svc.db.run(
      `INSERT INTO users (id, tenant_id, email, name, role, password_hash, provider, google_sub, email_verified, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      id, tenantId, u.email, u.name, u.role ?? "customer", u.passwordHash ?? null, u.provider ?? "password", u.googleSub ?? null, u.verified ? 1 : 0, new Date().toISOString());
  } catch (e) {
    if (/UNIQUE|constraint/i.test(e instanceof Error ? e.message : String(e))) return null;
    throw e;
  }
  return (await findUserById(svc, tenantId, id))!;
}

/* ---------- one-time tokens (only the sha256 is stored) ---------- */
export type TokenKind = "verify" | "reset" | "oauth" | "handoff";
export interface TokenRow { tenantId: string; userId: string | null; data: Record<string, any> }

export async function storeToken(svc: Services, tenantId: string, userId: string | null, kind: TokenKind, raw: string, ttlSec: number, data?: unknown): Promise<void> {
  const now = nowSec();
  if (userId) await svc.db.run("UPDATE one_time_tokens SET used_at = ? WHERE tenant_id = ? AND user_id = ? AND kind = ? AND used_at IS NULL", now, tenantId, userId, kind);
  await svc.db.run("INSERT INTO one_time_tokens (id_hash, tenant_id, user_id, kind, data_json, expires_at) VALUES (?,?,?,?,?,?)",
    await sha256Hex(raw), tenantId, userId, kind, data === undefined ? null : JSON.stringify(data), now + ttlSec);
  if (Math.random() < 0.02) await svc.db.run("DELETE FROM one_time_tokens WHERE expires_at < ?", now - 86400).catch(() => {});
}
export async function issueToken(svc: Services, tenantId: string, userId: string, kind: TokenKind, ttlSec: number, data?: unknown): Promise<string> {
  const raw = randomToken(32);
  await storeToken(svc, tenantId, userId, kind, raw, ttlSec, data);
  return raw;
}
/** Atomically marks the token used (single use) and returns its payload; null when unknown, expired, used, or another kind/tenant. */
export async function consumeToken(svc: Services, kind: TokenKind, raw: string, tenantId?: string): Promise<TokenRow | null> {
  const h = await sha256Hex(raw);
  const now = nowSec();
  const r = tenantId
    ? await svc.db.run("UPDATE one_time_tokens SET used_at = ? WHERE id_hash = ? AND kind = ? AND tenant_id = ? AND used_at IS NULL AND expires_at > ?", now, h, kind, tenantId, now)
    : await svc.db.run("UPDATE one_time_tokens SET used_at = ? WHERE id_hash = ? AND kind = ? AND used_at IS NULL AND expires_at > ?", now, h, kind, now);
  if (r.changes !== 1) return null;
  const row = await svc.db.first<any>("SELECT tenant_id, user_id, data_json FROM one_time_tokens WHERE id_hash = ?", h);
  if (!row) return null;
  let data: Record<string, any> = {};
  try { data = row.data_json ? JSON.parse(row.data_json) : {}; } catch { /* ignore */ }
  return { tenantId: row.tenant_id, userId: row.user_id, data };
}

/* ---------- cookies ---------- */
function cookieBase(svc: Services) {
  const sameSite = (svc.env.COOKIE_SAMESITE ?? "lax").toLowerCase() === "none" ? "None" : "Lax";
  const secure = sameSite === "None" ? true : isTrue(svc.env.COOKIE_SECURE, svc.env.NODE_ENV !== "development");
  return { sameSite: sameSite as "None" | "Lax", secure };
}
export function setSessionCookies(c: Ctx, token: string, csrf: string): void {
  const b = cookieBase(c.svc);
  c.addHeader("Set-Cookie", serializeCookie("ls_session", token, { ...b, httpOnly: true, maxAge: SESSION_TTL_SECONDS }));
  c.addHeader("Set-Cookie", serializeCookie("ls_csrf", csrf, { ...b, httpOnly: false, maxAge: SESSION_TTL_SECONDS }));
}
export function clearSessionCookies(c: Ctx): void {
  const b = cookieBase(c.svc);
  c.addHeader("Set-Cookie", serializeCookie("ls_session", "", { ...b, httpOnly: true, maxAge: 0 }));
  c.addHeader("Set-Cookie", serializeCookie("ls_csrf", "", { ...b, httpOnly: false, maxAge: 0 }));
}
export { cookieBase };

/* ---------- links ---------- */
export type AppKind = "storefront" | "admin";
/** Base URL of the tenant's storefront/admin app ({slug} replaced, no trailing slash). Falls back to `fallback`. */
export function appBase(svc: Services, tenant: Tenant, app: AppKind, fallback = ""): string {
  const tpl = app === "admin" ? svc.env.ADMIN_URL : svc.env.STOREFRONT_URL;
  const base = tpl ? tpl.replace(/\{slug\}/g, tenant.slug) : fallback;
  return base.replace(/\/+$/, "");
}
/**
 * Origin for links that are E-MAILED to users (verify / reset). Never derived from the Host header outside development:
 * an attacker could request a reset for a victim with `Host: evil.example` and get the victim's token mailed to their own site.
 */
export function linkOrigin(svc: Services, slug: string, requestOrigin: string): string {
  const api = svc.env.PUBLIC_API_URL;
  if (api) return api.replace(/\{slug\}/g, slug).replace(/\/+$/, "");
  if (svc.env.NODE_ENV === "development") return requestOrigin;
  if (svc.env.BASE_DOMAIN) return `https://${slug}.${svc.env.BASE_DOMAIN}`;
  throw unavailable("misconfigured", "Set STOREFRONT_URL, BASE_DOMAIN or PUBLIC_API_URL so e-mail links can be built");
}
export const appFor = (role: string, svc: Services): AppKind => ((role === "admin" || role === "staff") && svc.env.ADMIN_URL ? "admin" : "storefront");
