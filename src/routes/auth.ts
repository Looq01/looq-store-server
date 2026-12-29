import { z } from "zod";
import type { Ctx, Router } from "../http/router.js";
import { rateLimit } from "../http/router.js";
import { HttpError, badRequest, forbidden, notFound } from "../http/errors.js";
import { json, redirect } from "../http/respond.js";
import { background } from "../services.js";
import { dummyVerify, hashPassword, safeEqual, sha256Hex, verifyPassword } from "../crypto/index.js";
import { createSession, revokeAllSessions, revokeSession, SESSION_TTL_SECONDS } from "../auth/session.js";
import { serializeCookie } from "../http/cookies.js";
import { getAuthConfig, isGoogleConfigured } from "../auth/guard.js";
import { googleCallback, googleStart } from "../auth/google.js";
import { platformGoogleStart } from "../auth/platformGoogle.js";
import { emailSchema, MIN_PASSWORD, nameSchema, passwordSchema, phoneSchema, tokenSchema } from "../auth/validate.js";
import {
  appBase, appFor, linkOrigin, clearSessionCookies, cookieBase, consumeToken, createUser, findUserByEmail, findUserById, issueToken, nowSec, publicUser,
  setSessionCookies, type UserRow,
} from "../auth/users.js";
import { audit } from "../integrations/store.js";
import { alreadyRegisteredMail, passwordChangedMail, resetPasswordMail, verifyEmailMail } from "../mail/templates.js";
import { devOutbox, sendMail, type MailMessage } from "../mail/index.js";
import type { Tenant } from "../tenancy/tenants.js";
import type { AuthProviders } from "../contract/index.js";

const LOCK_AFTER = 5;
const LOCK_SECONDS = 15 * 60;
const VERIFY_TTL = 24 * 3600;
const RESET_TTL = 3600;
const NO_STORE = { "cache-control": "no-store" };
const ok = (data: unknown = { ok: true }, status = 200) => json(data, status, NO_STORE);

const lockedError = (secs: number) =>
  new HttpError(429, "locked", "Too many failed sign-in attempts. Try again later.", { retryAfterSeconds: secs }, { "Retry-After": String(secs) });
const invalidCredentials = () => new HttpError(401, "invalid_credentials", "Incorrect email or password");
const invalidToken = () => badRequest("invalid_token", "This link is invalid or has expired");

const emailHash = async (email: string) => (await sha256Hex(email)).slice(0, 24);
const linkFor = (c: Ctx, tenant: Tenant, role: string, path: string, token: string) =>
  `${appBase(c.svc, tenant, appFor(role, c.svc), "") || linkOrigin(c.svc, tenant.slug, c.url.origin)}${path}?token=${encodeURIComponent(token)}`;

/** Fire-and-forget so the response time doesn't reveal whether a mail was sent. */
function mailLater(c: Ctx, label: string, job: () => Promise<MailMessage | null>) {
  background(c.svc, label, (async () => { const m = await job(); if (m) await sendMail(c.svc, { fromName: c.tenant.name, ...m }); })());
}
const sendVerification = (c: Ctx, u: UserRow) =>
  mailLater(c, "verify-mail", async () => verifyEmailMail(c.tenant.name, u.email, u.name, linkFor(c, c.tenant, "customer", "/verify", await issueToken(c.svc, c.tenant.id, u.id, "verify", VERIFY_TTL))));
const sendReset = (c: Ctx, u: UserRow) =>
  mailLater(c, "reset-mail", async () => resetPasswordMail(c.tenant.name, u.email, linkFor(c, c.tenant, u.role, "/reset", await issueToken(c.svc, c.tenant.id, u.id, "reset", RESET_TTL))));

/** Rotates: drops whatever session was presented, then creates a fresh one. Cookie mode sets cookies; bearer mode returns the token. */
async function startSession(c: Ctx, u: UserRow) {
  const bearer = c.header("x-auth-mode")?.toLowerCase() === "bearer";
  const presented = c.header("authorization")?.toLowerCase().startsWith("bearer ") ? c.header("authorization")!.slice(7).trim() : c.cookies["ls_session"];
  if (presented) await revokeSession(c.svc, await sha256Hex(presented));
  const s = await createSession(c.svc, c.tenant.id, u.id);
  if (!bearer) setSessionCookies(c, s.token, s.csrf);
  return { user: publicUser(u), csrfToken: s.csrf, ...(bearer ? { accessToken: s.token } : {}) };
}

export function register(r: Router): void {
  r.get("/api/auth/providers", async (c) => {
    const cfg = await getAuthConfig(c.svc, c.tenant);
    const body: AuthProviders = {
      emailPassword: true,
      google: isGoogleConfigured(cfg) ? { enabled: true, clientId: cfg.google.clientId } : { enabled: false },
      allowSignups: cfg.allowSignups,
      requireEmailVerification: cfg.requireEmailVerification,
      passwordRules: { minLength: MIN_PASSWORD },
      backend: c.tenant.config.source.kind === "medusa" ? "medusa" : "looq",
    };
    return json(body, 200, { "cache-control": "public, max-age=30", vary: "Origin, X-Tenant" });
  });

  r.post("/api/auth/register", async (c) => {
    const body = await c.body(z.object({ name: nameSchema, email: emailSchema, password: passwordSchema }));
    const cfg = await getAuthConfig(c.svc, c.tenant);
    if (!cfg.allowSignups) throw forbidden("signups_disabled", "New sign-ups are turned off for this store");
    await rateLimit(c.svc, "auth-register-email", `${c.tenant.id}:${await emailHash(body.email)}`, 4, 3600); // stops mail-bombing one address through sign-up
    const passwordHash = await hashPassword(body.password); // always hash: same cost whether or not the account exists
    const existing = await findUserByEmail(c.svc, c.tenant.id, body.email);
    const generic = () => ok({ ok: true, verificationRequired: cfg.requireEmailVerification }, 201);
    if (existing) {
      if (!existing.email_verified && existing.password_hash && !existing.disabled) sendVerification(c, existing);
      else if (!existing.disabled) mailLater(c, "exists-mail", async () => alreadyRegisteredMail(c.tenant.name, existing.email, linkFor(c, c.tenant, existing.role, "/reset", await issueToken(c.svc, c.tenant.id, existing.id, "reset", RESET_TTL))));
      return generic();
    }
    const u = await createUser(c.svc, c.tenant.id, { email: body.email, name: body.name, passwordHash, verified: !cfg.requireEmailVerification });
    if (!u) return generic(); // lost a race with a parallel sign-up for the same email
    if (cfg.requireEmailVerification) sendVerification(c, u);
    return generic();
  }, { rate: { limit: 10, windowSec: 3600, name: "auth-register" } });

  r.post("/api/auth/verify", async (c) => {
    const { token } = await c.body(z.object({ token: tokenSchema }));
    const t = await consumeToken(c.svc, "verify", token, c.tenant.id);
    if (!t?.userId) throw invalidToken();
    await c.svc.db.run("UPDATE users SET email_verified = 1 WHERE tenant_id = ? AND id = ?", c.tenant.id, t.userId);
    return ok();
  }, { rate: { limit: 20, windowSec: 3600, name: "auth-verify" } });

  r.post("/api/auth/resend", async (c) => {
    const { email } = await c.body(z.object({ email: emailSchema }));
    await rateLimit(c.svc, "auth-resend-email", `${c.tenant.id}:${await emailHash(email)}`, 3, 3600);
    const u = await findUserByEmail(c.svc, c.tenant.id, email);
    if (u && !u.email_verified && !u.disabled && u.password_hash) sendVerification(c, u);
    return ok({ ok: true }, 202);
  }, { rate: { limit: 10, windowSec: 3600, name: "auth-resend" } });

  r.post("/api/auth/login", async (c) => {
    const body = await c.body(z.object({ email: emailSchema, password: z.string().min(1).max(200) }));
    const eh = await emailHash(body.email);
    await rateLimit(c.svc, "auth-login-ipemail", `${c.tenant.id}:${c.ip}:${eh}`, 10, LOCK_SECONDS);
    const cfg = await getAuthConfig(c.svc, c.tenant);
    const row = await findUserByEmail(c.svc, c.tenant.id, body.email);
    let good = false;
    if (row?.password_hash) good = await verifyPassword(body.password, row.password_hash);
    else await dummyVerify(body.password); // unknown email / passwordless (Google) account: same cost, no timing leak
    const now = nowSec();

    if (!row) {
      // unknown email: mimic the lockout via a kv counter so the response shape is the same as for real accounts
      const k = `lf:${c.tenant.id}:${eh}`;
      const n = Number((await c.svc.kv.get(k)) ?? 0) + 1;
      await c.svc.kv.put(k, String(n), LOCK_SECONDS);
      if (n >= LOCK_AFTER) throw lockedError(LOCK_SECONDS);
      throw invalidCredentials();
    }
    // the lock stops guessing, but must not let anyone lock the real owner out: a correct password from an address that
    // didn't make the failed guesses still signs in
    const ipFailKey = `lfip:${c.tenant.id}:${eh}:${c.ip}`;
    if (row.locked_until > now && (!good || Number((await c.svc.kv.get(ipFailKey)) ?? 0) >= LOCK_AFTER)) throw lockedError(row.locked_until - now);
    if (!good) {
      await c.svc.kv.put(ipFailKey, String(Number((await c.svc.kv.get(ipFailKey)) ?? 0) + 1), LOCK_SECONDS).catch(() => {});
      // one atomic statement: concurrent wrong guesses can't read the same count and slip under the lock threshold
      const f = await c.svc.db.first<{ failed_logins: number }>("UPDATE users SET failed_logins = failed_logins + 1 WHERE tenant_id = ? AND id = ? RETURNING failed_logins", c.tenant.id, row.id);
      if ((f?.failed_logins ?? 0) >= LOCK_AFTER) {
        await c.svc.db.run("UPDATE users SET failed_logins = 0, locked_until = ? WHERE tenant_id = ? AND id = ?", now + LOCK_SECONDS, c.tenant.id, row.id);
        throw lockedError(LOCK_SECONDS);
      }
      throw invalidCredentials();
    }
    // password is correct from here on
    if (row.disabled) throw forbidden("account_disabled", "This account has been disabled");
    if (!row.email_verified && cfg.requireEmailVerification) throw forbidden("email_not_verified", "Please confirm your email address first");
    if (row.failed_logins) await c.svc.db.run("UPDATE users SET failed_logins = 0, locked_until = 0 WHERE tenant_id = ? AND id = ?", c.tenant.id, row.id);
    return ok(await startSession(c, row));
  }, { rate: { limit: 30, windowSec: 300, name: "auth-login" } });

  r.post("/api/auth/logout", async (c) => {
    const p = await c.principal();
    if (p?.session) await revokeSession(c.svc, p.session.idHash);
    clearSessionCookies(c);
    return ok();
  }, { rate: { limit: 60, windowSec: 300, name: "auth-logout" } });

  r.post("/api/auth/logout-all", async (c) => {
    const p = await c.requireUser();
    await revokeAllSessions(c.svc, c.tenant.id, p.user.id);
    await audit(c.svc, c.tenant.id, `user:${p.user.id}`, "auth", "logout_all");
    clearSessionCookies(c);
    return ok();
  }, { access: "user", rate: { limit: 30, windowSec: 300, name: "auth-logout-all" } });

  r.get("/api/auth/me", async (c) => {
    const p = await c.principal();
    if (!p || p.via === "key" || !p.session) return ok({ user: null, csrfToken: "" });
    // keep the readable cookie in step with the session (the browser may have dropped it)
    if (p.via === "cookie" && c.cookies["ls_csrf"] !== p.session.csrf) c.addHeader("Set-Cookie", serializeCookie("ls_csrf", p.session.csrf, { ...cookieBase(c.svc), maxAge: SESSION_TTL_SECONDS }));
    const { disabled: _d, ...user } = p.user;
    return ok({ user, csrfToken: p.session.csrf });
  });

  r.patch("/api/auth/me", async (c) => {
    const p = await c.requireUser();
    const body = await c.body(z.object({ name: nameSchema.optional(), phone: phoneSchema.nullable().optional() }));
    const sets: string[] = [], vals: unknown[] = [];
    if (body.name !== undefined) { sets.push("name = ?"); vals.push(body.name); }
    if (body.phone !== undefined) { sets.push("phone = ?"); vals.push(body.phone || null); }
    if (sets.length) await c.svc.db.run(`UPDATE users SET ${sets.join(", ")} WHERE tenant_id = ? AND id = ?`, ...vals, c.tenant.id, p.user.id);
    const row = await findUserById(c.svc, c.tenant.id, p.user.id);
    if (!row) throw notFound("user_not_found", "Account not found");
    return ok({ user: publicUser(row) });
  }, { access: "user", rate: { limit: 30, windowSec: 300, name: "auth-profile" } });

  r.post("/api/auth/forgot", async (c) => {
    const { email } = await c.body(z.object({ email: emailSchema }));
    await rateLimit(c.svc, "auth-forgot-email", `${c.tenant.id}:${await emailHash(email)}`, 3, 3600);
    const u = await findUserByEmail(c.svc, c.tenant.id, email);
    if (u && !u.disabled) sendReset(c, u);
    return ok({ ok: true }, 202);
  }, { rate: { limit: 5, windowSec: 3600, name: "auth-forgot" } });

  r.post("/api/auth/reset", async (c) => {
    const body = await c.body(z.object({ token: tokenSchema, password: passwordSchema }));
    const t = await consumeToken(c.svc, "reset", body.token, c.tenant.id);
    if (!t?.userId) throw invalidToken();
    const u = await findUserById(c.svc, c.tenant.id, t.userId);
    if (!u || u.disabled) throw invalidToken();
    // owning the mailbox proves the email: also verifies it and clears any lockout
    await c.svc.db.run("UPDATE users SET password_hash = ?, email_verified = 1, failed_logins = 0, locked_until = 0 WHERE tenant_id = ? AND id = ?", await hashPassword(body.password), c.tenant.id, u.id);
    await revokeAllSessions(c.svc, c.tenant.id, u.id);
    mailLater(c, "pw-changed-mail", async () => passwordChangedMail(c.tenant.name, u.email));
    return ok();
  }, { rate: { limit: 10, windowSec: 3600, name: "auth-reset" } });

  r.post("/api/auth/change-password", async (c) => {
    const p = await c.requireUser();
    const body = await c.body(z.object({ currentPassword: z.string().max(200), newPassword: passwordSchema }));
    await rateLimit(c.svc, "auth-chpw-user", `${c.tenant.id}:${p.user.id}`, 10, LOCK_SECONDS);
    const u = await findUserById(c.svc, c.tenant.id, p.user.id);
    if (!u) throw notFound("user_not_found", "Account not found");
    if (u.password_hash) {
      if (!(await verifyPassword(body.currentPassword, u.password_hash))) throw new HttpError(403, "wrong_password", "Your current password is incorrect");
    } else await dummyVerify(body.currentPassword); // Google-only account setting a first password
    if (u.password_hash && safeEqual(body.currentPassword, body.newPassword)) throw new HttpError(422, "validation_failed", "Choose a different password", { fieldErrors: { newPassword: ["Choose a different password"] } });
    await c.svc.db.run("UPDATE users SET password_hash = ? WHERE tenant_id = ? AND id = ?", await hashPassword(body.newPassword), c.tenant.id, u.id);
    await revokeAllSessions(c.svc, c.tenant.id, u.id, p.session?.idHash);
    mailLater(c, "pw-changed-mail", async () => passwordChangedMail(c.tenant.name, u.email));
    return ok();
  }, { access: "user", rate: { limit: 20, windowSec: 300, name: "auth-chpw" } });

  r.get("/api/auth/google/start", googleStart, { rate: { limit: 30, windowSec: 300, name: "auth-google-start" } });
  r.get("/api/auth/google/callback", googleCallback, { noTenant: true, rate: { limit: 30, windowSec: 300, name: "auth-google-cb" } });
  r.get("/api/platform/google/start", platformGoogleStart, { noTenant: true, rate: { limit: 10, windowSec: 600, name: "platform-google-start" } });

  /** One-time sign-in hand-over from the API host to this shop's host (used right after a Google sign-up on looqstore.com). */
  r.get("/api/auth/handoff", async (c) => {
    const raw = c.query("token") ?? "";
    const tok = raw.length >= 20 && raw.length <= 200 ? await consumeToken(c.svc, "handoff", raw, c.tenant.id) : null;
    const admin = appBase(c.svc, c.tenant, "admin", "");
    if (!tok?.userId) return redirect(`${admin}/login?error=link_expired`, 302, { "cache-control": "no-store" });
    const user = await findUserById(c.svc, c.tenant.id, tok.userId);
    if (!user || user.disabled) return redirect(`${admin}/login?error=link_expired`, 302, { "cache-control": "no-store" });
    const old = c.cookies["ls_session"];
    if (old) await revokeSession(c.svc, await sha256Hex(old));
    const s = await createSession(c.svc, c.tenant.id, user.id);
    setSessionCookies(c, s.token, s.csrf);
    return redirect(`${admin}/?welcome=1&signin=google`, 302, { "cache-control": "no-store" });
  }, { rate: { limit: 20, windowSec: 300, name: "auth-handoff" } });

  /** Development-only mail inspection for smoke tests. 404 everywhere else; also needs the admin key. */
  r.get("/api/dev/outbox", async (c) => {
    const key = c.header("x-admin-key") ?? "";
    if (c.svc.env.NODE_ENV !== "development" || !c.svc.env.ADMIN_KEY || !safeEqual(key, c.svc.env.ADMIN_KEY)) throw notFound("route_not_found", "No such endpoint");
    const to = c.query("to")?.toLowerCase();
    return ok({ items: devOutbox().filter((m) => !to || m.to === to) });
  }, { noTenant: true, rate: { limit: 60, windowSec: 60, name: "dev-outbox" } });
}
