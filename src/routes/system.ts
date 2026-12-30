/**
 * The platform owner's private dashboard. Not a shop account. One way in: an account in platform_owners, created from
 * the backend only (src/owner/accounts.ts), signing in with its own e-mail + password or with Google. There is no
 * separate admin password. Either route gives the same short-lived, signed, HttpOnly cookie scoped to /api/system on
 * the host it was made on. Read-only analytics across every shop, plus the public pricing/offer editor.
 */
import { z } from "zod";
import type { Router } from "../http/router.js";
import { adminKeyUsable, rateLimit } from "../http/router.js";
import { HttpError, forbidden } from "../http/errors.js";
import { json } from "../http/respond.js";
import { safeEqual } from "../crypto/index.js";
import { priceMinor } from "../billing/index.js";
import type { Services } from "../services.js";
import { getPricingConfig, publicPricing, setPricingConfig } from "../billing/pricing.js";
import { emailSchema } from "../auth/validate.js";
import { checkOwnerPassword, saveOwner } from "../owner/accounts.js";
import { ownerGoogleCallback, ownerGoogleStart } from "../owner/google.js";
import { stats } from "../owner/stats.js";
import { NO_STORE, TTL, issueOwnerSession, requireSystem, sameOrigin, sessionCookie, signingKey } from "../owner/session.js";

export function register(r: Router): void {
  /* Owner account sign-in: email + password for a row in platform_owners. */
  r.post("/api/system/owner/login", async (c) => {
    sameOrigin(c);
    signingKey(c.svc);
    await rateLimit(c.svc, "system-owner-ip", c.ip, 5, 900);
    await rateLimit(c.svc, "system-owner-all", "all", 20, 900);
    const b = await c.body(z.object({ email: emailSchema, password: z.string().min(1).max(200) }));
    const email = await checkOwnerPassword(c.svc, b.email, b.password);
    if (!email) throw new HttpError(401, "invalid_credentials", "That email and password don't match");
    return json({ ok: true }, 200, { ...NO_STORE, "set-cookie": sessionCookie(c, await issueOwnerSession(c.svc, email), TTL) });
  }, { noTenant: true, noCsrf: true, maxBody: 1024, rate: { limit: 10, windowSec: 900, name: "system-owner-login" } });

  /* Sign in with Google: only for a verified Google e-mail that is a platform owner. */
  r.get("/api/system/google/start", ownerGoogleStart, { noTenant: true, rate: { limit: 20, windowSec: 900, name: "system-google-start" } });
  r.get("/api/system/google/callback", ownerGoogleCallback, { noTenant: true, rate: { limit: 30, windowSec: 900, name: "system-google-callback" } });

  /* Create / reset an owner: backend only, with the setup key (ADMIN_KEY). Never reachable from the dashboard UI.
   * Usage (placeholders, nothing here is run for you): see the comment at the top of src/owner/accounts.ts. */
  r.post("/api/system/owners", async (c) => {
    await rateLimit(c.svc, "system-owners-ip", c.ip, 5, 900);
    const key = c.header("x-admin-key") ?? "";
    if (!adminKeyUsable(c.svc.env) || !safeEqual(key, c.svc.env.ADMIN_KEY!)) throw forbidden("admin_key_required", "The setup key is required");
    const b = await c.body(z.object({ email: emailSchema, password: z.string().min(12, "Use at least 12 characters").max(200).optional() }));
    const { created } = await saveOwner(c.svc, b.email, b.password ?? null);
    return json({ ok: true, email: b.email, created, password: !!b.password }, created ? 201 : 200, NO_STORE);
  }, { noTenant: true, noCsrf: true, maxBody: 1024, rate: { limit: 10, windowSec: 900, name: "system-owners" } });

  r.post("/api/system/logout", async (c) => {
    sameOrigin(c);
    return json({ ok: true }, 200, { ...NO_STORE, "set-cookie": sessionCookie(c, "", 0) });
  }, { noTenant: true, noCsrf: true, rate: { limit: 60, windowSec: 60, name: "system-logout" } });

  r.get("/api/system/me", async (c) => {
    const who = await requireSystem(c);
    return json({ ok: true, username: who.name, kind: who.kind }, 200, NO_STORE);
  }, { noTenant: true, rate: { limit: 120, windowSec: 60, name: "system-me" } });

  r.get("/api/system/pricing", async (c) => {
    await requireSystem(c);
    return json({ config: await getPricingConfig(c.svc), chargedInr: priceMinor(c.svc) / 100, preview: { IN: await publicPricing(c.svc, "IN"), US: await publicPricing(c.svc, "US"), GB: await publicPricing(c.svc, "GB") } }, 200, NO_STORE);
  }, { noTenant: true, rate: { limit: 60, windowSec: 60, name: "system-pricing" } });

  r.put("/api/system/pricing", async (c) => {
    sameOrigin(c);
    await requireSystem(c);
    const money = (max: number) => z.number().finite().min(0.5).max(max);
    const b = await c.body(z.object({
      priceUsd: money(100),
      compareAtUsd: money(500).nullable(),
      compareAtInr: z.number().int().min(1).max(50_000).nullable(),
      promo: z.object({
        active: z.boolean(),
        label: z.string().trim().max(60).transform((s) => s.replace(/[<>]/g, "")),
        endsAt: z.string().datetime().nullable(),
      }),
    }));
    if (b.compareAtUsd !== null && b.compareAtUsd <= b.priceUsd) throw new HttpError(422, "validation_failed", "The struck-through US price must be higher than the price");
    if (b.compareAtInr !== null && b.compareAtInr <= priceMinor(c.svc) / 100) throw new HttpError(422, "validation_failed", "The struck-through rupee price must be higher than what is charged");
    if (b.promo.active && !b.promo.label) throw new HttpError(422, "validation_failed", "Give the offer a label");
    await setPricingConfig(c.svc, b);
    return json({ ok: true, config: b }, 200, NO_STORE);
  }, { noTenant: true, noCsrf: true, maxBody: 2048, rate: { limit: 30, windowSec: 600, name: "system-pricing-save" } });

  r.get("/api/system/stats", async (c) => {
    await requireSystem(c);
    return json(await stats(c.svc, c.query("fresh") === "1"), 200, NO_STORE);
  }, { noTenant: true, rate: { limit: 60, windowSec: 60, name: "system-stats" } });
}


