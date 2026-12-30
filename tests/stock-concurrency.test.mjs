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
const { takeStock } = await dist("commerce/stock.js");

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
