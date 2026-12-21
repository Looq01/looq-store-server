/**
 * Client IP for rate limiting / abuse controls. Never trusts a header just because it is there:
 *  - Workers (the D1 binding exists): `CF-Connecting-IP` is set by Cloudflare and cannot be forged by the client.
 *  - Node: the TCP peer address (recorded by the Node entry with `setPeerIp`). `X-Forwarded-For` is only used when
 *    TRUST_PROXY=true, and then the entry that is TRUST_PROXY_HOPS (default 1) from the RIGHT is taken: the part the
 *    client controls is on the left, the part our own proxy appended is on the right.
 */
import type { Env } from "../env.js";
import { isTrue } from "../env.js";

const peers = new WeakMap<Request, string>();
export function setPeerIp(req: Request, ip: string): void { if (ip) peers.set(req, ip); }

const IP_LIKE = /^[0-9a-fA-F:.]{2,45}$/;
export function clientIp(req: Request, env: Env): string {
  if (env.DB) return validIp(req.headers.get("cf-connecting-ip")) ?? "unknown";
  if (isTrue(env.TRUST_PROXY)) {
    const parts = (req.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const hops = Math.max(1, Math.min(10, Math.floor(Number(env.TRUST_PROXY_HOPS)) || 1));
    const hit = validIp(parts.length >= hops ? parts[parts.length - hops] : null);
    if (hit) return hit;
  }
  return peers.get(req) ?? "unknown";
}
const validIp = (s: string | null | undefined): string | null => (s && IP_LIKE.test(s.trim()) ? s.trim() : null);
