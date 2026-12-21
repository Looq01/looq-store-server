/** The payment boundary. ONE function decides whether an AI agent may complete a payment. Everything else refuses. */
import type { Tenant } from "../tenancy/tenants.js";

/**
 * The assistant may finish a payment only when ALL hold:
 *  - the tenant has the assistant enabled,
 *  - the tenant explicitly opted in (`aiCanCompletePayment === true`; default false),
 *  - the catalogue/checkout runs on OUR hosted Medusa (source kind "medusa" AND `hostedMedusa === true`).
 * Sheet/Excel/CSV/demo tenants can never allow it, even if the flag is set by mistake.
 */
export function canAiPay(tenant: Tenant): boolean {
  const c = tenant.config;
  return c.aiEnabled !== false && c.aiCanCompletePayment === true && c.hostedMedusa === true && c.source?.kind === "medusa";
}

export const PAYMENT_REFUSAL_MESSAGE =
  "I can get everything ready for you (items, address and shipping), but I can't make the payment myself. Please review your order and tap Pay at checkout to finish securely.";

/** Tools that exist in the shopper tool layer. `complete_payment` is listed so it is refused explicitly, never silently ignored. */
export const SHOPPER_TOOL_NAMES = [
  "search_products", "get_product", "compare_products", "list_categories",
  "add_to_cart", "set_address_field", "pick_shipping", "prepare_checkout", "complete_payment",
] as const;
export type ShopperToolName = (typeof SHOPPER_TOOL_NAMES)[number];
