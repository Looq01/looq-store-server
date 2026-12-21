/** Small pure helpers shared by the commerce module (normalisers, sanitisers, contrast, URL checks). Web-standard APIs only. */
import { cleanText } from "../auth/validate.js";

export const nowIso = () => new Date().toISOString();
export const normEmail = (s: string | undefined | null) => (s ?? "").trim().toLowerCase();
/** Digits only; a leading country code is dropped by keeping the last 10 digits when longer. */
export function normPhone(s: string | undefined | null): string {
  const d = (s ?? "").replace(/\D+/g, "");
  return d.length > 10 ? d.slice(-10) : d;
}
/** "1001", "#lq-1001", "LQ-1001" -> "LQ-1001". */
export function normOrderNumber(s: string): string {
  const t = s.trim().replace(/^#/, "").toUpperCase().replace(/\s+/g, "");
  return /^\d+$/.test(t) ? `LQ-${t}` : t;
}
export const clampInt = (v: unknown, min: number, max: number, def: number) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
export const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/* ------------------------------ text sanitising ------------------------------ */
/** Removes HTML tags/comments (script/style blocks with their content) and neutralises stray "<". Result is plain text/Markdown. */
export function stripHtml(s: string): string {
  let out = s.replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|iframe|object|embed|svg|math)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<\/?[a-zA-Z!?][^>]*>?/g, "");
  out = out.replace(/</g, "&lt;");
  return out;
}
const NAMED_ENT: Record<string, string> = { colon: ":", tab: "", newline: "", amp: "&", lpar: "(", rpar: ")", sol: "/" };
/** What a browser/markdown renderer would see as the URL: entities decoded, tabs/newlines removed (ignored inside a scheme), leading junk trimmed. */
export function normalizeUrlLike(v: string): string {
  const decoded = v
    .replace(/&#x([0-9a-f]{1,6});?/gi, (_m, h: string) => { const n = parseInt(h, 16); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; })
    .replace(/&#(\d{1,7});?/g, (_m, d: string) => { const n = Number(d); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; })
    .replace(/&([a-z]{2,8});/gi, (m, n: string) => NAMED_ENT[n.toLowerCase()] ?? m);
  // browsers drop tab/CR/LF anywhere in a URL and trim leading control characters and spaces
  return decoded.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]+/, "");
}
/** True for a value that would run code / load local data when used as a link or image target. */
export const isDangerousScheme = (v: string): boolean => /^(?:javascript|vbscript|data|file|blob):/i.test(normalizeUrlLike(v));
/** Markdown: strip HTML + dangerous link targets. Keeps newlines. */
export function sanitizeMarkdown(s: string): string {
  let out = stripHtml(s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ""));
  // inline links/images: judge the target the way a browser would see it (entity-encoded or tab-split schemes included)
  out = out.replace(/\]\(([^)\n]*)\)/g, (m, dest: string) => (isDangerousScheme(dest) ? "](#)" : m));
  out = out.replace(/^(\s*\[[^\]]+\]:)(.*)$/gm, (m, head: string, dest: string) => (isDangerousScheme(dest) ? "" : m));
  out = out.replace(/\]\(\s*(?:javascript|data|vbscript|file):[^)]*\)/gi, "](#)");
  out = out.replace(/^\s*\[[^\]]+\]:\s*(?:javascript|data|vbscript|file):.*$/gim, "");
  out = out.replace(/<\s*(?:javascript|data|vbscript):[^>]*>/gi, "");
  return out;
}
/** Single-line plain text field. */
export const plain = (s: string) => cleanText(stripHtml(s));

/* ------------------------------ URLs ------------------------------ */
export function isHttpsUrl(v: string, max = 600): boolean {
  if (v.length > max) return false;
  try { const u = new URL(v); return u.protocol === "https:" && !u.username && !u.password && u.hostname.includes("."); } catch { return false; }
}
export function isHttpUrl(v: string, max = 1000): boolean {
  if (v.length > max) return false;
  try { const u = new URL(v); return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && !!u.hostname; } catch { return false; }
}
/** Same-site path ("/p/privacy"), https URL, mailto: or tel:. */
export function isLinkTarget(v: string): boolean {
  if (v.length > 600) return false;
  if (v.startsWith("/")) return !v.startsWith("//") && !v.includes("\\") && !/[\u0000-\u001f\u007f]/.test(v);
  if (/^mailto:[^\s<>]+$/i.test(v) || /^tel:[+\d\s()\-]+$/i.test(v)) return true;
  return isHttpUrl(v);
}
/**
 * Conservative SVG screen. A logo is shown via <img> (no script), but a data: URL can also be opened top-level or used in <object>.
 * Rejects active content, event handlers (also after "/" or a quote, e.g. `<svg/onload=…>`), entity-obfuscated schemes and external references.
 */
export function isSafeSvg(svg: string): boolean {
  if (svg.includes("\0")) return false; // UTF-16 / NUL tricks
  if (/<\s*(script|foreignObject|iframe|object|embed|animate|set|handler|listener|audio|video|image|a|use)[\s/>]/i.test(svg)) return false;
  if (/<!ENTITY|<!DOCTYPE|<\?xml-stylesheet|@import|url\s*\(\s*["']?\s*(?!#)/i.test(svg)) return false;
  if (/[\s/"'`]on[a-z]+\s*=/i.test(svg)) return false;
  if (/&#|&colon;|&tab;|&newline;/i.test(svg)) return false;
  if (/(javascript|vbscript|data)\s*:/i.test(svg.replace(/xmlns(:\w+)?\s*=\s*"[^"]*"/gi, ""))) return false;
  if (/\bhref\s*=\s*["']?\s*(?!#)/i.test(svg)) return false;
  return true;
}
/** data:image/png|svg+xml;base64 only, size limited; SVGs must not carry active content. */
export function isSafeDataImage(v: string, maxChars = 60_000): boolean {
  if (v.length > maxChars) return false;
  const m = /^data:image\/(png|svg\+xml);base64,([A-Za-z0-9+/]+={0,2})$/.exec(v);
  if (!m) return false;
  if (m[1] === "svg+xml") {
    let svg = "";
    try { svg = atob(m[2]); } catch { return false; }
    if (!isSafeSvg(svg)) return false;
  } else {
    try { if (!atob(m[2].slice(0, 16)).startsWith("\x89PNG")) return false; } catch { return false; }
  }
  return true;
}

/* ------------------------------ colour ------------------------------ */
export function normHex(v: string): string | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].split("").map((x) => x + x).join("") : m[1];
  return `#${h.toLowerCase()}`;
}
const lin = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}
/** WCAG contrast ratio of white text on this colour. */
export const contrastOnWhite = (hex: string) => 1.05 / (luminance(hex) + 0.05);
export const MIN_ACCENT_CONTRAST = 4.5;
/** Darkens a colour until white text on it reaches the minimum contrast. */
export function darkenForWhiteText(hex: string): string {
  let n = parseInt(hex.slice(1), 16);
  let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  for (let i = 0; i < 40 && contrastOnWhite(`#${[r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("")}`) < MIN_ACCENT_CONTRAST; i++) {
    r = Math.floor(r * 0.92); g = Math.floor(g * 0.92); b = Math.floor(b * 0.92);
  }
  n = (r << 16) | (g << 8) | b;
  return `#${n.toString(16).padStart(6, "0")}`;
}
/** CSS colour a section style may use. */
export const isCssColour = (v: string) =>
  v === "" || /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v) || /^(rgba?|hsla?)\(\s*[\d.%\s,/-]+\)$/i.test(v) || /^var\(--[a-z0-9-]{1,40}\)$/i.test(v);

/* ------------------------------ objects ------------------------------ */
export const isPlain = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
/** Recursive merge; arrays and scalars in `patch` replace. `__proto__`-style keys are skipped. */
export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlain(base) || !isPlain(patch)) return (patch === undefined ? base : (patch as T));
  const out: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype" || v === undefined) continue;
    out[k] = isPlain(out[k]) && isPlain(v) ? deepMerge(out[k], v) : v;
  }
  return out as T;
}
