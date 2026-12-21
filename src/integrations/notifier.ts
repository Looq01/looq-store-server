/**
 * Domain events -> admin notifications (Telegram) + outbound webhooks.
 * Registered at module load via onEvent (imported by routes/telegram.ts). Everything here is fire-and-forget:
 * `emit` already runs handlers through svc.waitUntil and a failure is logged, never thrown into the caller.
 */
import type { NotifyPrefs, Order } from "../contract/index.js";
import { onEvent, type DomainEvent, type Services } from "../services.js";
import { tenantById, type Tenant } from "../tenancy/tenants.js";
import { sha256Hex } from "../crypto/index.js";
import { TelegramChannel } from "./telegram.js";
import type { NotifyMessage } from "./channel.js";
import { allConnections, claimSummaryDay, connectionsFor } from "./store.js";
import { getOrder, lowStock, orderStats } from "./deps.js";
import { deliverEvent } from "./webhooks.js";
import { money, oneLine } from "./text.js";

export const THROTTLE_SECONDS = 6 * 3600;
export const LOW_STOCK_THRESHOLD = 5;

const recent = new Map<string, number>();
/**
 * true = send. Same key within the window => suppressed. An in-process map closes the race between concurrent events
 * (KV get/put is not atomic); KV carries the decision across isolates. KV trouble never suppresses an alert.
 */
export async function throttle(svc: Services, key: string, ttl = THROTTLE_SECONDS): Promise<boolean> {
  const k = `tg:thr:${key}`, now = Date.now();
  if ((recent.get(k) ?? 0) > now) return false;
  if (recent.size > 5000) for (const [x, exp] of recent) if (exp <= now) recent.delete(x);
  recent.set(k, now + ttl * 1000);
  try {
    if (await svc.kv.get(k)) return false;
    await svc.kv.put(k, "1", ttl);
  } catch { /* fail open for alerts */ }
  return true;
}

type PrefKey = keyof Omit<NotifyPrefs, "dailySummary">;
/** Sends to every admin of the tenant whose prefs enable `pref`. */
async function notifyAdmins(svc: Services, tenantId: string, pref: PrefKey, message: NotifyMessage): Promise<number> {
  const conns = (await connectionsFor(svc, tenantId, "all-admins")).filter((c) => c.prefs[pref]);
  if (!conns.length) return 0;
  const r = await new TelegramChannel(svc).send(tenantId, conns.map((c) => c.userId), message);
  return r.sent;
}

const orderLine = (o: Order) => `#${o.number} · ${money(o.total, o.currency)} · ${o.lines.reduce((n, l) => n + (l.qty ?? 1), 0)} item(s)`;
const viewBtn = (o: { number: string }) => ({ text: "View", data: `o:${o.number}`.slice(0, 64) });

async function handleEvent(svc: Services, e: DomainEvent): Promise<void> {
  switch (e.type) {
    case "order.created": {
      const t = await tenantById(svc, e.tenantId); if (!t) return;
      const o = await getOrder(svc, t, e.orderId).catch(() => null);
      const text = o ? `🛍 New order ${orderLine(o)} · ${o.paymentMethod.toUpperCase()}` : "🛍 New order received";
      await notifyAdmins(svc, e.tenantId, "newOrder", { text, buttons: o ? [[viewBtn(o), { text: "Mark shipped", data: `p:sh:${o.number}`.slice(0, 64) }]] : undefined });
      return;
    }
    case "order.status_changed": {
      const t = await tenantById(svc, e.tenantId); if (!t) return;
      const o = await getOrder(svc, t, e.orderId).catch(() => null);
      await notifyAdmins(svc, e.tenantId, "orderStatus", { text: `📦 Order ${o ? "#" + o.number : ""} ${oneLine(e.from, 20)} → ${oneLine(e.to, 20)}`.replace("  ", " "), buttons: o ? [[viewBtn(o)]] : undefined });
      return;
    }
    case "payment.received": {
      // the ONLY source of payment notifications: never inferred from order status
      const t = await tenantById(svc, e.tenantId); if (!t) return;
      const o = await getOrder(svc, t, e.orderId).catch(() => null);
      await notifyAdmins(svc, e.tenantId, "payment", { text: `💰 Payment received${o ? ` for ${orderLine(o)}` : ""}`, buttons: o ? [[viewBtn(o)]] : undefined });
      return;
    }
    case "stock.low": {
      if (!(await throttle(svc, `${e.tenantId}:stock:${e.productId}`))) return;
      await notifyAdmins(svc, e.tenantId, "lowStock", { text: `⚠️ Low stock: ${oneLine(e.title, 60)} (${e.stock} left)`, buttons: [[{ text: "All low stock", data: "ls" }]] });
      return;
    }
    case "connector.failed": {
      if (!(await throttle(svc, `${e.tenantId}:sync:${(await sha256Hex(e.message)).slice(0, 12)}`))) return;
      await notifyAdmins(svc, e.tenantId, "syncFailed", { text: `🔴 Catalogue sync failed: ${oneLine(e.message, 200)}`, buttons: [[{ text: "Retry sync", data: "sy" }]] });
      return;
    }
    case "mapping.issue": {
      if (!(await throttle(svc, `${e.tenantId}:mapping:${(await sha256Hex(e.message)).slice(0, 12)}`))) return;
      await notifyAdmins(svc, e.tenantId, "syncFailed", { text: `🟠 Column mapping needs attention: ${oneLine(e.message, 200)}` });
      return;
    }
  }
}

onEvent(async (svc, e) => {
  // two independent jobs: a broken Telegram never stops webhooks and vice versa
  await Promise.allSettled([
    handleEvent(svc, e).catch((err) => console.error(`[notify:${e.type}]`, err instanceof Error ? err.message : err)),
    deliverEvent(svc, e).catch((err) => console.error(`[webhook:${e.type}]`, err instanceof Error ? err.message : err)),
  ]);
});

/* ---------------- daily summary ---------------- */
const IST_OFFSET_MS = 5.5 * 3600 * 1000;
export const istParts = (d: Date) => { const x = new Date(d.getTime() + IST_OFFSET_MS); return { day: x.toISOString().slice(0, 10), hour: x.getUTCHours() }; };

export async function summaryText(svc: Services, t: Tenant): Promise<string> {
  const [s, low] = await Promise.all([orderStats(svc, t, { sinceDays: 1 }), lowStock(svc, t, LOW_STOCK_THRESHOLD).catch(() => [])]);
  return `📊 Daily summary · ${oneLine(t.name, 40)}\nOrders: ${s.orders} · Revenue: ${money(s.revenue, t.config.currency)}\nPending: ${s.pending} · Low stock: ${low.length}`;
}

/**
 * Cron entry (Workers `scheduled`, node timer): call every 5–15 minutes. Sends each opted-in admin one summary per IST day,
 * in their chosen hour. Idempotent: the day is claimed atomically in the DB before sending. Never throws.
 */
export async function sendDailySummaries(svc: Services, now = new Date()): Promise<{ sent: number }> {
  let sent = 0;
  try {
    const { day, hour } = istParts(now);
    const due = (await allConnections(svc)).filter((c) => c.prefs.dailySummary.enabled && c.prefs.dailySummary.hour === hour && c.lastSummaryDay !== day);
    const cache = new Map<string, string | null>();
    for (const c of due) {
      try {
        if (!cache.has(c.tenantId)) {
          const t = await tenantById(svc, c.tenantId);
          cache.set(c.tenantId, t ? await summaryText(svc, t).catch((e) => { console.error("[summary]", e instanceof Error ? e.message : e); return null; }) : null);
        }
        const text = cache.get(c.tenantId);
        if (!text || !(await claimSummaryDay(svc, c, day))) continue;
        const r = await new TelegramChannel(svc).send(c.tenantId, [c.userId], { text });
        sent += r.sent;
      } catch (e) { console.error("[summary]", e instanceof Error ? e.message : e); }
    }
  } catch (e) { console.error("[summary]", e instanceof Error ? e.message : e); }
  return { sent };
}
