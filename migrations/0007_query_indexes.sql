-- Query-path indexes found in the DB audit. SQLite dialect (D1 + node:sqlite).

-- stock overlay runs SUM(delta) GROUP BY variant_key on every catalogue rebuild: a covering index answers it without touching table rows.
-- It supersedes idx_stock_tenant_variant (same leading columns).
CREATE INDEX IF NOT EXISTS idx_stock_tenant_variant_delta ON stock_adjustments (tenant_id, variant_key, delta);
DROP INDEX IF EXISTS idx_stock_tenant_variant;

-- per-product stock log: WHERE tenant_id = ? AND product_id = ? ORDER BY id DESC
CREATE INDEX IF NOT EXISTS idx_stock_tenant_product ON stock_adjustments (tenant_id, product_id, id DESC);

-- expired sessions are purged by expires_at; without this the purge scans the whole table
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
