import type { Ctx } from "../http/router.js";
import { HttpError, notFound } from "../http/errors.js";
import { redirect } from "../http/respond.js";
import { serializeCookie } from "../http/cookies.js";
import { decodeJwtPart, pkceChallenge, randomToken, safeEqual, sha256Hex, verifyJwtRS256 } from "../crypto/index.js";
import { tenantById } from "../tenancy/tenants.js";
import { createSession, revokeSession } from "./session.js";
import { getAuthConfig, getGoogleCredentials, isGoogleConfigured } from "./guard.js";
import { safeRedirectPath, cleanText } from "./validate.js";
import { appBase, consumeToken, cookieBase, createUser, findUserByEmail, nowSec, setSessionCookies, storeToken, type AppKind } from "./users.js";
import type { Services } from "../services.js";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const JWKS_KEY = "google:jwks";
export const BIND_COOKIE = "ls_oauth";

export function googleRedirectUri(c: Ctx, slug: string): string {
  const base = (c.svc.env.PUBLIC_API_URL || c.url.origin).replace(/\{slug\}/g, slug).replace(/\/+$/, "");
  return `${base}/api/auth/google/callback`;
}

/** Google's signing keys, cached in kv for an hour. */
async function googleKeys(svc: Services, force: boolean): Promise<JsonWebKey[]> {
  if (!force) {
    const hit = await svc.kv.get(JWKS_KEY);
    if (hit) { try { return JSON.parse(hit).keys as JsonWebKey[]; } catch { /* refetch */ } }
  }
  const res = await fetch(JWKS_URL, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`jwks ${res.status}`);
  const body = (await res.json()) as { keys?: JsonWebKey[] };
  if (!Array.isArray(body.keys) || !body.keys.length) throw new Error("jwks empty");
  await svc.kv.put(JWKS_KEY, JSON.stringify({ keys: body.keys }), 3600);
  return body.keys;
}

export interface GoogleClaims { sub: string; email: string; name?: string; email_verified: boolean }

/** Verifies signature (RS256 against Google's JWKS) + iss, aud, exp, nonce, email_verified. Throws on any problem. */
export async function verifyGoogleIdToken(svc: Services, idToken: string, clientId: string, nonce: string): Promise<GoogleClaims> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("malformed id_token");
  const header = decodeJwtPart(parts[0]);
  if (header.alg !== "RS256" || !header.kid) throw new Error("unsupported id_token header");
  let keys = await googleKeys(svc, false);
  let jwk = keys.find((k) => (k as any).kid === header.kid);
  if (!jwk) { keys = await googleKeys(svc, true); jwk = keys.find((k) => (k as any).kid === header.kid); }
  if (!jwk) throw new Error("unknown signing key");
  const claims = await verifyJwtRS256(idToken, jwk);
  if (!claims) throw new Error("bad signature");
  if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") throw new Error("bad issuer");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId) || (claims.azp && claims.azp !== clientId)) throw new Error("bad audience");
  if (typeof claims.exp !== "number" || claims.exp <= nowSec()) throw new Error("expired");
  if (typeof claims.nonce !== "string" || !safeEqual(claims.nonce, nonce)) throw new Error("bad nonce");
  if (!(claims.email_verified === true || claims.email_verified === "true")) throw new Error("email not verified by Google");
  if (typeof claims.sub !== "string" || !claims.sub || typeof claims.email !== "string" || !claims.email) throw new Error("missing claims");
  return { sub: claims.sub, email: String(claims.email).trim().toLowerCase(), name: typeof claims.name === "string" ? claims.name : undefined, email_verified: true };
}

export const PLATFORM_STATE_PREFIX = "pg~";

/** Trades an authorization code for a verified ID token. Throws on any problem. */
export async function exchangeGoogleCode(c: Ctx, creds: { clientId: string; clientSecret: string }, code: string, redirectUri: string, verifier: string, nonce: string): Promise<GoogleClaims> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: creds.clientId, client_secret: creds.clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code", code_verifier: verifier }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`token endpoint ${res.status}`);
  const body = (await res.json()) as { id_token?: string };
  if (!body.id_token) throw new Error("no id_token");
  return verifyGoogleIdToken(c.svc, body.id_token, creds.clientId, nonce);
}

/** The shop origin this sign-in started on, when the callback arrived somewhere else; null when already there.
 *  Reads the stored flow without using it up: the shop host consumes it. */
async function shopHostFor(c: Ctx, state: string): Promise<string | null> {
  const row = await c.svc.db.first<{ tenant_id: string; data_json: string | null }>(
    "SELECT tenant_id, data_json FROM one_time_tokens WHERE id_hash = ? AND kind = 'oauth' AND used_at IS NULL AND expires_at > ?", await sha256Hex(state), nowSec());
  if (!row) return null;
  const tenant = await tenantById(c.svc, row.tenant_id);
  if (!tenant) return null;
  let app: AppKind = "storefront";
  try { if (row.data_json && JSON.parse(row.data_json).app === "admin") app = "admin"; } catch { /* storefront */ }
  const base = appBase(c.svc, tenant, app, "");
  if (!base) return null;
  try { return new URL(base).host === c.url.host ? null : new URL(base).origin; } catch { return null; }
}

/** GET /api/auth/google/start?redirect=/path[&app=admin] */
export async function googleStart(c: Ctx): Promise<Response> {
  const cfg = await getAuthConfig(c.svc, c.tenant);
  if (!isGoogleConfigured(cfg)) throw notFound("google_disabled", "Google sign-in is not enabled for this store");
  const creds = await getGoogleCredentials(c.svc, c.tenant);
  if (!creds) throw notFound("google_disabled", "Google sign-in is not enabled for this store");
  const app: AppKind = c.query("app") === "admin" ? "admin" : "storefront";
  const state = randomToken(24), verifier = randomToken(48), nonce = randomToken(16), bind = randomToken(16);
  await storeToken(c.svc, c.tenant.id, null, "oauth", state, 600, { verifier, nonce, app, redirect: safeRedirectPath(c.query("redirect")), bind: await sha256Hex(bind) });
  const q = new URLSearchParams({
    client_id: creds.clientId, redirect_uri: googleRedirectUri(c, c.tenant.slug), response_type: "code", scope: "openid email profile",
    state, nonce, code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256", prompt: "select_account",
  });
  // binds the flow to THIS browser so a victim can't be tricked into finishing an attacker-started flow
  return redirect(`${AUTH_URL}?${q}`, 302, { "set-cookie": serializeCookie(BIND_COOKIE, bind, { ...cookieBase(c.svc), httpOnly: true, sameSite: "Lax", maxAge: 600 }), "cache-control": "no-store" });
}

/** GET /api/auth/google/callback (no tenant resolution: the tenant comes from the stored state). */
export async function googleCallback(c: Ctx): Promise<Response> {
  const state = c.query("state") ?? "";
  const code = c.query("code") ?? "";
  // sign-up from looqstore.com: no shop exists yet, so the flow carries a signed state instead of a stored token
  if (state.startsWith(PLATFORM_STATE_PREFIX)) return (await import("./platformGoogle.js")).platformGoogleCallback(c);
  const clearBind = serializeCookie(BIND_COOKIE, "", { ...cookieBase(c.svc), httpOnly: true, sameSite: "Lax", maxAge: 0 });
  // Google always returns to the one registered address (PUBLIC_API_URL). The browser-binding cookie and the session
  // cookies live on the shop's own host, so hand the untouched callback over to that host and finish there.
  const handTo = state.length >= 20 && state.length <= 200 ? await shopHostFor(c, state) : null;
  if (handTo) return redirect(`${handTo}/api/auth/google/callback${c.url.search}`, 302, { "cache-control": "no-store" });
  const tok = state.length >= 20 && state.length <= 200 ? await consumeToken(c.svc, "oauth", state) : null;
  if (!tok) throw new HttpError(400, "invalid_state", "This sign-in link is invalid or has expired. Please start again.", undefined, { "set-cookie": clearBind });
  const tenant = await tenantById(c.svc, tok.tenantId);
  if (!tenant) throw notFound("tenant_not_found", "No store lives at this address");
  const app: AppKind = tok.data.app === "admin" ? "admin" : "storefront";
  const path = safeRedirectPath(tok.data.redirect);
  const failTo = (reason: string) => redirect(`${appBase(c.svc, tenant, app, "")}/login?error=${encodeURIComponent(reason)}`, 302, { "set-cookie": clearBind, "cache-control": "no-store" });

  const bindCookie = c.cookies[BIND_COOKIE];
  if (!bindCookie || typeof tok.data.bind !== "string" || !safeEqual(await sha256Hex(bindCookie), tok.data.bind)) return failTo("google_state_mismatch");
  if (c.query("error") || !code || code.length > 2048) return failTo("google_cancelled");

  const cfg = await getAuthConfig(c.svc, tenant);
  const creds = isGoogleConfigured(cfg) ? await getGoogleCredentials(c.svc, tenant) : null;
  if (!creds) return failTo("google_disabled");

  let claims: GoogleClaims;
  try {
    claims = await exchangeGoogleCode(c, creds, code, googleRedirectUri(c, tenant.slug), String(tok.data.verifier ?? ""), String(tok.data.nonce ?? ""));
  } catch (e) {
    console.error("[auth] google sign-in failed:", e instanceof Error ? e.message : "error");
    return failTo("google_failed");
  }

  // link / create BY VERIFIED EMAIL
  let user = await c.svc.db.first<any>("SELECT * FROM users WHERE tenant_id = ? AND google_sub = ?", tenant.id, claims.sub);
  if (!user) user = await findUserByEmail(c.svc, tenant.id, claims.email);
  if (user) {
    if (user.disabled) return failTo("account_disabled");
    if (user.google_sub && user.google_sub !== claims.sub) return failTo("google_failed");
    if (!user.google_sub || !user.email_verified) {
      // an UNVERIFIED password account may have been pre-registered by an attacker who knows its password: drop that password
      const preRegistered = !user.email_verified || (!cfg.requireEmailVerification && !!user.password_hash);
      await c.svc.db.run("UPDATE users SET google_sub = ?, email_verified = 1, password_hash = CASE WHEN ? = 1 THEN NULL ELSE password_hash END WHERE tenant_id = ? AND id = ?", claims.sub, preRegistered ? 1 : 0, tenant.id, user.id);
      if (preRegistered) await c.svc.db.run("DELETE FROM sessions WHERE tenant_id = ? AND user_id = ?", tenant.id, user.id);
    }
  } else {
    if (!cfg.allowSignups) return failTo("signups_disabled");
    const name = cleanText(claims.name ?? "").slice(0, 100) || claims.email.split("@")[0].slice(0, 100);
    user = await createUser(c.svc, tenant.id, { email: claims.email, name, provider: "google", googleSub: claims.sub, verified: true });
    if (!user) return failTo("google_failed");
  }

  // rotate: drop whatever session the browser presented, issue a fresh one
  const old = c.cookies["ls_session"];
  if (old) await revokeSession(c.svc, await sha256Hex(old));
  const s = await createSession(c.svc, tenant.id, user.id);
  c.addHeader("Set-Cookie", clearBind);
  setSessionCookies(c, s.token, s.csrf);
  let dest = `${appBase(c.svc, tenant, app, "")}${path}`;
  if (app === "admin") dest += `${dest.includes("?") ? "&" : "?"}signin=google`;
  return redirect(dest, 302, { "cache-control": "no-store" });
}
