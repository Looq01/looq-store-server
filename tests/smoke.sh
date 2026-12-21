#!/bin/sh
# Smoke test against a running server. Usage: BASE=http://localhost:5100 sh tests/smoke.sh
BASE="${BASE:-http://localhost:5100}"
fail=0
check() { # name expected_status method path [data]
  name="$1"; want="$2"; m="$3"; p="$4"; d="$5"
  if [ -n "$d" ]; then got=$(curl -s -o /dev/null -w '%{http_code}' -X "$m" -H 'content-type: application/json' -d "$d" "$BASE$p")
  else got=$(curl -s -o /dev/null -w '%{http_code}' -X "$m" "$BASE$p"); fi
  if [ "$got" = "$want" ]; then echo "ok   $name ($got)"; else echo "FAIL $name: wanted $want got $got"; fail=1; fi
}
check health 200 GET /api/health
check tenant-public 200 GET /api/tenant/public
check source 200 GET /api/source
check products 200 GET "/api/products?limit=5"
check categories 200 GET /api/categories
check storefront-config 200 GET /api/storefront
check page-terms 200 GET /api/storefront/pages/terms
check ads-txt 200 GET /ads.txt
check admin-needs-auth 401 GET /api/admin/stats
check admin-orders-needs-auth 401 GET /api/admin/orders
check shopper-assistant 200 POST /api/assistant '{"messages":[{"role":"user","content":"red shirts under 2000"}],"context":{"page":"home"}}'
check store-assistant-alias 200 POST /store/assistant '{"messages":[{"role":"user","content":"hello"}],"context":{"page":"home"}}'
check admin-assistant-needs-auth 401 POST /api/admin/assistant '{"message":"map columns"}'
check telegram-webhook-no-secret 401 POST /api/integrations/telegram/webhook '{"update_id":1}'
check mcp-disabled 403 POST /mcp '{"jsonrpc":"2.0","id":1,"method":"initialize"}'
check order-lookup-bad 404 POST /api/orders/lookup '{"orderNumber":"LQ-999999","contact":"nobody@example.com"}'
check chat-order-bad-body 422 POST /api/orders/chat '{}'
exit $fail
