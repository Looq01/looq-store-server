import { z } from "zod";

/** Runtime validation for assistant traffic (server) and LLM JSON output. Import from "@looq-store/shared/schemas". */
const role = z.enum(["user", "assistant"]);
export const chatMessageSchema = z.object({ role, content: z.string().max(2000) });

export const shopperRequestSchema = z.object({
  messages: z.array(chatMessageSchema).min(1).max(20),
  context: z.object({
    page: z.string().max(200),
    productId: z.string().max(120).optional(),
    filters: z.record(z.any()).optional(),
    cartItemIds: z.array(z.string().max(120)).max(50).optional(),
  }),
});

export const shopperActionSchema = z.object({
  type: z.enum(["apply_filters", "open_product", "add_to_cart"]),
  payload: z.record(z.any()),
  label: z.string().max(80).optional(),
});
/** What the LLM must return (products are verified against the catalogue afterwards). */
export const shopperModelOutputSchema = z.object({
  reply: z.string().min(1).max(1500),
  products: z.array(z.string().max(120)).max(12).optional(),
  actions: z.array(shopperActionSchema).max(4).optional(),
  suggestions: z.array(z.string().max(80)).max(4).optional(),
});

const opSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("set_mapping"), field: z.string().max(60), header: z.string().max(200).nullable() }),
  z.object({ op: z.literal("keep_as_attribute"), header: z.string().max(200) }),
  z.object({ op: z.literal("set_storefront"), path: z.string().max(80), value: z.unknown() }),
  z.object({ op: z.literal("add_home_section"), section: z.record(z.any()) }),
  z.object({ op: z.literal("update_home_section"), id: z.string().max(80), patch: z.record(z.any()) }),
  z.object({ op: z.literal("set_ads_placement"), id: z.string().max(60), patch: z.record(z.any()) }),
  z.object({ op: z.literal("create_creative"), creative: z.record(z.any()) }),
  z.object({
    op: z.literal("set_product_copy"),
    productId: z.string().max(120),
    patch: z.object({
      title: z.string().max(200).optional(),
      shortDescription: z.string().max(400).optional(),
      description: z.string().max(5000).optional(),
      seoTitle: z.string().max(120).optional(),
      seoDescription: z.string().max(300).optional(),
      tags: z.array(z.string().max(40)).max(20).optional(),
    }),
  }),
  z.object({ op: z.literal("note"), text: z.string().max(500) }),
]);

export const adminRequestSchema = z.object({
  messages: z.array(chatMessageSchema).min(1).max(20),
  context: z.object({
    page: z.string().max(200),
    entityType: z.enum(["product", "mapping", "homepage", "ads", "storefront", "order", "promotion"]).optional(),
    entity: z.record(z.any()).optional(),
    draft: z.record(z.any()).optional(),
  }),
});
export const adminModelOutputSchema = z.object({
  reply: z.string().min(1).max(2000),
  proposals: z.array(z.object({ id: z.string().max(60), title: z.string().max(120), ops: z.array(opSchema).max(20) })).max(5).optional(),
  suggestions: z.array(z.string().max(80)).max(4).optional(),
});
