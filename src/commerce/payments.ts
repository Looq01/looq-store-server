/** Payments: mock card, Razorpay (order create + signature checks via Web Crypto) and the "AI may never pay" guard. Never logs/stores card numbers. */
import { z } from "zod";
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import type { Ctx } from "../http/router.js";
import { unavailable } from "../http/errors.js";
import { hmacHex, randomToken, safeEqual } from "../crypto/index.js";

/* ------------------------------ AI payment guard ------------------------------ */
/**
 * The assistant may complete a payment ONLY when the tenant opted in AND runs on OUR hosted Medusa. Default false.
 * (Mirrors /api/tenant/public.aiCanCompletePayment.)
 */
export function assertAiMayPay(tenant: Tenant): boolean {
  const cfg = tenant.config;
  return cfg.aiCanCompletePayment === true && cfg.hostedMedusa === true && cfg.source.kind === "medusa";
}
/** True when the request says it comes from the AI assistant (header `X-Actor: ai` or body.actor === "ai"). */
export function isAiActor(c: Ctx, bodyActor?: unknown): boolean {
  return (c.header("x-actor") ?? "").trim().toLowerCase() === "ai" || (typeof bodyActor === "string" && bodyActor.trim().toLowerCase() === "ai");
}

/* ------------------------------ mock card ------------------------------ */
export const DECLINED_TEST_CARD = "4000000000000002";
export const CardSchema = z.object({
  number: z.string().max(32, "Enter a valid card number").transform((s) => s.replace(/[\s-]/g, "")).pipe(z.string().regex(/^\d{16}$/, "Card number must be 16 digits")),
  name: z.string().trim().min(1, "Enter the name on the card").max(80, "Name is too long"),
  expiry: z.string().trim().regex(/^(0[1-9]|1[0-2])\s*\/\s*(\d{2}|\d{4})$/, "Use MM/YY"),
  cvc: z.string().trim().regex(/^\d{3,4}$/, "CVC must be 3 or 4 digits"),
});
export type Card = z.infer<typeof CardSchema>;

function expired(expiry: string): boolean {
  const [mm, yy] = expiry.split("/").map((x) => x.trim());
  const year = yy.length === 2 ? 2000 + Number(yy) : Number(yy);
  const now = new Date();
  const endOfMonth = new Date(Date.UTC(year, Number(mm), 1)).getTime(); // first instant after the expiry month
  return endOfMonth <= now.getTime();
}
export type ChargeResult = { ok: true; ref: string; last4: string } | { ok: false; code: "card_declined" | "card_expired"; message: string };
/** Test gateway: any 16-digit number succeeds except 4000000000000002 (declined). Only last4 leaves this function. */
export function chargeMock(card: Card): ChargeResult {
  if (expired(card.expiry)) return { ok: false, code: "card_expired", message: "This card has expired." };
  if (card.number === DECLINED_TEST_CARD) return { ok: false, code: "card_declined", message: "Your card was declined." };
  return { ok: true, ref: `mock_${randomToken(9)}`, last4: card.number.slice(-4) };
}

/* ------------------------------ Razorpay ------------------------------ */
export const razorpayConfigured = (svc: Services) => !!(svc.env.RAZORPAY_KEY_ID && svc.env.RAZORPAY_KEY_SECRET);
/** Webhook secret is a separate secret in the Razorpay dashboard. */
export const razorpayWebhookSecret = (svc: Services): string | undefined => (svc.env as { RAZORPAY_WEBHOOK_SECRET?: string }).RAZORPAY_WEBHOOK_SECRET || undefined;

export interface RazorpayOrder { id: string; amount: number; currency: string }
/** `creds` = the store owner's own Razorpay keys (order modes); without it the platform keys are used. */
export async function createRazorpayOrder(svc: Services, o: { amountMinor: number; currency: string; receipt: string; notes?: Record<string, string>; creds?: { keyId: string; keySecret: string } }): Promise<RazorpayOrder> {
  const keyId = o.creds?.keyId ?? svc.env.RAZORPAY_KEY_ID, keySecret = o.creds?.keySecret ?? svc.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) throw unavailable("payment_not_configured", "Razorpay is not configured for this store");
  let res: Response;
  try {
    res = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`${keyId}:${keySecret}`)}`, "content-type": "application/json" },
      body: JSON.stringify({ amount: o.amountMinor, currency: o.currency, receipt: o.receipt, notes: o.notes ?? {} }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch { throw unavailable("payment_gateway_unavailable", "The payment provider is not reachable right now. Please try again."); }
  if (!res.ok) throw unavailable("payment_gateway_unavailable", "The payment provider rejected the request. Please try again or pick another payment method.");
  const j = (await res.json().catch(() => null)) as RazorpayOrder | null;
  if (!j?.id) throw unavailable("payment_gateway_unavailable", "The payment provider returned an unexpected answer.");
  return j;
}
/** Checkout callback signature: HMAC_SHA256(key_secret, `${order_id}|${payment_id}`) as hex. */
export async function verifyRazorpayPayment(svc: Services, rzpOrderId: string, paymentId: string, signature: string): Promise<boolean> {
  if (!razorpayConfigured(svc)) throw unavailable("payment_not_configured", "Razorpay is not configured for this store");
  const expected = await hmacHex(svc.env.RAZORPAY_KEY_SECRET!, `${rzpOrderId}|${paymentId}`);
  return safeEqual(expected, signature.trim().toLowerCase());
}
/** Webhook signature: HMAC_SHA256(webhook_secret, rawBody) as hex in `X-Razorpay-Signature`. */
export async function verifyRazorpayWebhook(secret: string, rawBody: string, signature: string): Promise<boolean> {
  return safeEqual(await hmacHex(secret, rawBody), signature.trim().toLowerCase());
}
