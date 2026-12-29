import type { Services } from "./services.js";
import { Router, Ctx, rateLimit, type RouteOpts } from "./http/router.js";
import { HttpError, forbidden, notFound } from "./http/errors.js";
import { errorResponse, json } from "./http/respond.js";
import { resolveTenant } from "./tenancy/tenants.js";
import { isTrue } from "./env.js";
import { assertShopVisible } from "./billing/index.js";
import { originAllowed as corsAllowed } from "./http/cors.js";
import { safeEqual, randomToken } from "./crypto/index.js";

import { register as health } from "./routes/health.js";
import { register as platform } from "./routes/platform.js";
import { register as onboarding } from "./routes/onboarding.js";
import { register as auth } from "./routes/auth.js";
import { register as catalog } from "./routes/catalog.js";
import { register as commerce } from "./routes/commerce.js";
import { register as storefront } from "./routes/storefront.js";
import { register as admin } from "./routes/admin.js";
import { register as mapping } from "./routes/mapping.js";
import { register as assistant } from "./routes/assistant.js";
import { register as telegram } from "./routes/telegram.js";
import { register as misc } from "./routes/misc.js";
import { register as googleSheets } from "./routes/googleSheets.js";
import { register as system } from "./routes/system.js";

export function buildRouter(): Router {
  const r = new Router();
  for (const reg of [health, platform, onboarding, auth, catalog, commerce, storefront, admin, mapping, assistant, telegram, misc, googleSheets, system]) reg(r);
  return r;
}
const router = buildRouter();

const ALLOW_HEADERS = "Content-Type, Authorization, X-CSRF-Token, X-Cart-Id, X-Order-Token, X-Auth-Mode, X-Admin-Key, X-Tenant, Idempotency-Key, If-None-Match, X-Relay-Key, X-MCP-Key, X-Actor";
const EXPOSE_HEADERS = "ETag, Retry-After, Content-Disposition, X-Request-Id";

const originAllowed = (svc: Services, origin: string): boolean => corsAllowed(svc.env, origin);
/** Responses that carry (or may carry) per-user data must never be stored by a shared cache or the browser. */
function mustNotCache(req: Request, res: Response, c?: Ctx): boolean {
  if (res.headers.has("cache-control") || res.status === 304) return false;
  if (!c) return true;
  if (res.status >= 400) return true;
  const access = c.opts.access ?? "public";
  return access !== "public" || !["GET", "HEAD"].includes(req.method) || res.headers.has("set-cookie") || c.setHeaders.length > 0;
}

function decorate(svc: Services, req: Request, res: Response, c?: Ctx, requestId = ""): Response {
  const h = new Headers(res.headers);
  const prod = svc.env.NODE_ENV !== "development";
  h.set("x-content-type-options", "nosniff");
  h.set("referrer-policy", "no-referrer");
  h.set("x-frame-options", "DENY");
  h.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  h.set("cross-origin-resource-policy", "cross-origin");
  if (!h.has("content-security-policy")) h.set("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
  if (prod) h.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  h.set("x-request-id", requestId);
  if (!/(^|,)\s*origin\s*(,|$)/i.test(h.get("vary") ?? "")) h.append("vary", "Origin"); // the answer depends on the Origin header (CORS): caches must key on it
  const origin = req.headers.get("origin");
  if (origin && originAllowed(svc, origin)) {
    h.set("access-control-allow-origin", origin);
    h.set("access-control-allow-credentials", "true");
    h.set("access-control-expose-headers", EXPOSE_HEADERS);
  }
  if (c) for (const [k, v] of c.setHeaders) h.append(k, v);
  if (mustNotCache(req, res, c)) { h.set("cache-control", "no-store"); h.set("pragma", "no-cache"); }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

export async function handle(req: Request, svc: Services): Promise<Response> {
  const requestId = randomToken(6);
  const url = new URL(req.url);
  if (req.method === "OPTIONS") {
    const origin = req.headers.get("origin");
    const h: Record<string, string> = { "access-control-max-age": "600", vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers" };
    if (origin && originAllowed(svc, origin)) {
      h["access-control-allow-origin"] = origin;
      h["access-control-allow-credentials"] = "true";
      h["access-control-allow-methods"] = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
      h["access-control-allow-headers"] = ALLOW_HEADERS;
    }
    return new Response(null, { status: 204, headers: h });
  }
  const m = router.match(req.method, url.pathname);
  if (m === null) return decorate(svc, req, errorResponse(notFound("route_not_found", "No such endpoint")), undefined, requestId);
  if (m === "method") return decorate(svc, req, errorResponse(new HttpError(405, "method_not_allowed", "Method not allowed")), undefined, requestId);
  const { route, params } = m;
  const opts: RouteOpts = route.opts;
  const c = new Ctx(req, svc, opts, requestId);
  c.params = params;
  try {
    // global + per-route rate limit (per IP)
    await rateLimit(svc, opts.rate?.name ?? "global", c.ip, opts.rate?.limit ?? 240, opts.rate?.windowSec ?? 60).catch((e) => { if (e instanceof HttpError) throw e; /* kv down: do not block browsing */ });
    if (!opts.noTenant) {
      const t = await resolveTenant(svc, req);
      if (!t) throw notFound("tenant_not_found", "No store lives at this address");
      c.tenant = t;
      // shoppers see nothing until the owner has paid; the owner's admin host, sign-in and webhooks still work
      const host = (req.headers.get("host") ?? url.host).toLowerCase();
      if ((opts.access ?? "public") === "public" && !/^\/(api\/(auth|admin|platform|payments\/razorpay\/verify)|webhooks)(\/|$)/.test(url.pathname)) {
        // on the admin host the owner (signed in) still sees their unpaid shop; anyone else gets the same gate as on the shop host
        const adminHost = host.split(".")[0].endsWith("-admin");
        // the admin's sign-in page needs the shop's name/branding before anyone is signed in
        const ownerHere = adminHost && (url.pathname === "/api/tenant/public" || (await c.requireAdmin().then(() => true, () => false)));
        if (!ownerHere) await assertShopVisible(svc, t);
      }
    }
    const access = opts.access ?? "public";
    if (access !== "public") {
      const p = access === "admin" ? await c.requireAdmin() : await c.requireUser();
      // CSRF: only for cookie-authenticated unsafe requests
      if (p.via === "cookie" && !opts.noCsrf && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
        const sent = req.headers.get("x-csrf-token") ?? "";
        if (!p.session || !sent || !safeEqual(sent, p.session.csrf)) throw forbidden("csrf_failed", "Missing or invalid CSRF token");
      }
    } else if (!["GET", "HEAD"].includes(req.method) && !opts.noCsrf && c.cookies["ls_session"] && !req.headers.get("authorization")) {
      // public unsafe route called with a session cookie present: still require CSRF (prevents cross-site checkout/cart abuse as a logged-in user)
      const origin = req.headers.get("origin");
      if (origin && !originAllowed(svc, origin) && !(c.tenant && sameSiteOrigin(origin, c))) throw forbidden("origin_not_allowed", "Cross-origin request blocked");
    }
    const res = await route.handler(c);
    return decorate(svc, req, res, c, requestId);
  } catch (e) {
    if (e instanceof HttpError) return decorate(svc, req, errorResponse(e), c, requestId);
    console.error(`[${requestId}] ${req.method} ${url.pathname}`, e instanceof Error ? e.stack ?? e.message : e);
    return decorate(svc, req, json({ error: { code: "internal_error", message: "Something went wrong", requestId } }, 500), c, requestId);
  }
}
function sameSiteOrigin(origin: string, c: Ctx): boolean {
  try { return new URL(origin).host === c.url.host; } catch { return false; }
}
export { isTrue };
