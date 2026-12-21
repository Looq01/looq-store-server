/** Shopping assistant contract: POST /api/assistant (also reachable as /store/assistant). Shared by storefront and the server. */
import type { ProductQuery } from "./types.js";

export type AssistantRole = "user" | "assistant";
export interface AssistantMessage { role: AssistantRole; content: string }

export type AssistantPage = "home" | "category" | "search" | "product" | "cart" | "wishlist" | "order" | "other";

/** Listing filters the assistant can read from / write to the storefront (same names as the catalogue query). */
export type AssistantFilters = Pick<ProductQuery, "q" | "category" | "collection" | "brand" | "color" | "size" | "tag" | "attrs" | "minPrice" | "maxPrice" | "minDiscount" | "minRating" | "inStock" | "sort">;

/** Only this leaves the browser besides the chat text: no names, addresses, emails or order data. */
export interface AssistantContext {
  page: AssistantPage;
  /** Product being viewed (product pages). */
  productId?: string;
  /** Active listing filters (category / search pages). */
  filters?: AssistantFilters;
  /** Product ids in the cart (ids only). */
  cartItemIds?: string[];
}

export interface AssistantRequest { messages: AssistantMessage[]; context: AssistantContext }

/** Actions are suggestions rendered as buttons; the shopper decides whether to run them. */
export type AssistantAction =
  | { type: "apply_filters"; payload: AssistantFilters }
  | { type: "open_product"; payload: { productId?: string; handle?: string } }
  | { type: "add_to_cart"; payload: { productId: string; variantId?: string; qty?: number } };

export interface AssistantResponse {
  reply: string;
  /** Product ids to show as cards (the storefront fetches them with GET /api/products?ids=). */
  products?: string[];
  actions?: AssistantAction[];
  /** Follow-up chips. */
  suggestions?: string[];
  /** "demo" = rule-based engine over the catalogue (no LLM configured). */
  mode: "ai" | "demo";
}

/* Names used by assistant.schemas.ts (zod) on the server. */
export type ChatMessage = AssistantMessage;
export type ShopperContext = AssistantContext;
export type ShopperRequest = AssistantRequest;
export type ShopperResponse = AssistantResponse;
export type ShopperAction = AssistantAction & { label?: string };
export type ShopperAssistantRequest = AssistantRequest;
export type ShopperAssistantResponse = AssistantResponse;

/* ---------------- admin assistant: POST /api/admin/assistant ---------------- */
/** Atomic change the admin UI can apply to the DRAFT of the open page. The assistant never writes anything itself. */
export type AdminOp =
  | { op: "set_mapping"; field: string; header: string | null }
  | { op: "keep_as_attribute"; header: string }
  | { op: "set_storefront"; path: string; value: unknown } // e.g. "hero.title", "accent", "layout.density"
  | { op: "add_home_section"; section: Record<string, any> }
  | { op: "update_home_section"; id: string; patch: Record<string, any> } // e.g. { style: { animation: "fade" } }
  | { op: "set_ads_placement"; id: string; patch: Record<string, any> }
  | { op: "create_creative"; creative: Record<string, any> }
  | { op: "set_product_copy"; productId: string; patch: { title?: string; shortDescription?: string; description?: string; seoTitle?: string; seoDescription?: string; tags?: string[] } }
  | { op: "note"; text: string };
export interface AdminProposal { id: string; title: string; ops: AdminOp[] }
export type AdminEntityType = "product" | "mapping" | "homepage" | "ads" | "storefront" | "order" | "promotion";
export interface AdminAssistantRequest {
  messages: AssistantMessage[];
  context: { page: string; entityType?: AdminEntityType; entity?: Record<string, any>; draft?: Record<string, any> };
}
export interface AdminAssistantResponse {
  reply: string;
  proposals?: AdminProposal[];
  suggestions?: string[];
  mode: "ai" | "demo";
}
