// Stock concurrency: the check lives inside the INSERT, so two shoppers racing for the last item cannot both win.
// Run: npx tsc -p tsconfig.json && node tests/stock-concurrency.test.mjs   (LOOQ_DIST=<dir> to test another build)
import assert from "node:assert/strict";
import test from "node:test";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = process.env.LOOQ_DIST ? resolve(process.env.LOOQ_DIST) : resolve(root, "dist");
const dist = (p) => import(pathToFileURL(resolve(distDir, p)).href);
const { NodeSqlite } = await dist("storage/sqlite.js");
const { takeStock, adjustStockOn, insertMoves } = await dist("commerce/stock.js");
const { onEvent } = await dist("services.js");

const TENANT = "t_race";
const product = { id: "p1", handle: "tee", title: "Tee" };
const variant = { id: "v1" };
const KEY = `${product.handle}:${variant.id}`;

const fresh = () => {
  const db = new NodeSqlite(":memory:");
  db.migrate(resolve(root, "migrations"));
  return { db, kv: null };
};
const sale = (qty, orderId) => ({ product, variant, delta: -qty, reason: "sale", orderId, actor: "shopper" });
const sumOf = async (svc, key = KEY) =>
  Number((await svc.db.first("SELECT COALESCE(SUM(delta),0) AS s FROM stock_adjustments WHERE tenant_id = ? AND variant_key = ?", TENANT, key))?.s ?? 0);

test("two shoppers racing for the last item: exactly one wins, stock never goes negative", async () => {
  const svc = fresh();
  const base = new Map([[KEY, 1]]); // the sheet says 1 left

  // Both read "1 in stock" before either writes — the exact interleaving that used to oversell.
  const [a, b] = await Promise.all([
    takeStock(svc, TENANT, [sale(1, "o_a")], base),
    takeStock(svc, TENANT, [sale(1, "o_b")], base),
  ]);

  const wins = [a.ok, b.ok].filter(Boolean).length;
  assert.equal(wins, 1, "exactly one of the two orders may take the last item");
  assert.equal(await sumOf(svc), -1, "the ledger must show one sale, never two");
  assert.ok(1 + (await sumOf(svc)) >= 0, "stock must never end up negative");
});

test("ten simultaneous buyers, three in stock: three win and seven are refused", async () => {
  const svc = fresh();
  const base = new Map([[KEY, 3]]);
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) => takeStock(svc, TENANT, [sale(1, `o${i}`)], base)));
  assert.equal(results.filter((r) => r.ok).length, 3);
  assert.equal(await sumOf(svc), -3);
});

test("a shopper cannot take more than is left in one line", async () => {
  const svc = fresh();
  const r = await takeStock(svc, TENANT, [sale(5, "o1")], new Map([[KEY, 2]]));
  assert.equal(r.ok, false);
  assert.equal(await sumOf(svc), 0, "a refused line must leave nothing behind");
});

test("a multi-line order that fails on its second line gives the first line back", async () => {
  const svc = fresh();
  const other = { id: "p2", handle: "cap", title: "Cap" };
  const otherKey = `${other.handle}:${variant.id}`;
  const base = new Map([[KEY, 5], [otherKey, 0]]); // plenty of tees, no caps
  const r = await takeStock(svc, TENANT, [
    sale(1, "o1"),                                                              // succeeds
    { product: other, variant, delta: -1, reason: "sale", orderId: "o1", actor: "shopper" }, // fails
  ], base);

  assert.equal(r.ok, false);
  assert.equal(r.move.product.handle, "cap", "it must report the line that failed");
  assert.equal(await sumOf(svc), 0, "the tee taken by the first line must be given back");
  assert.equal(await sumOf(svc, otherKey), 0);
  const back = await svc.db.first("SELECT COUNT(*) AS n FROM stock_adjustments WHERE tenant_id = ? AND reason = 'oversell_rollback'", TENANT);
  assert.equal(Number(back.n), 1, "the give-back is an appended row, the ledger is never rewritten");
});

test("restocking is never blocked, even when the ledger is deeply negative", async () => {
  const svc = fresh();
  const base = new Map([[KEY, 0]]);
  await svc.db.run("INSERT INTO stock_adjustments (tenant_id, variant_key, delta, reason, created_at) VALUES (?,?,?,?,?)",
    TENANT, KEY, -4, "manual", new Date().toISOString());
  const r = await takeStock(svc, TENANT, [{ product, variant, delta: 10, reason: "restock", actor: "owner" }], base);
  assert.equal(r.ok, true);
  assert.equal(await sumOf(svc), 6);
});

test("a variant with no known base is appended without a guard (stock untracked)", async () => {
  const svc = fresh();
  const r = await takeStock(svc, TENANT, [sale(3, "o1")], new Map()); // base unknown
  assert.equal(r.ok, true);
  assert.equal(await sumOf(svc), -3);
});

/* ---------- the owner's manual adjustments (admin screen / AI assistant) go through the same guard ---------- */

// A minimal stand-in for the catalogue snapshot: the real index API (`get`, `adjustStock`) over one product.
const snapFor = (stock, baseStock = stock) => {
  const p = { id: "p1", handle: "tee", title: "Tee", variants: [{ id: "v1", sku: "TEE-1", stock }], stock };
  return {
    products: [p],
    baseStock: new Map([[KEY, baseStock]]),
    index: {
      get: (id) => (id === p.id ? p : undefined),
      adjustStock: (_pid, vid, d) => { const v = p.variants.find((x) => x.id === vid); v.stock = Math.max(0, v.stock + d); p.stock = v.stock; },
    },
  };
};
const tenant = { id: TENANT, config: {} };
const withSvc = (svc) => ({ ...svc, env: {}, waitUntil: () => {} });
const adj = (svc, snap, o, reason = "admin_adjust", actor = "owner", pid = "p1", vid = "v1") =>
  adjustStockOn(withSvc(svc), tenant, snap, pid, vid, o, reason, actor);
const code = async (p) => { try { await p; return null; } catch (e) { return e.code ?? e.message; } };

test("manual: ten admins each removing 1 from a stock of 3 - three win, stock never goes negative", async () => {
  const svc = fresh();
  const snap = snapFor(3); // everyone read "3" before anyone wrote
  const codes = await Promise.all(Array.from({ length: 10 }, () => code(adj(svc, snap, { delta: -1 }))));
  assert.equal(codes.filter((c) => c === null).length, 3);
  assert.ok(codes.filter((c) => c !== null).every((c) => c === "stock_negative"));
  assert.equal(await sumOf(svc), -3);
  assert.ok(3 + (await sumOf(svc)) >= 0);
});

test("manual: an admin and a checkout racing for the last item cannot both win", async () => {
  const svc = fresh();
  const [a, b] = await Promise.all([
    code(adj(svc, snapFor(1), { delta: -1 })),
    takeStock(svc, TENANT, [sale(1, "o_x")], new Map([[KEY, 1]])),
  ]);
  assert.equal([a === null, b.ok].filter(Boolean).length, 1);
  assert.equal(await sumOf(svc), -1);
});

test("manual: removing more than is left is refused with stock_negative and writes nothing", async () => {
  const svc = fresh();
  const err = await adj(svc, snapFor(2), { delta: -5 }).catch((e) => e);
  assert.equal(err.code, "stock_negative");
  assert.match(err.message, /current: 2/);
  assert.equal(await sumOf(svc), 0);
});

test("manual: the guard counts what is already in the ledger, not just the (possibly stale) snapshot", async () => {
  const svc = fresh();
  await insertMoves(svc, TENANT, [sale(2, "o1")]); // another isolate sold 2; this isolate's snapshot still says 3
  assert.equal(await code(adj(svc, snapFor(3), { delta: -2 })), "stock_negative");
  assert.equal(await code(adj(svc, snapFor(3), { delta: -1 })), null);
  assert.equal(await sumOf(svc), -3);
});

test("manual: adding stock is never blocked and updates the index", async () => {
  const svc = fresh();
  const snap = snapFor(0);
  const r = await adj(svc, snap, { delta: 7 });
  assert.equal(r.stock, 7);
  assert.equal(await sumOf(svc), 7);
});

test("manual: a delta of zero is a no-op", async () => {
  const svc = fresh();
  const r = await adj(svc, snapFor(4), { delta: 0 });
  assert.equal(r.stock, 4);
  assert.equal(Number((await svc.db.first("SELECT COUNT(*) AS n FROM stock_adjustments")).n), 0);
});

test("manual: stock.low still fires when an adjustment crosses the threshold", async () => {
  const svc = fresh();
  const seen = [];
  onEvent(async (_s, e) => { if (e.type === "stock.low") seen.push(e); });
  await adj(svc, snapFor(10), { delta: -8 }); // 10 -> 2, threshold 5
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].stock, 2);
});

test("set: sets to exactly N, recording the difference, in either direction", async () => {
  const svc = fresh();
  assert.equal((await adj(svc, snapFor(10), { set: 4 })).stock, 4);
  assert.equal(await sumOf(svc), -6);
  assert.equal((await adj(svc, snapFor(4, 10), { set: 9 })).stock, 9); // base 10, ledger -6 -> effective 4 -> +5
  assert.equal(10 + (await sumOf(svc)), 9);
});

test("set: setting to the value it already has writes nothing", async () => {
  const svc = fresh();
  assert.equal((await adj(svc, snapFor(5), { set: 5 })).stock, 5);
  assert.equal(Number((await svc.db.first("SELECT COUNT(*) AS n FROM stock_adjustments")).n), 0);
});

test("set: a negative target is refused with stock_negative", async () => {
  const svc = fresh();
  assert.equal(await code(adj(svc, snapFor(5), { set: -1 })), "stock_negative");
  assert.equal(await sumOf(svc), 0);
});

test("set: ignores a stale snapshot - the result is exactly N according to the live ledger", async () => {
  const svc = fresh();
  await insertMoves(svc, TENANT, [sale(3, "o1")]); // effective is 7, but this isolate's snapshot says 10
  const r = await adj(svc, snapFor(10, 10), { set: 5 });
  assert.equal(r.stock, 5);
  assert.equal(10 + (await sumOf(svc)), 5, "ledger must land on exactly 5 (a stale snapshot would give 10-3-5 = 2... or 7)");
});

test("set: heals a ledger that is already negative", async () => {
  const svc = fresh();
  await insertMoves(svc, TENANT, [sale(4, "o1")]); // base 2 -> effective -2 (oversold before the guard existed)
  await adj(svc, snapFor(0, 2), { set: 3 });
  assert.equal(2 + (await sumOf(svc)), 3);
});

test("set: many concurrent sets to different values land on exactly one of them, and the ledger agrees", async () => {
  const svc = fresh();
  const targets = [3, 8, 0, 12, 5, 7];
  const out = await Promise.all(targets.map((n) => adj(svc, snapFor(10), { set: n }).then(() => null, (e) => e.code)));
  assert.ok(out.every((c) => c === null || c === "stock_busy"), `unexpected errors: ${out}`);
  const final = 10 + (await sumOf(svc));
  assert.ok(targets.includes(final), `final stock ${final} must be one of the requested values`);
  assert.ok(final >= 0);
});

test("set: a set racing sales never drives stock negative and the ledger stays consistent", async () => {
  const svc = fresh();
  const base = new Map([[KEY, 10]]);
  const [s, ...sales] = await Promise.all([
    adj(svc, snapFor(10), { set: 6 }),
    ...Array.from({ length: 8 }, (_, i) => takeStock(svc, TENANT, [sale(1, `o${i}`)], base)),
  ]);
  assert.equal(s.stock, 6);
  const final = 10 + (await sumOf(svc));
  assert.ok(final >= 0, `stock must not be negative, got ${final}`);
  const sold = sales.filter((r) => r.ok).length;
  // A serial ordering lands on 6 (set came after the sales) or 6 minus the sales that came after the set.
  assert.ok(final >= 6 - sold && final <= 6, `final ${final} must lie in [${6 - sold}, 6]`);
});

test("errors: unknown product, unknown variant, untracked variant, bad number keep their codes", async () => {
  const svc = fresh();
  assert.equal(await code(adj(svc, snapFor(5), { delta: 1 }, "r", "a", "nope", "v1")), "product_not_found");
  assert.equal(await code(adj(svc, snapFor(5), { delta: 1 }, "r", "a", "p1", "nope")), "variant_not_found");
  assert.equal(await code(adj(svc, snapFor(null), { delta: 1 })), "stock_untracked");
  assert.equal(await code(adj(svc, snapFor(5), { set: Number.NaN })), "bad_stock");
  assert.equal(await code(adj(svc, snapFor(5), { delta: Number.POSITIVE_INFINITY })), "bad_stock");
});
