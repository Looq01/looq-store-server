# MCP stub (`POST /mcp`)

**Status: stub.** A minimal MCP server (JSON-RPC 2.0 over streamable-HTTP style POST) so other agents can browse a store's catalogue and prepare a cart. It is not a complete MCP implementation: no sessions, no SSE stream (`GET /mcp` is 405), no resources/prompts, no notifications from server to client.

Future direction: other agents buy from and sell to stores through MCP; Google-Sheet stores get it as a paid add-on. Payment, if ever added, must go through the same `canAiPay` policy (`src/ai/policy.ts`) and the hosted checkout. **There is deliberately no payment or order tool.**

## Access
* Entitlement: tenant config `mcpEnabled` (default `false`). When off, every call returns `403 {"error":{"code":"mcp_disabled", ...}}` explaining that MCP is a paid add-on / included with hosted Medusa.
* Auth: per-tenant API key in `X-MCP-Key` (or `Authorization: Bearer`). Keys are created by an admin: `POST /api/admin/mcp/keys {label}` (shown once, stored as a tenant-scoped SHA-256 hash in the `mcp:keys` doc, max 10), listed with `GET /api/admin/mcp/keys`, revoked with `DELETE /api/admin/mcp/keys/:id`. Missing/invalid key: 401. Rate limit: 240/min per IP and 120/min per key.
* Tenant = normal tenant resolution (Host subdomain, or `X-Tenant` in dev). A key only works for the tenant that issued it.

## Methods
`initialize`, `ping`, `tools/list`, `tools/call`; notifications get `202`. Batches (max 10) are accepted.

## Tools (all read-only or stateless)
| Tool | What it does |
|---|---|
| `search_products {q?, category?, color?, minPrice?, maxPrice?, inStock?, sort?, limit?}` | grounded catalogue search (active products only) |
| `get_product {id}` | one product with variants, price, stock |
| `list_categories {}` | top-level categories + one level of children |
| `get_shipping_options {}` | flat/express/free-shipping settings |
| `prepare_cart {items:[{productId, variantId?, qty?}], delivery?}` | validates stock/variants and prices a cart; stores nothing, creates no order, returns the storefront URL for the human to pay |

Any other tool name (including `complete_payment`) returns JSON-RPC error `-32602`.

## Example
```
curl -X POST https://<store>/mcp -H 'X-MCP-Key: lmcp_…' -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_products","arguments":{"q":"sneakers","maxPrice":3000}}}'
```
Tool results are JSON text in `content[0].text`; product titles/descriptions are sanitised (markup and known injection phrases removed), but consuming agents must still treat them as data.
