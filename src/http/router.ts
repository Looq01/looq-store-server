import { MemoryKv } from "../storage/kv.js";
import { bumpCounter } from "../storage/counters.js";
import type { ZodType } from "zod";
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import type { User } from "../contract/index.js";
import { HttpError, badRequest, forbidden, tooMany, unauthorized, unavailable } from "./errors.js";
import { parseCookies } from "./cookies.js";
import { loadSession, type SessionInfo } from "../auth/session.js";
import { safeEqual } from "../crypto/index.js";
import { MIN_ADMIN_KEY_LENGTH } from "../env.js";
import { clientIp } from "./peer.js";

export type Access = "public" | "user" | "admin";
export interface RouteOpts {
  access?: Access;
  /** Per-IP fixed window limit for this route. Default: 240 req/min for everything. */
  rate?: { limit: number; windowSec: number; name?: string };
  /** Max body bytes (default 64 KB). */
  maxBody?: number;
  /** Route does not need a tenant (platform-level endpoints, health). */
  noTenant?: boolean;
  /** Skip CSRF check even for cookie-authenticated unsafe methods (webhooks authenticate differently). */
  noCsrf?: boolean;
}

export interface Principal {
  user: User & { disabled?: boolean };
  /** "session" (cookie or bearer) or "key" (bootstrap ADMIN_KEY). */
  via: "cookie" | "bearer" | "key";
  session?: SessionInfo;
}

export class Ctx {
  params: Record<string, string> = {};
  tenant!: Tenant;
  readonly url: URL;
  readonly ip: string;
  readonly cookies: Record<string, string>;
  /** Headers to add to the final response (e.g. Set-Cookie). */
  readonly setHeaders: [string, string][] = [];
  private _principal: Principal | null | undefined;
  constructor(public req: Request, public svc: Services, public opts: RouteOpts, public requestId: string) {
    this.url = new URL(req.url);
    this.ip = clientIp(req, svc.env);
    this.cookies = parseCookies(req.headers.get("cookie"));
  }
  header(name: string): string | null { return this.req.headers.get(name); }
  query(name: string): string | undefined { return this.url.searchParams.get(name) ?? undefined; }
  addHeader(name: string, value: string) { this.setHeaders.push([name, value]); }

  async bytes(max = this.opts.maxBody ?? 64 * 1024): Promise<Uint8Array> {
    const declared = Number(this.req.headers.get("content-length") ?? 0);
    if (declared > max) throw new HttpError(413, "payload_too_large", `Body exceeds ${max} bytes`);
    if (!this.req.body) return new Uint8Array(0);
    const reader = this.req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) { await reader.cancel(); throw new HttpError(413, "payload_too_large", `Body exceeds ${max} bytes`); }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let o = 0;
    for (const ch of chunks) { out.set(ch, o); o += ch.length; }
    return out;
  }
  async text(max?: number): Promise<string> { return new TextDecoder().decode(await this.bytes(max)); }
  /** Parse + validate the JSON body with zod. 400 on malformed JSON, 422 on schema violations. */
  async body<T>(schema: ZodType<T>, max?: number): Promise<T> {
    let raw: unknown;
    const t = await this.text(max);
    try { raw = t ? JSON.parse(t) : {}; } catch { throw badRequest("invalid_json", "Request body must be valid JSON"); }
    return this.parse(schema, raw);
  }
  parse<T>(schema: ZodType<T>, raw: unknown): T {
    const r = schema.safeParse(raw);
    if (!r.success) throw new HttpError(422, "validation_failed", "Some fields are invalid", r.error.flatten());
    return r.data;
  }

  /** Resolves the caller. Throws 503 auth_unavailable when the auth store fails (never fail open). */
  async principal(): Promise<Principal | null> {
    if (this._principal !== undefined) return this._principal;
    let p: Principal | null = null;
    const bearer = this.req.headers.get("authorization");
    const cookieTok = this.cookies["ls_session"];
    const adminKey = this.req.headers.get("x-admin-key");
    try {
      const isBearer = !!bearer && bearer.toLowerCase().startsWith("bearer ");
      const token = isBearer ? bearer!.slice(7).trim() : cookieTok;
      if (token) {
        const s = await loadSession(this.svc, this.tenant.id, token);
        if (s) p = { user: s.user, via: isBearer ? "bearer" : "cookie", session: s };
      }
      if (!p && adminKey && adminKeyUsable(this.svc.env) && safeEqual(adminKey, this.svc.env.ADMIN_KEY!)) {
        p = { via: "key", user: { id: "admin-key", email: "", name: "Setup key", role: "admin", emailVerified: true, provider: "password", createdAt: "" } };
      }
    } catch (e) {
      console.error("[auth] store failure", e instanceof Error ? e.message : e);
      throw unavailable("auth_unavailable", "Sign-in is temporarily unavailable. Browsing still works; please try again shortly.");
    }
    this._principal = p;
    return p;
  }
  async requireUser(): Promise<Principal> {
    const p = await this.principal();
    if (!p || p.via === "key") throw unauthorized();
    return p;
  }
  async requireAdmin(): Promise<Principal> {
    const p = await this.principal();
    if (!p) throw unauthorized();
    if (p.user.role !== "admin" && p.user.role !== "staff") throw forbidden("not_admin", "This account has no admin access");
    return p;
  }
}

/** The setup key only works when it is long enough (outside development), so a weak key can't be brute-forced into a platform-wide credential. */
export function adminKeyUsable(env: { ADMIN_KEY?: string; NODE_ENV?: string }): boolean {
  return !!env.ADMIN_KEY && (env.NODE_ENV === "development" || env.ADMIN_KEY.length >= MIN_ADMIN_KEY_LENGTH);
}

export type Handler = (c: Ctx) => Promise<Response> | Response;
interface Route { method: string; re: RegExp; keys: string[]; handler: Handler; opts: RouteOpts }

export class Router {
  private routes: Route[] = [];
  add(method: string, path: string, handler: Handler, opts: RouteOpts = {}) {
    const keys: string[] = [];
    const re = new RegExp("^" + path.replace(/\/\*(\w*)/g, (_m, n) => { keys.push(n || "splat"); return "/(.*)"; }).replace(/:(\w+)/g, (_m, n) => { keys.push(n); return "([^/]+)"; }) + "/?$");
    this.routes.push({ method, re, keys, handler, opts });
  }
  get = (p: string, h: Handler, o?: RouteOpts) => this.add("GET", p, h, o);
  post = (p: string, h: Handler, o?: RouteOpts) => this.add("POST", p, h, o);
  put = (p: string, h: Handler, o?: RouteOpts) => this.add("PUT", p, h, o);
  patch = (p: string, h: Handler, o?: RouteOpts) => this.add("PATCH", p, h, o);
  del = (p: string, h: Handler, o?: RouteOpts) => this.add("DELETE", p, h, o);

  match(method: string, pathname: string): { route: Route; params: Record<string, string> } | "method" | null {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method && !(method === "HEAD" && r.method === "GET")) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => { try { params[k] = decodeURIComponent(m[i + 1]); } catch { params[k] = m[i + 1]; } });
      return { route: r, params };
    }
    return pathMatched ? "method" : null;
  }
}

/* Loose limits (browsing, catalogue, the global per-IP guard) count in this isolate's memory: no KV write per request,
 * which keeps busy shops inside the Workers KV free tier (1,000 writes a day). Strict limits (sign-in, sign-up, password
 * reset: limit <= STRICT_MAX) are rare and must hold across isolates, so they still count in KV. */
const STRICT_MAX = 30;
const localCounts = new MemoryKv();

/** Fixed-window per-key counter. Not atomic, which is fine for abuse protection. */
export async function rateLimit(svc: Services, name: string, key: string, limit: number, windowSec: number): Promise<void> {
  const bucket = Math.floor(Date.now() / 1000 / windowSec);
  const k = `rl:${name}:${key}:${bucket}`;
  const retry = () => windowSec - (Math.floor(Date.now() / 1000) % windowSec);
  if (limit <= STRICT_MAX) {
    // strict limits hold across isolates: one atomic D1 upsert (KV's 1,000 free writes a day ran out)
    if ((await bumpCounter(svc.db, k, windowSec * 2)) > limit) throw tooMany(retry());
    return;
  }
  const n = Number((await localCounts.get(k)) ?? 0) + 1;
  if (n > limit) throw tooMany(retry());
  await localCounts.put(k, String(n), windowSec * 2);
}
