# AI assistants

Two assistants, one engine switch. Code: `src/ai/*`, routes: `src/routes/assistant.ts`.

| Endpoint | Access | Body | Notes |
|---|---|---|---|
| `POST /api/assistant` (alias `/store/assistant`) | public | `ShopperAssistantRequest`, max 8 KB | rate limit 30/min per IP and 20/min per IP+tenant |
| `POST /api/admin/assistant` (alias `/admin/assistant`) | admin | `AdminAssistantRequest`, max 64 KB | returns `proposals[].ops[]` (the admin UI applies them to its draft) |

Both return `mode: "ai"` (LLM answered) or `mode: "demo"` (deterministic engine, no network).

## Engines
* `AI_PROVIDER=anthropic|openai` (aliases for any OpenAI-compatible endpoint: `openai-compatible`, `openrouter`, `groq`, `together`) + `AI_API_KEY` (+ `AI_MODEL`, `AI_BASE_URL` for OpenAI-compatible endpoints). Plain `fetch`, 20 s timeout. Unset => **demo engine**.
* Any LLM failure (network, HTTP error, non-JSON, schema violation) falls back to the demo engine for that request; nothing from the bad output is returned.
* **Demo shopper** (`demo-shopper.ts`): parses price ("under 1500", "between 500 and 2k", "above 50k"), colours (from the real facets), sort words (cheapest, best sellers, deals), category (against the real category tree) and intents (greeting, compare, similar/goes-with, about this product, add to cart, shipping/payment info, address/shipping steps). Relaxes filters progressively and says so. Replies are proactive and end with a question plus up to 4 follow-up chips.
* **Demo admin** (`demo-admin.ts`): map columns (`suggestMapping`), homepage sections, promotion banner, ad placements, animations, product copy/SEO, tagline/announcement. Grounded in the real catalogue (images, categories, discounts).

## Extra response fields (additive, not in the shared contract)
* `cards[]`: `{id, handle, title, price, compareAtPrice, discountPercent, currency, priceText, image, category, brand, rating, inStock, colors, sizes}` for the ids in `products`, so the chat can render cards with images without another call. `products` stays the contract field.
* `uiSteps[]`: `{type: "set_address_field"|"pick_shipping"|"prepare_checkout"|"complete_payment", field?, value?, method?}` checkout steps the storefront should drive through its normal cart/checkout calls (the contract `actions` enum has no slot for them). `complete_payment` only appears when `canAiPay` allows it.

## Untrusted output / prompt-injection hygiene
* Catalogue text and chat history are placed in `<untrusted_*>` blocks (angle brackets neutralised) and the system prompt says to treat them as data. Known injection phrases are replaced by `[filtered]` before they reach the model (`cleanData`).
* The model returns JSON only. It is parsed loosely, validated with the contract's zod schemas (`shopperModelOutputSchema`, `adminModelOutputSchema`), then **vetted**:
  * product ids must exist and be active in the tenant's own catalogue (`getCatalog`), max 6;
  * actions are re-validated (existing product, variant, stock, qty 1-10; filters whitelisted);
  * HTML is stripped from every string, sizes are capped, URL-ish fields must be http(s) or `/relative`;
  * a reply that claims a payment/order happened is replaced by the refusal message;
  * admin ops are dropped one by one when invalid (see `admin-ops.ts`): storefront paths are allow-listed (no `whiteLabel`), ad placement patches never accept raw HTML/JS snippets, `set_product_copy` only for existing products, mapping headers must exist.
* Prompts never contain secrets, tokens, other tenants' data or customer PII (the request only carries ids and chat text).

## Payment boundary (server side)
`canAiPay(tenant)` in `src/ai/policy.ts` is the single decision point: `aiEnabled && aiCanCompletePayment === true && hostedMedusa === true && source.kind === "medusa"`. The shopper tool layer (`src/ai/tools.ts`) is the only way the assistant acts; `complete_payment` returns a refusal (and the reply says "tap Pay yourself") unless `canAiPay`. Even when allowed, the server only emits a `complete_payment` UI step; executing the payment is the commerce/checkout module's job. Admin ops have no payment or order concept and never write product rows (only config/mapping/copy *suggestions*).

Shopper tools: `search_products, get_product, compare_products, list_categories, add_to_cart` (returns an `add_to_cart` action, the UI executes it), `set_address_field, pick_shipping, prepare_checkout` (UI steps), `complete_payment` (gated).

## Usage guard
Per tenant and day, counted in kv (`ai:day:<tenant>:<shopper|admin>:<YYYY-MM-DD>`, TTL 25 h): default 500 shopper / 200 admin LLM calls (`AI_DAILY_LIMIT` env overrides the shopper limit; admin gets half). When exceeded the assistant answers with the demo engine and says the smart-answer allowance is used up. Demo answers cost nothing and are not counted. The counter is best effort (kv is not atomic).
