/**
 * "Continue with Google" on looqstore.com: creates a shop whose owner signed in with Google.
 *
 *   1. GET /api/platform/google/start?store=Mira%20Studio&subdomain=mira   (on the API host)
 *   2. Google returns to the one registered callback (/api/auth/google/callback). googleCallback sees the
 *      "pg~" state and hands over to platformGoogleCallback, which creates the shop and its owner.
 *   3. The owner lands on <slug>-admin/api/auth/handoff?token=..., which signs them in on the shop's own host.
 *
 * Google has already verified the address, so no confirmation e-mail is needed. No shop exists before step 2,
 * so the flow state is signed (not stored): it carries the store name and address, plus a hash of the
 * browser-binding cookie, which also holds the PKCE verifier and nonce, so neither travels in a URL.
 */
import type { Ctx } from "../http/router.js";
import { HttpError, notFound } from "../http/errors.js";
import { redirect } from "../http/respond.js";
import { serializeCookie } from "../http/cookies.js";
import { isTrue } from "../env.js";
import { pkceChallenge, randomToken, safeEqual, sha256Hex, signToken, verifyToken } from "../crypto/index.js";
import { platformGoogleCreds } from "./guard.js";
import { cleanText } from "./validate.js";
import { appBase, cookieBase, createUser, issueToken } from "./users.js";
import { BIND_COOKIE, PLATFORM_STATE_PREFIX, exchangeGoogleCode, googleRedirectUri, type GoogleClaims } from "./google.js";
import { audit } from "../integrations/store.js";
import { clearTenantCache, createTenant, normalizeSlug, slugAvailable } from "../tenancy/tenants.js";
import { billingEnabled } from "../billing/index.js";
import { CHECKOUT_TTL, HOLDS_SLUG_SQL, PURGE_SIGNUPS_SQL, REPLACE_SIGNUP_SQL, purgeArgs, openCheckout } from "../billing/signupCheckout.js";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const FLOW_TTL = 600;
interface FlowState { store: string; slug: string; bind: string }

const secret = (c: Ctx) => {
  const s = c.svc.env.SESSION_SECRET;
  if (!s) throw new HttpError(503, "signup_unavailable", "Sign-up is paused for a moment. Please try again later.");
  return `${s}|platform-google-signup`;
};
const siteUrl = (c: Ctx) => (c.svc.env.SITE_URL || "https://looqstore.com").replace(/\/+$/, "");
const backToSite = (c: Ctx, error: string, clear?: string) =>
  redirect(`${siteUrl(c)}/?signup_error=${encodeURIComponent(error)}`, 302, { "cache-control": "no-store", ...(clear ? { "set-cookie": clear } : {}) });
const pendingHolds = async (c: Ctx, slug: string) =>
  !!(await c.svc.db.first(HOLDS_SLUG_SQL, slug, Math.floor(Date.now() / 1000)));

/** GET /api/platform/google/start?store=...&subdomain=... */
export async function platformGoogleStart(c: Ctx): Promise<Response> {
  if (!isTrue(c.svc.env.PLATFORM_SIGNUP)) throw notFound("route_not_found", "No such endpoint");
  const creds = platformGoogleCreds(c.svc);
  if (!creds) return backToSite(c, "google_unavailable");
  const store = cleanText(c.query("store") ?? "").slice(0, 80);
  if (store.length < 2) return backToSite(c, "store_name");
  const slug = normalizeSlug(c.query("subdomain")?.trim() || store);
  if (!(await slugAvailable(c.svc, slug)) || (await pendingHolds(c, slug))) return backToSite(c, "address_taken");

  const verifier = randomToken(48), nonce = randomToken(16), bindRaw = randomToken(16);
  const cookieVal = `${bindRaw}.${verifier}.${nonce}`;
  const state = PLATFORM_STATE_PREFIX + await signToken(secret(c), { store, slug, bind: await sha256Hex(cookieVal) } satisfies FlowState, FLOW_TTL);
  const q = new URLSearchParams({
    client_id: creds.clientId, redirect_uri: googleRedirectUri(c, slug), response_type: "code", scope: "openid email profile",
    state, nonce, code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256", prompt: "select_account",
  });
  return redirect(`${AUTH_URL}?${q}`, 302, {
    "set-cookie": serializeCookie(BIND_COOKIE, cookieVal, { ...cookieBase(c.svc), httpOnly: true, sameSite: "Lax", maxAge: FLOW_TTL }),
    "cache-control": "no-store",
  });
}

/** Called by googleCallback for "pg~" states. */
export async function platformGoogleCallback(c: Ctx): Promise<Response> {
  const clear = serializeCookie(BIND_COOKIE, "", { ...cookieBase(c.svc), httpOnly: true, sameSite: "Lax", maxAge: 0 });
  const raw = (c.query("state") ?? "").slice(PLATFORM_STATE_PREFIX.length);
  const st = raw && raw.length <= 1500 ? await verifyToken<FlowState>(secret(c), raw) : null;
  if (!st || typeof st.store !== "string" || typeof st.slug !== "string" || typeof st.bind !== "string") return backToSite(c, "link_expired", clear);
  const cookieVal = c.cookies[BIND_COOKIE] ?? "";
  if (!cookieVal || !safeEqual(await sha256Hex(cookieVal), st.bind)) return backToSite(c, "google_failed", clear);
  const code = c.query("code") ?? "";
  if (c.query("error") || !code || code.length > 2048) return backToSite(c, "google_cancelled", clear);
  const [, verifier = "", nonce = ""] = cookieVal.split(".");
  const creds = platformGoogleCreds(c.svc);
  if (!creds) return backToSite(c, "google_unavailable", clear);

  let claims: GoogleClaims;
  try { claims = await exchangeGoogleCode(c, creds, code, googleRedirectUri(c, st.slug), verifier, nonce); }
  catch (e) { console.error("[platform] google sign-up failed:", e instanceof Error ? e.message : "error"); return backToSite(c, "google_failed", clear); }

  if (await pendingHolds(c, st.slug)) return backToSite(c, "address_taken", clear);
  const name = cleanText(claims.name ?? "").slice(0, 100) || claims.email.split("@")[0].slice(0, 100);
  // hosted billing: Google proved the e-mail; the shop is created only after the first payment, on looqstore.com/checkout
  if (billingEnabled(c.svc)) {
    if (!(await slugAvailable(c.svc, st.slug))) return backToSite(c, "address_taken", clear);
    const hash = await sha256Hex(randomToken(32));
    await c.svc.db.run(PURGE_SIGNUPS_SQL, ...purgeArgs(Math.floor(Date.now() / 1000)));
    await c.svc.db.run(REPLACE_SIGNUP_SQL, claims.email, Math.floor(Date.now() / 1000) - 90);
    try {
      await c.svc.db.run("INSERT INTO platform_signups (token_hash, slug, store_name, name, email, password_hash, created_at, expires_at) VALUES (?,?,?,?,?,'',?,?)",
        hash, st.slug, st.store, name, claims.email, new Date().toISOString(), Math.floor(Date.now() / 1000) + CHECKOUT_TTL);
    } catch { return backToSite(c, "address_taken", clear); }
    const checkout = await openCheckout(c.svc, hash, { googleSub: claims.sub });
    return redirect(`${siteUrl(c)}/checkout#${checkout}`, 302, { "set-cookie": clear, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  }
  let tenant;
  try { tenant = await createTenant(c.svc, st.slug, st.store, { source: { kind: "demo" } }); }
  catch { return backToSite(c, "address_taken", clear); }
  const owner = await createUser(c.svc, tenant.id, { email: claims.email, name, provider: "google", googleSub: claims.sub, role: "admin", verified: true });
  if (!owner) { await c.svc.db.run("DELETE FROM tenants WHERE id = ?", tenant.id); clearTenantCache(); return backToSite(c, "google_failed", clear); }
  await audit(c.svc, tenant.id, owner.id, "admin", "store_created", { via: "platform_google" });

  // the session must be set on the shop's own host: a short single-use token carries the sign-in there
  const token = await issueToken(c.svc, tenant.id, owner.id, "handoff", 120);
  const admin = appBase(c.svc, tenant, "admin", "");
  return redirect(`${admin}/api/auth/handoff?token=${encodeURIComponent(token)}`, 302, { "set-cookie": clear, "cache-control": "no-store" });
}
