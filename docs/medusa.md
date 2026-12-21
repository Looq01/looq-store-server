# Medusa compatibility

**Matched version: Medusa v2.12.0** (Store API, publishable key header `x-publishable-api-key`), checked against the owner's own project at `medusa-store` and its Next.js storefront. Not run live from this repo.

| Capability | Status |
|---|---|
| Products, variants, options, prices (`calculated_price`), images, categories, collections, tags | read through the server (`src/sources/medusa.ts`) and a `/store/*` read mirror |
| Cart -> line items -> address -> shipping option -> payment collection/session -> complete -> order | done **in the browser** by the storefront Medusa adapter (`VITE_COMMERCE_BACKEND=medusa`), talking to Medusa directly |
| Server role for Medusa tenants | stores config, AI/MCP grounding, notifications; never touches Medusa money flows |
| Writes to Medusa admin API | none |
| AI completing payment | only when the tenant has `aiCanCompletePayment` **and** uses OUR hosted Medusa (`hostedMedusa`); enforced in `src/ai/policy.ts` |

Limits: first 5000 products, 60 s cache, redirects refused, host must be public https. Anything else in the Medusa admin (promotions, returns) is out of scope.
