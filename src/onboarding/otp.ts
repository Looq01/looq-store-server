/**
 * E-mail one-time codes for the looqstore.com onboarding chat. Only a keyed hash of the code is stored (KV, 10 minutes),
 * never the code itself, and nothing is created until the code is right AND the address is still free.
 * The pay-first path then matches "Continue with Google": a verified sign-up row without a password, then checkout.
 */
import type { Ctx } from "../http/router.js";
import { rateLimit } from "../http/router.js";
import { HttpError, conflict, tooMany } from "../http/errors.js";
import { background } from "../services.js";
import { hmacHex, randomDigits, randomToken, safeEqual, sha256Hex } from "../crypto/index.js";
import { normalizeSlug, slugAvailable, suggestSlug } from "../tenancy/tenants.js";
import { billingEnabled } from "../billing/index.js";
import { CHECKOUT_TTL, HOLDS_SLUG_SQL, PURGE_SIGNUPS_SQL, REPLACE_SIGNUP_SQL, openCheckout, purgeArgs } from "../billing/signupCheckout.js";
import { sendMail } from "../mail/index.js";
import { otpMail } from "../mail/templates.js";

export const OTP_TTL = 600;
export const RESEND_AFTER = 60;
export const MAX_ATTEMPTS = 5;
interface Pending { h: string; storeName: string; slug: string; name: string; exp: number; sentAt: number; attempts: number }

const nowSec = () => Math.floor(Date.now() / 1000);
const secret = (c: Ctx) => {
  const s = c.svc.env.SESSION_SECRET;
  if (!s) throw new HttpError(503, "signup_unavailable", "Sign-up is paused for a moment. Please try again later.");
  return `${s}|onboard-otp`;
};
const kvKey = async (c: Ctx, email: string) => `ob:otp:${(await hmacHex(secret(c), `email|${email}`)).slice(0, 40)}`;
const codeHash = (c: Ctx, email: string, code: string) => hmacHex(secret(c), `code|${email}|${code}`);

export const maskEmail = (e: string) => e.replace(/^(.).*(@.*)$/, "$1***$2");

const pendingHolds = async (c: Ctx, slug: string) => !!(await c.svc.db.first(HOLDS_SLUG_SQL, slug, nowSec()));
const slugFree = async (c: Ctx, slug: string) => (await slugAvailable(c.svc, slug)) && !(await pendingHolds(c, slug));
async function suggestFree(c: Ctx, wanted: string): Promise<string> {
  for (let i = 0; i < 5; i++) { const s = await suggestSlug(c.svc, i ? `${wanted}-${i}` : wanted); if (!(await pendingHolds(c, s))) return s; }
  return suggestSlug(c.svc, `${wanted}-${Date.now().toString(36)}`);
}
const taken = async (c: Ctx, wanted: string) => conflict("subdomain_taken", "That address is taken or reserved", { suggestion: await suggestFree(c, wanted) });

/** POST /api/platform/onboard/start: validates, mails a code, stores its hash. */
export async function startOnboarding(c: Ctx, b: { storeName: string; subdomain: string; name: string; email: string }): Promise<{ ok: true; email: string; resendAfter: number }> {
  await c.svc.db.run(PURGE_SIGNUPS_SQL, ...purgeArgs(nowSec())).catch(() => {});
  const slug = normalizeSlug(b.subdomain);
  if (!(await slugFree(c, slug))) throw await taken(c, b.subdomain);

  const key = await kvKey(c, b.email);
  const prev = await c.svc.kv.get(key).then((v) => (v ? (JSON.parse(v) as Pending) : null), () => null);
  if (prev && nowSec() - prev.sentAt < RESEND_AFTER) throw tooMany(RESEND_AFTER - (nowSec() - prev.sentAt));
  // the same answer whether or not this e-mail already has a shop: nothing here looks at the users table
  await rateLimit(c.svc, "ob-start-email", key, 3, 3600);

  const code = randomDigits(6);
  const entry: Pending = { h: await codeHash(c, b.email, code), storeName: b.storeName, slug, name: b.name, exp: nowSec() + OTP_TTL, sentAt: nowSec(), attempts: 0 };
  await c.svc.kv.put(key, JSON.stringify(entry), OTP_TTL);
  background(c.svc, "onboard-otp-mail", sendMail(c.svc, { ...otpMail(b.email, code), fromName: "looq store" }));
  return { ok: true, email: maskEmail(b.email), resendAfter: RESEND_AFTER };
}

/** POST /api/platform/onboard/verify: right code => a verified sign-up row and a checkout link. */
export async function verifyOnboarding(c: Ctx, b: { email: string; code: string }): Promise<{ checkoutUrl: string; address: string }> {
  const key = await kvKey(c, b.email);
  const raw = await c.svc.kv.get(key);
  const gone = () => new HttpError(410, "code_expired", "This code has expired. Please request a new one.");
  if (!raw) throw gone();
  let p: Pending;
  try { p = JSON.parse(raw) as Pending; } catch { await c.svc.kv.delete(key); throw gone(); }
  if (p.exp <= nowSec() || p.attempts >= MAX_ATTEMPTS) { await c.svc.kv.delete(key); throw gone(); }

  if (!safeEqual(await codeHash(c, b.email, b.code), p.h)) {
    p.attempts += 1;
    if (p.attempts >= MAX_ATTEMPTS) { await c.svc.kv.delete(key); throw gone(); }
    await c.svc.kv.put(key, JSON.stringify(p), Math.max(1, p.exp - nowSec()));
    throw new HttpError(400, "invalid_code", "That code isn't right.", { attemptsLeft: MAX_ATTEMPTS - p.attempts });
  }
  await c.svc.kv.delete(key); // single use

  if (!billingEnabled(c.svc)) throw new HttpError(503, "signup_unavailable", "Sign-up is paused for a moment. Please try again later.");
  if (!(await slugFree(c, p.slug))) throw await taken(c, p.slug);
  const hash = await sha256Hex(randomToken(32));
  await c.svc.db.run(PURGE_SIGNUPS_SQL, ...purgeArgs(nowSec()));
  await c.svc.db.run(REPLACE_SIGNUP_SQL, b.email, nowSec() - 90);
  try {
    await c.svc.db.run("INSERT INTO platform_signups (token_hash, slug, store_name, name, email, password_hash, created_at, expires_at) VALUES (?,?,?,?,?,'',?,?)",
      hash, p.slug, p.storeName, p.name, b.email, new Date().toISOString(), nowSec() + CHECKOUT_TTL);
  } catch { throw await taken(c, p.slug); }
  const token = await openCheckout(c.svc, hash);
  const site = (c.svc.env.SITE_URL || "https://looqstore.com").replace(/\/+$/, "");
  return { checkoutUrl: `${site}/checkout#${token}`, address: c.svc.env.BASE_DOMAIN ? `${p.slug}.${c.svc.env.BASE_DOMAIN}` : p.slug };
}
