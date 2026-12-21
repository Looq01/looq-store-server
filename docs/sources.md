# Data sources

| Source | Read | Write (orders/stock mirror) | Notes |
|---|---|---|---|
| Google Sheet | Sheets API v4 via service account (share the sheet with `GOOGLE_SA_EMAIL`) or a published CSV URL | Only our own tabs: `looq_orders`, `looq_order_items`, `looq_stock_log`, `looq_order_events` | Optional Apps Script webhook (`docs/gsheet-apps-script.js`) pushes edits. One sheet per tenant. |
| Excel | `.xlsx` by URL (Workers, read-only) or local path (Node, rebuilt `looq_*` sheets) | Node only | Products sheet is never modified. |
| CSV | URL, read-only | no | Orders still go to our DB. |
| Medusa v2 | Store API (publishable key) | no | See [medusa.md](medusa.md). |
| Demo | built in (385 products, 77 categories) | no | `DEFAULT_SOURCE=demo`. |

**Product schema.** One row per variant, grouped by `handle` (Shopify/Medusa style). Required: title, category, price. Handle is derived from the title when missing. Unknown columns become attributes or can be kept as filters. Validation runs on connect and on every refresh; problems appear in Admin > Source > Issues & fixes.

**Column mapping.** Admin > Source > Map columns auto-suggests with confidence, shows a preview, saves a versioned mapping. It never edits the owner's tabs.

**Safety.** Product data is never written. All source URLs are checked against private/loopback/metadata addresses and redirects are re-validated. Formula-looking cells written to our tabs are prefixed with `'`.
