/** Node entry for EC2 / any VM: node:http -> fetch Request/Response. Run: `node dist/entry/node.js` (Node >= 22.5). */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { handle } from "../app.js";
import { configProblems, isTrue, type Env } from "../env.js";
import { setPeerIp } from "../http/peer.js";
import { isPrivateHost } from "../sources/types.js";
import { NodeSqlite } from "../storage/sqlite.js";
import { MemoryKv } from "../storage/kv.js";
import type { Services } from "../services.js";
import { sendDailySummaries } from "../integrations/notifier.js";

const env = { ...process.env } as unknown as Env;
const port = Number(process.env.PORT ?? 5100);

// Misconfiguration is refused loudly: in production (NODE_ENV=production) the server does not boot without a real SESSION_SECRET etc.
{
  const { fatal, warn } = configProblems(env);
  for (const w of warn) console.warn(`[config] ${w}`);
  if (fatal.length) {
    for (const f of fatal) console.error(`[config] ${f}`);
    if (env.NODE_ENV === "production") { console.error("[config] refusing to start with an insecure production configuration"); process.exit(1); }
  }
}

// Egress guard: every outbound fetch (sheet/file/Medusa URLs, webhooks, image proxy, LLM) is refused when its host is, or DNS-resolves to,
// a private / loopback / link-local / metadata address. Off in development and with ALLOW_PRIVATE_FETCH=true. (A DNS answer that changes
// between this check and the connection - rebinding - is still possible: keep an egress firewall in front too.)
if (env.NODE_ENV !== "development" && !isTrue(env.ALLOW_PRIVATE_FETCH)) {
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (isPrivateHost(host)) throw new TypeError(`outbound request to ${host} blocked (private address)`);
    if (!isIP(host)) {
      const answers = await lookup(host, { all: true }).catch(() => []);
      if (answers.some((a) => isPrivateHost(a.address))) throw new TypeError(`outbound request to ${host} blocked (resolves to a private address)`);
    }
    return realFetch(input, init);
  };
}
const TRUST_PROXY = isTrue(env.TRUST_PROXY);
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
  // X-Forwarded-Proto is only believed when TRUST_PROXY=true (otherwise any client could claim https)
  const fwd = TRUST_PROXY ? String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase() : "";
  const proto = fwd === "https" ? "https" : "http";
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  const hasBody = !["GET", "HEAD"].includes(req.method ?? "GET");
  const out = new Request(`${proto}://${host}${req.url}`, {
    method: req.method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as unknown as ReadableStream) : undefined,
    // @ts-expect-error Node's undici needs duplex for streamed bodies
    duplex: hasBody ? "half" : undefined,
  });
  setPeerIp(out, req.socket.remoteAddress?.replace(/^::ffff:/, "") ?? "");
  return out;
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
  let request: Request;
  try { request = toRequest(req); } catch { res.writeHead(400, { "content-type": "application/json" }); res.end('{"error":{"code":"bad_request","message":"Malformed request"}}'); return; } // e.g. an invalid Host header must not crash the process
  handle(request, svc).then((r) => send(res, r)).catch((e) => {
    console.error("[node] fatal", e);
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
    res.end('{"error":{"code":"internal_error","message":"Something went wrong"}}');
  });
});
server.requestTimeout = 60_000; // slow-loris: a request (headers + body) must arrive within a minute
server.headersTimeout = 20_000;
server.listen(port, () => console.log(`looq-store-server listening on http://localhost:${port}`));
// Telegram daily summaries: cheap check every 5 minutes (idempotent per admin per IST day). See docs/telegram.md.
const summaryTimer = setInterval(() => { void sendDailySummaries(svc); }, 5 * 60_000);
summaryTimer.unref();
const stop = () => server.close(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
