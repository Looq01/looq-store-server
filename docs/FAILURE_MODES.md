# Failure modes

The rule: **protected actions fail closed, public browsing degrades gracefully.**

| What breaks | Result |
|---|---|
| Auth / session store unavailable | Admin and account routes return 503/401. Nothing protected runs. Public browsing continues. |
| Source (Sheet/CSV/Medusa) down | Last good catalogue is served (`stale: true`, admin sees the error). No cache yet: 503 with a clear message. |
| Mapping invalid / required column missing | Catalogue not live, Issues & fixes shown in admin, public API returns an empty catalogue, no guessing. |
| Sheet/Excel mirror fails | Order is still saved in our DB; mirror retried on the next write, admin sees "sync failed" (and a Telegram alert if enabled). |
| Read-only source (CSV / URL Excel) | Orders still stored in our DB; product/stock writes to the source return 409 `read_only_source`. |
| AI provider down / invalid output | Falls back to the demo engine; invalid ops are dropped. Payment tools stay refused. |
| Telegram down / token unset | Notifications are skipped; status shows `configured:false`; no request fails because of it. |
| Payment gateway down | Checkout returns 502/503 for that method; COD and chat orders still work. |
| Rate-limit store (KV) missing | Falls back to a weak per-isolate counter (documented risk). |
| `SESSION_SECRET` missing/short in production | Node refuses to start; Workers answer 503 on sensitive routes. |
