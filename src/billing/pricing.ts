/**
 * What looqstore.com shows on its pricing card, per visitor country. The standard price is set in US dollars; India sees
 * the rupee amount Razorpay actually charges. An optional seasonal offer adds a struck-through "regular" price and a
 * label until its end date. Display only: the amount charged is always the billing plan's (BILLING_PRICE_PAISE).
 */
import type { Services } from "../services.js";
import { priceMinor } from "./index.js";

export interface PricingConfig {
  priceUsd: number;              // the standard monthly price outside India, shown converted to the visitor's currency
  compareAtUsd: number | null;   // struck-through regular price during an offer (outside India)
  compareAtInr: number | null;   // struck-through regular price during an offer (India)
  promo: { active: boolean; label: string; endsAt: string | null };
}
export const DEFAULT_PRICING: PricingConfig = {
  priceUsd: 2.39, compareAtUsd: 5.99, compareAtInr: 499,
  promo: { active: true, label: "Christmas & New Year offer", endsAt: "2027-01-05T18:29:59.000Z" },
};
const KEY = "pricing:v1";

export async function getPricingConfig(svc: Services): Promise<PricingConfig> {
  const row = await svc.db.first<{ value: string }>("SELECT value FROM billing_meta WHERE key = ?", KEY).catch(() => null);
  if (!row) return DEFAULT_PRICING;
  try { return { ...DEFAULT_PRICING, ...JSON.parse(row.value) }; } catch { return DEFAULT_PRICING; }
}
export async function setPricingConfig(svc: Services, cfg: PricingConfig): Promise<void> {
  await svc.db.run("INSERT INTO billing_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", KEY, JSON.stringify(cfg));
}

const EUR = new Set("AT BE CY DE EE ES FI FR GR HR IE IT LT LU LV MT NL PT SI SK".split(" "));
const BY_COUNTRY: Record<string, string> = { US: "USD", GB: "GBP", AE: "AED", SG: "SGD", AU: "AUD", CA: "CAD", NZ: "NZD", SA: "SAR", MY: "MYR", NP: "NPR", BD: "BDT", LK: "LKR" };
const SYMBOL: Record<string, string> = { USD: "$", EUR: "€", GBP: "£", AED: "AED ", SGD: "S$", AUD: "A$", CAD: "C$", NZD: "NZ$", SAR: "SAR ", MYR: "RM", NPR: "Rs ", BDT: "৳", LKR: "Rs ", INR: "₹" };
// used when the live rate source can't be reached (US dollar = 1)
const FALLBACK_RATES: Record<string, number> = { USD: 1, EUR: 0.92, GBP: 0.79, AED: 3.67, SGD: 1.35, AUD: 1.52, CAD: 1.37, NZD: 1.66, SAR: 3.75, MYR: 4.5, NPR: 134, BDT: 120, LKR: 300 };

/** Daily US-dollar rates from a free, keyless source; one KV write a day at most. */
let memo: { at: number; r: Record<string, number> } | null = null; // per isolate: most requests never touch storage
async function rates(svc: Services): Promise<Record<string, number>> {
  if (memo && Date.now() - memo.at < 3_600_000) return memo.r;
  const cached = await svc.kv.get("fx:usd").catch(() => null);
  if (cached) { try { const r = JSON.parse(cached); memo = { at: Date.now(), r }; return r; } catch { /* refetch */ } }
  try {
    const r = await fetch("https://open.er-api.com/v6/latest/USD", { signal: AbortSignal.timeout(4000) });
    const j = await r.json() as { result?: string; rates?: Record<string, number> };
    if (j.result === "success" && j.rates) {
      const pick = Object.fromEntries(Object.keys(FALLBACK_RATES).map((c) => [c, Number(j.rates![c]) || FALLBACK_RATES[c]]));
      await svc.kv.put("fx:usd", JSON.stringify(pick), 86400).catch(() => {});
      memo = { at: Date.now(), r: pick };
      return pick;
    }
  } catch { /* fall back */ }
  return FALLBACK_RATES;
}

const nice = (v: number, currency: string) => {
  if (["NPR", "BDT", "LKR"].includes(currency)) return Math.round(v); // whole units
  return Math.max(0.5, Math.round(v * 100) / 100);
};

export interface PublicPricing {
  country: string; currency: string; symbol: string; price: number; compareAt: number | null;
  period: "month"; taxNote: string; chargedNote: string | null;
  offer: { label: string; endsAt: string | null } | null;
}

export async function publicPricing(svc: Services, country: string): Promise<PublicPricing> {
  const cfg = await getPricingConfig(svc);
  const live = cfg.promo.active && (!cfg.promo.endsAt || Date.parse(cfg.promo.endsAt) > Date.now());
  const offer = live ? { label: cfg.promo.label, endsAt: cfg.promo.endsAt } : null;
  const inr = priceMinor(svc) / 100;
  const cc = (country || "XX").toUpperCase();
  if (cc === "IN") {
    return { country: cc, currency: "INR", symbol: "₹", price: inr, compareAt: live && cfg.compareAtInr && cfg.compareAtInr > inr ? cfg.compareAtInr : null,
      period: "month", taxNote: "+ GST", chargedNote: null, offer };
  }
  const currency = EUR.has(cc) ? "EUR" : BY_COUNTRY[cc] ?? "USD";
  const rate = (await rates(svc))[currency] ?? 1;
  return {
    country: cc, currency, symbol: SYMBOL[currency] ?? `${currency} `,
    price: nice(cfg.priceUsd * rate, currency),
    compareAt: live && cfg.compareAtUsd && cfg.compareAtUsd > cfg.priceUsd ? nice(cfg.compareAtUsd * rate, currency) : null,
    period: "month", taxNote: "+ local taxes where they apply",
    chargedNote: `Charged as ₹${inr} a month; your bank converts it.`, offer,
  };
}
