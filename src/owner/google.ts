/**
 * "Sign in with Google" for the platform owner. Follows the shop/platform Google flow (src/auth/google.ts,
 * src/auth/platformGoogle.ts): PKCE + nonce, a signed state, a browser-binding cookie, the platform OAuth client
 * (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) and the same verified ID-token check. It succeeds ONLY when Google's
 * verified e-mail is a row in platform_owners; any other Google account is refused.
 *
 * Unlike shop sign-in, this callback lives on the dashboard's own host (https://admin.looqstore.com/api/system/google/callback)
 * so the session cookie is set right where it is used. That address must be added once to the Google OAuth client's
 * "Authorized redirect URIs" (Google Cloud console). Nothing in src/auth is changed.
 */
import type { Ctx } from "../http/router.js";
import { rateLimit } from "../http/router.js";
import { redirect } from "../http/respond.js";
import { serializeCookie } from "../http/cookies.js";
import { HttpError } from "../http/errors.js";
import { pkceChallenge, randomToken, safeEqual, sha256Hex, signToken, verifyToken } from "../crypto/index.js";
import { platformGoogleCreds } from "../auth/guard.js";
import { exchangeGoogleCode, type GoogleClaims } from "../auth/google.js";
import { findOwner } from "./accounts.js";
import { NO_STORE, issueOwnerSession, sessionCookie, TTL } from "./session.js";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const FLOW_COOKIE = "ls_sys_oauth";
const FLOW_TTL = 600;

const flowSecret = (c: Ctx) => {
  const s = c.svc.env.SESSION_SECRET ?? "";
  if (s.length < 16) throw new HttpError(503, "owner_dashboard_off", "The owner dashboard isn't set up on this server");
  return `${s}|owner-google`;
};
const redirectUri = (c: Ctx) => `${c.url.origin}/api/system/google/callback`;
const flowCookie = (c: Ctx, value: string, maxAge: number) =>
  serializeCookie(FLOW_COOKIE, value, { httpOnly: true, secure: c.svc.env.NODE_ENV !== "development", sameSite: "Lax", path: "/api/system", maxAge });
const back = (c: Ctx, error: string, clear = true) =>
  redirect(`${c.url.origin}/?owner_error=${encodeURIComponent(error)}`, 302, { ...NO_STORE, ...(clear ? { "set-cookie": flowCookie(c, "", 0) } : {}) });

/** GET /api/system/google/start */
export async function ownerGoogleStart(c: Ctx): Promise<Response> {
  await rateLimit(c.svc, "system-google-ip", c.ip, 10, 900);
  const creds = platformGoogleCreds(c.svc);
  if (!creds) return back(c, "google_unavailable", false);
  const verifier = randomToken(48), nonce = randomToken(16), bind = randomToken(16);
  const cookieVal = `${bind}.${verifier}.${nonce}`;
  const state = await signToken(flowSecret(c), { bind: await sha256Hex(cookieVal) }, FLOW_TTL);
  const q = new URLSearchParams({
    client_id: creds.clientId, redirect_uri: redirectUri(c), response_type: "code", scope: "openid email profile",
    state, nonce, code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256", prompt: "select_account",
  });
  return redirect(`${AUTH_URL}?${q}`, 302, { "set-cookie": flowCookie(c, cookieVal, FLOW_TTL), ...NO_STORE });
}

/** GET /api/system/google/callback */
export async function ownerGoogleCallback(c: Ctx): Promise<Response> {
  await rateLimit(c.svc, "system-google-cb-ip", c.ip, 10, 900);
  await rateLimit(c.svc, "system-google-all", "all", 30, 900);
  const state = c.query("state") ?? "";
  const st = state && state.length <= 1500 ? await verifyToken<{ bind: string }>(flowSecret(c), state) : null;
  const cookieVal = c.cookies[FLOW_COOKIE] ?? "";
  if (!st || typeof st.bind !== "string" || !cookieVal || !safeEqual(await sha256Hex(cookieVal), st.bind)) return back(c, "google_failed");
  const code = c.query("code") ?? "";
  if (c.query("error") || !code || code.length > 2048) return back(c, "google_cancelled");
  const creds = platformGoogleCreds(c.svc);
  if (!creds) return back(c, "google_unavailable");
  const [, verifier = "", nonce = ""] = cookieVal.split(".");

  let claims: GoogleClaims;
  try { claims = await exchangeGoogleCode(c, creds, code, redirectUri(c), verifier, nonce); }
  catch (e) { console.error("[system] google sign-in failed:", e instanceof Error ? e.message : "error"); return back(c, "google_failed"); }

  // exchangeGoogleCode has already required email_verified === true. The e-mail must be a platform owner.
  const owner = await findOwner(c.svc, claims.email);
  if (!owner) return back(c, "not_allowed");
  const tok = await issueOwnerSession(c.svc, owner.email);
  const res = redirect(`${c.url.origin}/`, 302, NO_STORE);
  res.headers.append("set-cookie", sessionCookie(c, tok, TTL));
  res.headers.append("set-cookie", flowCookie(c, "", 0));
  return res;
}
