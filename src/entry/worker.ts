/** Cloudflare Workers entry: `export default { fetch }`. Bindings: DB (D1); secrets/vars via wrangler. Short-lived keys live in D1 too (D1Kv). */
import { handle } from "../app.js";
import type { Env } from "../env.js";
import { D1Sql } from "../storage/sql.js";
import { D1Kv } from "../storage/kv.js";
import type { Services } from "../services.js";
import { sendDailySummaries } from "../integrations/notifier.js";

export default {
  // Cron hook (wrangler.toml `[triggers] crons`, every 10 minutes): Telegram daily summaries. See docs/telegram.md.
  async scheduled(_event: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    if (!env.DB) return;
    const db = new D1Sql(env.DB);
    const svc: Services = { env, db, kv: new D1Kv(db), waitUntil: (p) => ctx.waitUntil(p) };
    ctx.waitUntil(sendDailySummaries(svc));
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
