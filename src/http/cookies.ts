export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k) { try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore */ } }
  }
  return out;
}
export interface CookieOpts { maxAge?: number; httpOnly?: boolean; secure?: boolean; sameSite?: "Lax" | "None" | "Strict"; path?: string }
export function serializeCookie(name: string, value: string, o: CookieOpts = {}): string {
  let s = `${name}=${encodeURIComponent(value)}; Path=${o.path ?? "/"}`;
  if (o.maxAge != null) s += `; Max-Age=${Math.floor(o.maxAge)}`;
  if (o.httpOnly) s += "; HttpOnly";
  if (o.secure) s += "; Secure";
  s += `; SameSite=${o.sameSite ?? "Lax"}`;
  return s;
}
