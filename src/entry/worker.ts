/** Cloudflare Workers entry: `export default { fetch }`. Bindings: DB (D1), KV (KV namespace); secrets/vars via wrangler. */
import { handle } from "../app.js";
import type { Env } from "../env.js";
import { D1Sql } from "../storage/sql.js";
import { CfKv, MemoryKv } from "../storage/kv.js";
import type { Services } from "../services.js";
import { sendDailySummaries } from "../integrations/notifier.js";

const fallbackKv = new MemoryKv();

export default {
  // Cron hook (wrangler.toml `[triggers] crons`, every 10 minutes): Telegram daily summaries. See docs/telegram.md.
  async scheduled(_event: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    if (!env.DB) return;
    const svc: Services = { env, db: new D1Sql(env.DB), kv: env.KV ? new CfKv(env.KV) : fallbackKv, waitUntil: (p) => ctx.waitUntil(p) };
    ctx.waitUntil(sendDailySummaries(svc));
  },
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!env.DB) return new Response(JSON.stringify({ error: { code: "not_configured", message: "D1 binding `DB` is missing (see wrangler.toml.example)" } }), { status: 503, headers: { "content-type": "application/json" } });
    const svc: Services = {
      env,
      db: new D1Sql(env.DB),
      kv: env.KV ? new CfKv(env.KV) : fallbackKv,
      waitUntil: (p) => ctx.waitUntil(p),
    };
    return handle(req, svc);
  },
};
