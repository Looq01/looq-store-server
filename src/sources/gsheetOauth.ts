/**
 * "Connect Google Sheet": the owner's own Google account (OAuth, drive.file scope) instead of the shared robot e-mail.
 * Pure helpers: signed state, admin-origin validation, encrypted refresh-token storage, access-token cache.
 * Routes live in src/routes/googleSheets.ts; gsheet.ts calls oauthAccessToken().
 */
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import { decodeJwtPart, openString, randomToken, sealString, signToken, verifyToken } from "../crypto/index.js";
import { platformGoogleCreds, secretKey } from "../auth/guard.js";
import { appBase } from "../auth/users.js";
import { SourceError } from "./types.js";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const CONNECT_SCOPES = `${DRIVE_FILE_SCOPE} openid email`;
export const STATE_TTL_SEC = 600;

const STATE_PURPOSE = "google-sheets-state/v1";
const TOKEN_PURPOSE = "google-sheets-refresh-token/v1";

/* ---------------- config ---------------- */
export const googleSheetsCreds = platformGoogleCreds;

/** Redirect URI registered in Google Cloud. Lives on the API host: Google forbids wildcard redirect URIs. */
export function sheetsRedirectUri(svc: Services, requestOrigin: string, slug: string): string {
  const base = (svc.env.PUBLIC_API_URL || requestOrigin).replace(/\{slug\}/g, slug).replace(/\/+$/, "");
  return `${base}/api/google/sheets/callback`;
}

/** The Picker `appId` is the Google Cloud project NUMBER, which is the digits before the first "-" of the OAuth client id. */
export function googleProjectNumber(svc: Services): string | null {
  const o = (svc.env.GOOGLE_PROJECT_NUMBER ?? "").trim();
  if (/^\d{4,20}$/.test(o)) return o;
  return /^(\d{4,20})-/.exec(svc.env.GOOGLE_CLIENT_ID ?? "")?.[1] ?? null;
}
export const pickerAvailable = (svc: Services): boolean =>
  !!(platformGoogleCreds(svc) && svc.env.GOOGLE_PICKER_API_KEY && googleProjectNumber(svc));

/* ---------------- admin origin (never an open redirect) ---------------- */
/** The only origins a finished connect may send the browser back to: this store's admin host. */
export function adminOriginFor(svc: Services, tenant: Tenant): string | null {
  const fromTpl = appBase(svc, tenant, "admin", "");
  try { if (fromTpl) return new URL(fromTpl).origin; } catch { /* fall through */ }
  const base = (svc.env.BASE_DOMAIN ?? "").trim().toLowerCase();
  if (base) return `https://${tenant.slug}-admin.${base}`;
  return null;
}
/** Returns the canonical origin when `origin` is this store's admin app (or, in development only, a localhost dev server); otherwise null. */
export function validateAdminOrigin(svc: Services, tenant: Tenant, origin: string | null | undefined): string | null {
  if (!origin) return null;
  let u: URL;
  try { u = new URL(origin); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password) return null;
  const want = adminOriginFor(svc, tenant);
  if (want && u.origin === want) return want;
  if (svc.env.NODE_ENV === "development" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return u.origin;
  return null;
}

/* ---------------- signed state ---------------- */
export interface SheetsState { t: string; u: string; o: string; p: string; n: string }
const stateSecret = (svc: Services) => `${secretKey(svc)}|${STATE_PURPOSE}`;

export async function signState(svc: Services, s: Omit<SheetsState, "n">): Promise<string> {
  return signToken(stateSecret(svc), { ...s, n: randomToken(12) }, STATE_TTL_SEC);
}
/** null when tampered, expired or malformed. */
export async function verifyState(svc: Services, raw: string): Promise<SheetsState | null> {
  if (!raw || raw.length > 1500) return null;
  const p = await verifyToken<SheetsState>(stateSecret(svc), raw);
  if (!p || typeof p.t !== "string" || typeof p.u !== "string" || typeof p.o !== "string" || typeof p.p !== "string") return null;
  return p;
}

/* ---------------- connection storage ---------------- */
export interface GoogleConnection { tenantId: string; googleEmail: string; scope: string; createdAt: string; updatedAt: string }
interface Row { tenant_id: string; google_email: string | null; refresh_token_enc: string; scope: string; created_at: string; updated_at: string }

const tokenMem = new Map<string, { token: string; exp: number }>();
export const _resetOauthState = () => tokenMem.clear();

export async function saveConnection(svc: Services, tenantId: string, email: string, refreshToken: string, scope: string): Promise<void> {
  const enc = await sealString(secretKey(svc), TOKEN_PURPOSE, tenantId, refreshToken);
  const now = new Date().toISOString();
  await svc.db.run(
    `INSERT INTO google_connections (tenant_id, google_email, refresh_token_enc, scope, created_at, updated_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(tenant_id) DO UPDATE SET google_email = excluded.google_email, refresh_token_enc = excluded.refresh_token_enc, scope = excluded.scope, updated_at = excluded.updated_at`,
    tenantId, email, enc, scope, now, now);
  tokenMem.delete(tenantId);
}
export async function getConnection(svc: Services, tenantId: string): Promise<GoogleConnection | null> {
  const r = await svc.db.first<Omit<Row, "refresh_token_enc">>("SELECT tenant_id, google_email, scope, created_at, updated_at FROM google_connections WHERE tenant_id = ?", tenantId);
  return r ? { tenantId: r.tenant_id, googleEmail: r.google_email ?? "", scope: r.scope, createdAt: r.created_at, updatedAt: r.updated_at } : null;
}
export async function deleteConnection(svc: Services, tenantId: string): Promise<void> {
  await svc.db.run("DELETE FROM google_connections WHERE tenant_id = ?", tenantId);
  tokenMem.delete(tenantId);
}
async function refreshTokenOf(svc: Services, tenantId: string): Promise<string | null> {
  const r = await svc.db.first<Row>("SELECT refresh_token_enc FROM google_connections WHERE tenant_id = ?", tenantId);
  if (!r) return null;
  try { return await openString(secretKey(svc), TOKEN_PURPOSE, tenantId, r.refresh_token_enc); } catch { return null; }
}

/* ---------------- access tokens ---------------- */
const reconnect = (why: string) => new SourceError("google_reconnect_required", `${why} Connect your Google Sheet again in Settings → Source.`, 403);

/** Short-lived access token for the store's connected Google account. Cached in isolate memory only (no KV write per request). */
export async function oauthAccessToken(svc: Services, tenantId: string): Promise<string> {
  const now = Date.now();
  const hit = tokenMem.get(tenantId);
  if (hit && hit.exp - 5 * 60_000 > now) return hit.token;
  const creds = platformGoogleCreds(svc);
  if (!creds) throw new SourceError("google_not_configured", "Google sign-in for sheets is not configured on this server (missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).", 503);
  const refresh = await refreshTokenOf(svc, tenantId);
  if (!refresh) throw reconnect("This store is no longer connected to a Google account.");
  let res: Response;
  try {
    res = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: creds.clientId, client_secret: creds.clientSecret }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new SourceError("google_unreachable", `Could not reach Google: ${e instanceof Error ? e.message : "network error"}`, 502);
  }
  if (!res.ok) {
    let err = "";
    try { err = String(((await res.json()) as any)?.error ?? ""); } catch { /* ignore */ }
    if (err === "invalid_grant") { await deleteConnection(svc, tenantId); throw reconnect("Google says the connection was revoked or expired."); }
    throw new SourceError("google_auth_failed", `Google refused to refresh the access token (${res.status}).`, 502);
  }
  const j = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!j.access_token) throw new SourceError("google_auth_failed", "Google returned no access token.", 502);
  tokenMem.set(tenantId, { token: j.access_token, exp: now + (j.expires_in ?? 3600) * 1000 });
  return j.access_token;
}
export const dropCachedToken = (tenantId: string) => void tokenMem.delete(tenantId);

/** Best effort: tell Google to forget the grant. Never throws. */
export async function revokeAtGoogle(svc: Services, tenantId: string): Promise<boolean> {
  try {
    const refresh = await refreshTokenOf(svc, tenantId);
    if (!refresh) return false;
    const res = await fetch(GOOGLE_REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refresh }),
      signal: AbortSignal.timeout(8_000),
    });
    return res.ok;
  } catch { return false; }
}

/** Email claim of an id_token received DIRECTLY from Google's token endpoint over TLS (signature check not required by OIDC for that path). */
export function emailFromIdToken(idToken: string | undefined): string {
  try {
    const parts = (idToken ?? "").split(".");
    if (parts.length !== 3) return "";
    const email = decodeJwtPart(parts[1]).email;
    return typeof email === "string" ? email.slice(0, 254) : "";
  } catch { return ""; }
}
