/** Node entry for EC2 / any VM: node:http -> fetch Request/Response. Run: `node dist/entry/node.js` (Node >= 22.5). */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { handle } from "../app.js";
import type { Env } from "../env.js";
import { NodeSqlite } from "../storage/sqlite.js";
import { MemoryKv } from "../storage/kv.js";
import type { Services } from "../services.js";
import { sendDailySummaries } from "../integrations/notifier.js";

const env = { ...process.env } as unknown as Env;
const port = Number(process.env.PORT ?? 5100);
const here = dirname(fileURLToPath(import.meta.url));
const db = new NodeSqlite(env.DATABASE_PATH ?? resolve(process.cwd(), "data/looq.sqlite"));
db.migrate(resolve(here, "../../migrations"));

const svc: Services = {
  env,
  db,
  kv: new MemoryKv(),
  waitUntil: (p) => { void p.catch((e) => console.error("[bg]", e)); },
};

function toRequest(req: IncomingMessage): Request {
  const host = req.headers.host ?? `localhost:${port}`;
  const proto = (req.headers["x-forwarded-proto"] as string | undefined) ?? "http";
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  const hasBody = !["GET", "HEAD"].includes(req.method ?? "GET");
  return new Request(`${proto}://${host}${req.url}`, {
    method: req.method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as unknown as ReadableStream) : undefined,
    // @ts-expect-error Node's undici needs duplex for streamed bodies
    duplex: hasBody ? "half" : undefined,
  });
}

async function send(res: ServerResponse, r: Response) {
  const headers: Record<string, string | string[]> = {};
  r.headers.forEach((v, k) => { if (k !== "set-cookie") headers[k] = v; });
  const cookies = r.headers.getSetCookie?.() ?? [];
  if (cookies.length) headers["set-cookie"] = cookies;
  res.writeHead(r.status, headers);
  if (!r.body) return res.end();
  const reader = r.body.getReader();
  res.on("close", () => void reader.cancel().catch(() => {}));
  try {
    for (;;) { const { done, value } = await reader.read(); if (done) break; if (!res.write(value)) await new Promise((ok) => res.once("drain", ok)); }
  } catch { /* client went away */ }
  res.end();
}

const server = createServer((req, res) => {
  handle(toRequest(req), svc).then((r) => send(res, r)).catch((e) => {
    console.error("[node] fatal", e);
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
    res.end('{"error":{"code":"internal_error","message":"Something went wrong"}}');
  });
});
server.listen(port, () => console.log(`looq-store-server listening on http://localhost:${port}`));
// Telegram daily summaries: cheap check every 5 minutes (idempotent per admin per IST day). See docs/telegram.md.
const summaryTimer = setInterval(() => { void sendDailySummaries(svc); }, 5 * 60_000);
summaryTimer.unref();
const stop = () => server.close(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
