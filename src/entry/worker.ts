/** Cloudflare Workers entry: `export default { fetch }`. Bindings: DB (D1); secrets/vars via wrangler. Short-lived keys live in D1 too (D1Kv). */
import { handle } from "../app.js";
import type { Env } from "../env.js";
import { D1Sql } from "../storage/sql.js";
import { D1Kv } from "../storage/kv.js";
import type { Services } from "../services.js";
import { sendDailySummaries } from "../integrations/notifier.js";
import { maybeSweep } from "../billing/orders.js";

export default {
  // Cron hook (wrangler.toml `[triggers] crons`). Every tick: Telegram daily summaries (see docs/telegram.md; it only acts on the hour a
  // shop picked) and the billing sweep (renewal reminders, "payment due", "shop paused" e-mails for owners who pay by hand).
  // The sweep claims its slot in D1 first, so a 10-minute cron does not repeat it, and the traffic-driven sweep (see maybeSweep callers
  // in routes/platform.ts) stays as a safety net without ever double-sending: each e-mail is locked once per paid period.
  async scheduled(_event: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    if (!env.DB) return;
    const db = new D1Sql(env.DB);
    const svc: Services = { env, db, kv: new D1Kv(db), waitUntil: (p) => ctx.waitUntil(p) };
    ctx.waitUntil(Promise.allSettled([
      sendDailySummaries(svc),
      maybeSweep(svc, { everySec: 15 * 60, wait: true }),
    ]).then((rs) => { for (const r of rs) if (r.status === "rejected") console.error("[cron]", r.reason instanceof Error ? r.reason.message : "error"); }));
  },
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!env.DB) return new Response(JSON.stringify({ error: { code: "not_configured", message: "D1 binding `DB` is missing (see wrangler.toml.example)" } }), { status: 503, headers: { "content-type": "application/json" } });
    const db = new D1Sql(env.DB);
    const svc: Services = {
      env,
      db,
      kv: new D1Kv(db),
      waitUntil: (p) => ctx.waitUntil(p),
    };
    return handle(req, svc);
  },
};
