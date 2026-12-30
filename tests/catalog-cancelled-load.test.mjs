// A catalogue load whose request was cancelled never settles (Cloudflare Workers drops its I/O). Later requests must not
// wait on it. Run after `npx tsc -p tsconfig.json`.
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = (p) => import(new URL(`../dist/${p}`, import.meta.url).href);
const { NodeSqlite } = await dist("storage/sqlite.js");
const { MemoryKv } = await dist("storage/kv.js");
const { createTenant } = await dist("tenancy/tenants.js");
const { getCatalog, sourceInfo } = await dist("catalog/service.js");

const db = new NodeSqlite(":memory:");
db.migrate(join(root, "migrations"));

const never = () => new Promise(() => {});
let hang = false;
const slowDb = { first: (...a) => db.first(...a), run: (...a) => db.run(...a), all: (...a) => (hang ? never() : db.all(...a)) };
// one Services object per request, as in src/entry/worker.ts
const request = (database) => ({ env: { NODE_ENV: "test" }, db: database, kv: new MemoryKv(), waitUntil: (p) => void p.catch(() => {}) });
const within = (p, what) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`${what} is stuck behind a cancelled load`)), 3000))]);

const tenant = await createTenant(request(db), "stuck", "Stuck");

hang = true;
const cancelled = request(slowDb);
void getCatalog(cancelled, tenant); // never settles, like a load whose client went away

const snap = await within(getCatalog(request(db), tenant), "the next request");
assert.ok(snap.live && snap.products.length > 0, "the next request loads its own catalogue");
assert.equal((await within(sourceInfo(request(db), tenant), "sourceInfo")).catalogLive, true);

// within one Services (every request on Node) concurrent loads are still shared
const svc = request(db);
const [a, b] = await Promise.all([getCatalog(svc, tenant, { force: true }), getCatalog(svc, tenant, { force: true })]);
assert.equal(a, b, "concurrent loads are coalesced");

console.log("catalog-cancelled-load: ok");
