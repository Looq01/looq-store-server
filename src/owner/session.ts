/**
 * Owner-dashboard session: a signed, HttpOnly, SameSite=Strict cookie scoped to /api/system, 8 hours.
 * Two kinds of holder:
 *   - "legacy"  sub = "system_admin": the single username + SYSTEM_ADMIN_PASSWORD secret sign-in (still works).
 *   - "owner"   sub = "owner" + email: a row in platform_owners (email + password, or Google).
 * An owner token is re-checked against platform_owners on every request, so deleting the row signs that owner out.
 */
import type { Ctx } from "../http/router.js";
import { forbidden, unauthorized, unavailable } from "../http/errors.js";
import { serializeCookie } from "../http/cookies.js";
import { signToken, verifyToken } from "../crypto/index.js";
import type { Services } from "../services.js";

export const LEGACY_USERNAME = "system_admin";
export const COOKIE = "ls_sys";
export const TTL = 8 * 3600;
export const NO_STORE = { "cache-control": "no-store" };

/** HMAC key for the session cookie. Needs only SESSION_SECRET, so owner accounts work without the legacy password. */
export function signingKey(svc: Services): string {
  const session = svc.env.SESSION_SECRET ?? "";
  if (session.length < 16) throw unavailable("system_admin_off", "The owner dashboard isn't set up on this server");
  return `${session}:system-admin`;
}

export const sessionCookie = (c: Ctx, value: string, maxAge: number) =>
  serializeCookie(COOKIE, value, { httpOnly: true, secure: c.svc.env.NODE_ENV !== "development", sameSite: "Strict", path: "/api/system", maxAge });

export const issueLegacySession = (svc: Services) => signToken(signingKey(svc), { sub: LEGACY_USERNAME }, TTL);
export const issueOwnerSession = (svc: Services, email: string) => signToken(signingKey(svc), { sub: "owner", email }, TTL);

export interface Who { kind: "legacy" | "owner"; name: string }

export async function requireSystem(c: Ctx): Promise<Who> {
  const key = signingKey(c.svc);
  const tok = c.cookies[COOKIE];
  const p = tok ? await verifyToken<{ sub: string; email?: string }>(key, tok) : null;
  if (p?.sub === LEGACY_USERNAME) return { kind: "legacy", name: LEGACY_USERNAME };
  if (p?.sub === "owner" && typeof p.email === "string") {
    const row = await c.svc.db.first<{ email: string }>("SELECT email FROM platform_owners WHERE email = ?", p.email);
    if (row) return { kind: "owner", name: row.email };
  }
  throw unauthorized("system_signed_out", "Please sign in again");
}

/** Same-origin only: the dashboard is a page on the admin host, never another site. */
export function sameOrigin(c: Ctx): void {
  const origin = c.req.headers.get("origin");
  const host = (c.req.headers.get("host") ?? new URL(c.req.url).host).toLowerCase();
  if (!origin) return;
  try { if (new URL(origin).host.toLowerCase() === host) return; } catch { /* fall through */ }
  throw forbidden("origin_not_allowed", "Cross-origin request blocked");
}
