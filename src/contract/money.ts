/** Money + text helpers shared by server and storefront. */

export const CURRENCY_LOCALE: Record<string, string> = { INR: "en-IN", USD: "en-US", EUR: "de-DE", GBP: "en-GB" };

export function formatMoney(amount: number, currency = "INR"): string {
  const n = Number.isFinite(amount) ? amount : 0;
  try {
    return new Intl.NumberFormat(CURRENCY_LOCALE[currency] ?? "en-IN", {
      style: "currency",
      currency,
      maximumFractionDigits: n % 1 === 0 ? 0 : 2,
    }).format(n);
  } catch {
    return `${currency} ${n.toFixed(2)}`;
  }
}

/** Round to 2 decimals without float drift. */
export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export function percentOff(price: number, compareAt?: number): number {
  if (!compareAt || compareAt <= price || price <= 0) return 0;
  return Math.round(((compareAt - price) / compareAt) * 100);
}

export const slugify = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

export const titleCase = (s: string): string => s.replace(/\b\w/g, (c) => c.toUpperCase());

/** Tolerant number parse: "₹1,299.50" -> 1299.5; empty/invalid -> fallback. */
export function parseMoney(v: unknown, fallback = 0): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : fallback;
  const raw = String(v ?? "").trim();
  if (raw === "") return fallback;
  const n = Number(raw.replace(/[^\d.\-]/g, ""));
  return Number.isFinite(n) ? n : fallback;
}
