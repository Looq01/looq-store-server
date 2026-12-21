/** Text hygiene for everything that crosses the Telegram boundary. User text is DATA, never instructions. */

/** Strips control characters (keeps \n and \t), bidi overrides and zero-width tricks; collapses runs of blank lines. */
export function cleanText(s: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const t = String(s).normalize("NFKC").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return t.length > max ? t.slice(0, max) : t;
}
export const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Escapes for Telegram HTML and caps the ESCAPED length (never cuts an entity in half). */
export function escapeAndCap(s: string, maxEscaped = 3800): string {
  let out = "";
  for (const ch of s) {
    const e = ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch;
    if (out.length + e.length > maxEscaped - 1) return out + "…";
    out += e;
  }
  return out;
}
export const money = (n: number, currency = "INR"): string => {
  const sym = currency === "INR" ? "₹" : `${currency} `;
  return `${sym}${Number.isFinite(n) ? Number(n.toFixed(2)).toLocaleString("en-IN") : "0"}`;
};
/** Short single-line preview used in messages (titles, error strings). */
export const oneLine = (s: string, max = 80): string => cleanText(s, max * 2).replace(/\s+/g, " ").slice(0, max);
