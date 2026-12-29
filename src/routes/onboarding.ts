/**
 * Server side of the "Create my shop" helper on looqstore.com. Three public, tenant-less, no-store JSON endpoints:
 *   POST /api/platform/onboard/start   store name + address + name + e-mail  -> mails a 6-digit code (202)
 *   POST /api/platform/onboard/verify  e-mail + code                         -> { checkoutUrl, address }
 *   POST /api/platform/onboard/chat    last messages                         -> { reply, suggestions, mode }
 * No password ever passes through here (the owner signs in via the post-payment link and can set one with Forgot password).
 */
import { z } from "zod";
import type { Ctx, Router } from "../http/router.js";
import { HttpError, notFound } from "../http/errors.js";
import { json } from "../http/respond.js";
import { isTrue } from "../env.js";
import { billingEnabled } from "../billing/index.js";
import { cleanText, emailSchema, nameSchema } from "../auth/validate.js";
import { startOnboarding, verifyOnboarding } from "../onboarding/otp.js";
import { MAX_HISTORY, chatReply, ipDailyLimit, ipMinuteLimit } from "../onboarding/chat.js";

const NO_STORE = { "cache-control": "no-store" };
const ok = (data: unknown, status = 200) => json(data, status, NO_STORE);

export function register(r: Router): void {
  const signupOn = (c: Ctx) => { if (!isTrue(c.svc.env.PLATFORM_SIGNUP)) throw notFound("route_not_found", "No such endpoint"); };
  const mailerReady = (c: Ctx) => (c.svc.env.MAILER ?? "console").toLowerCase() !== "console" || c.svc.env.NODE_ENV === "development";

  r.post("/api/platform/onboard/start", async (c) => {
    signupOn(c);
    if (!mailerReady(c) || !billingEnabled(c.svc)) throw new HttpError(503, "signup_unavailable", "Sign-up is paused for a moment. Please try again later.");
    const body = await c.body(z.object({
      storeName: z.string().max(200).transform(cleanText).pipe(z.string().min(2).max(60)),
      subdomain: z.string().min(1).max(80),
      name: nameSchema,
      email: emailSchema,
    }));
    return ok(await startOnboarding(c, body), 202);
  }, { noTenant: true, rate: { limit: 10, windowSec: 3600, name: "ob-start-ip" }, maxBody: 4 * 1024 });

  r.post("/api/platform/onboard/verify", async (c) => {
    signupOn(c);
    const body = await c.body(z.object({ email: emailSchema, code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code") }));
    return ok(await verifyOnboarding(c, body));
  }, { noTenant: true, rate: { limit: 20, windowSec: 600, name: "ob-verify-ip" }, maxBody: 2 * 1024 });

  r.post("/api/platform/onboard/chat", async (c) => {
    const body = await c.body(z.object({
      // a rolling window: the widget sends what it has, only the last MAX_HISTORY are used (older ones are dropped, never an error)
      messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(1000) })).min(1).max(100),
      page: z.string().max(100).optional(),
    }));
    await ipMinuteLimit(c.svc, c.ip, 20);
    await ipDailyLimit(c.svc, c.ip);
    const country = c.req.headers.get("cf-ipcountry") || (c.req as unknown as { cf?: { country?: string } }).cf?.country || "";
    const messages = body.messages.slice(-MAX_HISTORY).map((m) => ({ role: m.role, content: cleanText(m.content) })).filter((m) => m.content);
    if (!messages.length) throw new HttpError(422, "validation_failed", "Say something first");
    return ok(await chatReply(c.svc, messages, { country, page: body.page }));
  }, { noTenant: true, maxBody: 40 * 1024 });
}
