import { HttpError } from "./errors.js";

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}
export const noContent = (headers: Record<string, string> = {}) => new Response(null, { status: 204, headers });
export const redirect = (url: string, status = 302, headers: Record<string, string> = {}) => new Response(null, { status, headers: { location: url, ...headers } });
export const text = (body: string, status = 200, type = "text/plain; charset=utf-8", headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": type, ...headers } });

export function errorResponse(e: HttpError): Response {
  return json({ error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) } }, e.status, e.headers);
}

/** Cheap strong-ish ETag for JSON payloads (FNV-1a over the string). */
export function etagOf(body: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < body.length; i++) { h ^= body.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `W/"${(h >>> 0).toString(16)}-${body.length}"`;
}
/** JSON response with ETag + Cache-Control; honours If-None-Match (304). */
export function cachedJson(req: Request, data: unknown, cacheControl = "public, max-age=15, stale-while-revalidate=60"): Response {
  const body = JSON.stringify(data);
  const etag = etagOf(body);
  const headers = { etag, "cache-control": cacheControl, vary: "Accept-Encoding, Origin, X-Tenant" };
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}
