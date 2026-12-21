/**
 * Telegram bot: admin assistant for LINKED chats only.
 * Rules: read commands answer directly; every WRITE goes through an inline Confirm/Cancel step whose token is bound to
 * (chat, telegram user), expires in 10 minutes and works once. Payments can never be started from here.
 * All user text is treated as data: cleaned, length-capped, never interpolated into SQL/commands, HTML-escaped on the way out.
 */
import { z } from "zod";
import type { OrderStatus } from "../contract/index.js";
import { rateLimit } from "../http/router.js";
import { HttpError } from "../http/errors.js";
import type { Services } from "../services.js";
import { tenantById, type Tenant } from "../tenancy/tenants.js";
import { putDoc } from "../storage/docs.js";
import { answerCallback, sendToChat } from "./telegram.js";
import type { NotifyButton } from "./channel.js";
import { cleanText, money, oneLine } from "./text.js";
import { adminUser, audit, claimPending, connectChat, connectionByChat, consumeLinkCode, createPending, deleteConnectionByChat, type Connection, type PendingRow } from "./store.js";
import { adjustStock, getOrder, lowStock, orderStats, refreshCatalog, runAdminAssistant, updateOrderStatus } from "./deps.js";

const idNum = z.number().int();
export const updateSchema = z.object({
  update_id: idNum,
  message: z.object({
    from: z.object({ id: idNum, is_bot: z.boolean().optional(), username: z.string().max(64).optional() }).optional(),
    chat: z.object({ id: idNum, type: z.string().max(20) }),
    text: z.string().max(8000).optional(),
  }).optional(),
  callback_query: z.object({
    id: z.string().max(100),
    from: z.object({ id: idNum, username: z.string().max(64).optional() }),
    message: z.object({ chat: z.object({ id: idNum, type: z.string().max(20) }) }).optional(),
    data: z.string().max(200).optional(),
  }).optional(),
}).passthrough();
export type TgUpdate = z.infer<typeof updateSchema>;

const MAX_INPUT = 1000;
const MAX_REPLY = 3500;
/** Statuses a chat may set. "paid"/"refunded" are deliberately absent: payment state only ever comes from payment events. */
export const TG_STATUS: Record<string, OrderStatus> = { pr: "processing", sh: "shipped", dl: "delivered", cx: "cancelled" };
const ALLOWED_STATUS = new Set<string>(Object.values(TG_STATUS));
const STATUS_WORD: Record<string, OrderStatus> = { processing: "processing", shipped: "shipped", ship: "shipped", delivered: "delivered", deliver: "delivered", cancelled: "cancelled", canceled: "cancelled", cancel: "cancelled" };

const HELP = [
  "I'm your store assistant. Commands:",
  "/today – last 24 h orders & revenue",
  "/sales – last 7 days",
  "/lowstock – variants running low",
  "/order <number> – order summary + actions",
  "/ship <number>, /cancel <number> – change order status (asks to confirm)",
  "/stock <productId> <variantId> +5 | -2 | =10 – change stock (asks to confirm)",
  "/sync – refresh the catalogue and check it",
  "/help – this message",
  "Or just ask in your own words. Changes always need your confirmation, and payments can't be started from Telegram.",
].join("\n");
const NOT_LINKED = "This chat isn't linked to a store yet. Open your admin panel → Integrations → Telegram and press “Connect”, then tap the link it gives you.";
const PAYMENT_REFUSAL = "I can't start, confirm or record payments from Telegram. Payments are only ever recorded when the payment provider confirms them — you'll get a 💰 notification then. Use your payment dashboard for refunds or charges.";

/* ---------------- intent helpers ---------------- */
const PAY_CMDS = new Set(["pay", "charge", "refund", "checkout", "capture", "payout", "paid", "payment", "invoice"]);
export function isPaymentIntent(text: string): boolean {
  const t = text.toLowerCase();
  return /^(please\s+|can you\s+|pls\s+)?(pay|charge|refund|checkout|capture|payout)\b/.test(t)
    || /\b(pay|charge|refund|capture|collect|initiate|process|make|send|issue|create|start|trigger|approve|authori[sz]e|complete|take)\b[^.?!\n]{0,40}\b(payments?|money|amount|upi|cards?|invoice|payout|refunds?|dues?)\b/.test(t)
    || /\b(mark|set|change|update|flag)\b[^.?!\n]{0,30}\bpaid\b/.test(t)
    || /\bpayment\s+link\b/.test(t) || /\b(complete|finish|place)\b[^.?!\n]{0,15}\b(purchase|checkout|order)\b/.test(t);
}
const cleanOrderRef = (s: string | undefined): string | null => {
  const r = (s ?? "").trim().replace(/^#/, "");
  return /^[A-Za-z0-9_-]{1,32}$/.test(r) ? r : null;
};
const SAFE_ID = /^[\w.:-]{1,80}$/;

function matchOrderIntent(text: string): { ref: string; status: OrderStatus } | null {
  let m = /^(?:please\s+)?(ship|cancel|deliver)\s+(?:order\s+)?#?(\S{1,32})\s*$/i.exec(text);
  if (m) { const ref = cleanOrderRef(m[2]); if (ref) return { ref, status: STATUS_WORD[m[1].toLowerCase()] }; }
  m = /^(?:please\s+)?mark\s+(?:order\s+)?#?(\S{1,32})\s+(?:as\s+)?(shipped|delivered|cancell?ed|processing)\s*$/i.exec(text);
  if (m) { const ref = cleanOrderRef(m[1]); if (ref) return { ref, status: STATUS_WORD[m[2].toLowerCase()] }; }
  return null;
}

/* ---------------- context ---------------- */
interface B { svc: Services; tenant: Tenant; conn: Connection; chatId: string; tgUserId: string; actor: string }
const say = (b: { svc: Services; chatId: string }, text: string, buttons?: NotifyButton[][]) =>
  sendToChat(b.svc, b.chatId, { text: cleanText(text, MAX_REPLY), buttons });

/** Resolves a linked chat to its tenant/admin; revoked admins are unlinked on the spot. null = already replied. */
async function loadContext(svc: Services, chatId: string, tgUserId: string): Promise<B | null> {
  const conn = await connectionByChat(svc, chatId);
  if (!conn) {
    // unknown chats: tight limit, one polite pointer
    if (await limited(svc, "tg-unknown", chatId, 4)) return null;
    await say({ svc, chatId }, NOT_LINKED);
    return null;
  }
  const tenant = await tenantById(svc, conn.tenantId);
  if (!tenant || !(await adminUser(svc, conn.tenantId, conn.userId))) {
    await deleteConnectionByChat(svc, chatId);
    await say({ svc, chatId }, "This chat no longer has admin access, so I've disconnected it.");
    return null;
  }
  return { svc, tenant, conn, chatId, tgUserId, actor: `telegram:${conn.userId}` };
}
async function limited(svc: Services, name: string, key: string, limit: number): Promise<boolean> {
  try { await rateLimit(svc, name, key, limit, 60); return false; } catch (e) { if (e instanceof HttpError) return true; return false; }
}

/* ---------------- entry ---------------- */
export async function processUpdate(svc: Services, u: TgUpdate): Promise<void> {
  try {
    if (u.message) await onMessage(svc, u.message);
    else if (u.callback_query) await onCallback(svc, u.callback_query);
  } catch (e) { console.error("[telegram] update failed:", e instanceof Error ? e.message : e); }
}

async function onMessage(svc: Services, m: NonNullable<TgUpdate["message"]>): Promise<void> {
  if (m.from?.is_bot) return;
  const chatId = String(m.chat.id);
  const text = cleanText(m.text ?? "", MAX_INPUT);
  if (!text) return;
  if (await limited(svc, "tg-chat", chatId, 20)) return;
  if (m.chat.type !== "private") { await say({ svc, chatId }, "I only work in private chats. Message me directly."); return; }
  const tgUserId = String(m.from?.id ?? m.chat.id);

  const start = /^\/start(?:@\w+)?(?:[ \t]+(\S+))?$/i.exec(text.split("\n")[0]);
  if (start) {
    if (start[1]) return linkChat(svc, chatId, start[1], m.from?.username);
    const b = await loadContext(svc, chatId, tgUserId);
    if (b) await say(b, `Welcome back! You're connected to ${oneLine(b.tenant.name, 60)}.\n\n${HELP}`);
    return;
  }
  const b = await loadContext(svc, chatId, tgUserId);
  if (!b) return;

  const cmd = /^\/(\w{1,32})(?:@\w+)?(?:[ \t]+([\s\S]*))?$/.exec(text);
  try {
    if (cmd) return await command(b, cmd[1].toLowerCase(), (cmd[2] ?? "").trim());
    if (isPaymentIntent(text)) return await refusePayment(b);
    const oi = matchOrderIntent(text);
    if (oi) return await proposeOrderStatus(b, oi.ref, oi.status);
    await askAssistant(b, text);
  } catch (e) { await failed(b, e); }
}

async function refusePayment(b: B) {
  await audit(b.svc, b.tenant.id, b.actor, "telegram", "payment_refused");
  await say(b, PAYMENT_REFUSAL);
}
async function failed(b: B, e: unknown) {
  console.error("[telegram] command failed:", e instanceof Error ? e.message : e);
  await say(b, e instanceof HttpError && e.status < 500 ? `Sorry — ${oneLine(e.message, 160)}` : "Sorry, I couldn't do that right now. Please try again in a moment.");
}

/* ---------------- linking ---------------- */
async function linkChat(svc: Services, chatId: string, code: string, username?: string) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(code)) return void (await say({ svc, chatId }, "That link code doesn't look right. Press “Connect” in your admin panel for a fresh one."));
  const r = await consumeLinkCode(svc, code);
  if (!r.ok) {
    const why = r.reason === "expired" ? "That link code has expired (codes last 10 minutes)." : r.reason === "used" ? "That link code was already used." : "I don't recognise that link code.";
    return void (await say({ svc, chatId }, `${why} Open your admin panel → Integrations → Telegram and press “Connect” to get a new one.`));
  }
  const admin = await adminUser(svc, r.tenantId, r.userId);
  const tenant = await tenantById(svc, r.tenantId);
  if (!admin || !tenant) return void (await say({ svc, chatId }, "That account doesn't have admin access to a store any more."));
  const { replacedOtherStore } = await connectChat(svc, r.tenantId, r.userId, chatId, username);
  await audit(svc, r.tenantId, `user:${r.userId}`, "telegram", "linked", { replacedOtherStore });
  await say({ svc, chatId }, `✅ Connected to ${oneLine(tenant.name, 60)} as ${oneLine(admin.name, 40)}.${replacedOtherStore ? "\n(This chat was linked to another store before; it now follows this one.)" : ""}\n\n${HELP}`);
}

/* ---------------- commands ---------------- */
async function command(b: B, name: string, arg: string) {
  if (PAY_CMDS.has(name)) return refusePayment(b);
  await audit(b.svc, b.tenant.id, b.actor, "telegram", "command", { name: oneLine(name, 20) });
  switch (name) {
    case "help": case "start": return void (await say(b, HELP));
    case "today": return today(b);
    case "sales": return sales(b);
    case "lowstock": return lowStockList(b);
    case "sync": return sync(b);
    case "order": return showOrder(b, arg);
    case "ship": return proposeOrderStatus(b, arg, "shipped");
    case "cancel": return proposeOrderStatus(b, arg, "cancelled");
    case "stock": return proposeStock(b, arg);
    default: return void (await say(b, "I don't know that command. Try /help."));
  }
}

async function today(b: B) {
  const s = await orderStats(b.svc, b.tenant, { sinceDays: 1 });
  await say(b, `📊 Last 24 h\nOrders: ${s.orders}\nRevenue: ${money(s.revenue, b.tenant.config.currency)}\nPending: ${s.pending}`);
}
async function sales(b: B) {
  const s = await orderStats(b.svc, b.tenant, { sinceDays: 7 });
  const days = s.byDay.slice(-7).map((d) => `${d.day.slice(5)}: ${d.orders} · ${money(d.revenue, b.tenant.config.currency)}`).join("\n");
  await say(b, `📈 Last 7 days\nOrders: ${s.orders} · Revenue: ${money(s.revenue, b.tenant.config.currency)}\n${days}`.trim());
}
async function lowStockList(b: B) {
  const rows = await lowStock(b.svc, b.tenant, 5);
  if (!rows.length) return void (await say(b, "✅ Nothing is running low."));
  const lines = rows.slice(0, 15).map((r) => `• ${oneLine(r.title, 50)} (${r.variantId}) – ${r.stock} left`);
  await say(b, `⚠️ Low stock (${rows.length})\n${lines.join("\n")}${rows.length > 15 ? `\n…and ${rows.length - 15} more` : ""}`);
}
async function sync(b: B) {
  const s = await refreshCatalog(b.svc, b.tenant);
  await say(b, s.live && !s.stale ? `✅ Catalogue is live: ${s.products} products (${s.sourceLabel}).` : `🔴 Catalogue problem (${s.sourceLabel}): ${oneLine(s.error ?? (s.stale ? "serving the last good copy" : "not live"), 200)}`);
}
async function showOrder(b: B, arg: string) {
  const ref = cleanOrderRef(arg);
  if (!ref) return void (await say(b, "Usage: /order <order number>"));
  const o = await getOrder(b.svc, b.tenant, ref);
  if (!o) return void (await say(b, `I can't find order #${ref}.`));
  const items = o.lines.slice(0, 5).map((l) => `${oneLine(l.title, 40)}${l.variantLabel ? ` (${oneLine(l.variantLabel, 20)})` : ""} ×${l.qty}`).join(", ");
  const text = `#${o.number} · ${o.status} · payment: ${o.paymentStatus}\n${money(o.total, o.currency)} · ${o.paymentMethod.toUpperCase()}\n${items}${o.lines.length > 5 ? " …" : ""}\nShip to: ${oneLine(o.address.city, 40)}, ${oneLine(o.address.state, 30)}`;
  const row: NotifyButton[] = [];
  if (o.status === "pending" || o.status === "paid") row.push({ text: "Processing", data: `p:pr:${o.number}`.slice(0, 64) });
  if (["pending", "paid", "processing"].includes(o.status)) row.push({ text: "Shipped", data: `p:sh:${o.number}`.slice(0, 64) });
  if (o.status === "shipped") row.push({ text: "Delivered", data: `p:dl:${o.number}`.slice(0, 64) });
  if (!["delivered", "cancelled", "refunded"].includes(o.status)) row.push({ text: "Cancel order", data: `p:cx:${o.number}`.slice(0, 64) });
  await say(b, text, row.length ? [row] : undefined);
}

/* ---------------- write proposals (always confirm) ---------------- */
async function confirmPrompt(b: B, kind: "order_status" | "stock_adjust" | "draft_copy", payload: unknown, summary: string, detail = "") {
  const token = await createPending(b.svc, { tenantId: b.tenant.id, userId: b.conn.userId, chatId: b.chatId, tgUserId: b.tgUserId, kind, payload, summary });
  await audit(b.svc, b.tenant.id, b.actor, "telegram", "action_proposed", { kind });
  await say(b, `${summary}${detail ? `\n\n${detail}` : ""}\n\nNothing changes until you confirm (valid 10 minutes).`, [[{ text: "✅ Confirm", data: `ok:${token}` }, { text: "❌ Cancel", data: `no:${token}` }]]);
}
async function proposeOrderStatus(b: B, refRaw: string, status: OrderStatus) {
  if (!ALLOWED_STATUS.has(status)) return refusePayment(b);
  const ref = cleanOrderRef(refRaw);
  if (!ref) return void (await say(b, "Which order? Example: /ship 1001"));
  const o = await getOrder(b.svc, b.tenant, ref);
  if (!o) return void (await say(b, `I can't find order #${ref}.`));
  if (o.status === status) return void (await say(b, `Order #${o.number} is already ${status}.`));
  await confirmPrompt(b, "order_status", { orderId: o.id, number: o.number, status }, `Mark order #${o.number} (${money(o.total, o.currency)}) as ${status}? Currently: ${o.status}.`);
}
async function proposeStock(b: B, arg: string) {
  const m = /^(\S+)\s+(\S+)\s+([+\-=])\s*(\d{1,6})$/.exec(arg);
  if (!m || !SAFE_ID.test(m[1]) || !SAFE_ID.test(m[2])) return void (await say(b, "Usage: /stock <productId> <variantId> +5 | -2 | =10"));
  const n = Number(m[4]);
  const payload = m[3] === "=" ? { productId: m[1], variantId: m[2], set: n } : { productId: m[1], variantId: m[2], delta: m[3] === "-" ? -n : n };
  await confirmPrompt(b, "stock_adjust", payload, m[3] === "=" ? `Set stock of ${m[1]} / ${m[2]} to ${n}?` : `Change stock of ${m[1]} / ${m[2]} by ${m[3]}${n}?`);
}

/* ---------------- assistant (free text) ---------------- */
const copyPatch = z.object({
  title: z.string().max(300).optional(), shortDescription: z.string().max(600).optional(), description: z.string().max(6000).optional(),
  seoTitle: z.string().max(200).optional(), seoDescription: z.string().max(400).optional(), tags: z.array(z.string().max(40)).max(20).optional(),
}).strict();
async function askAssistant(b: B, text: string) {
  let res;
  try { res = await runAdminAssistant(b.svc, b.tenant, { messages: [{ role: "user", content: text }], context: { page: "telegram" } }); }
  catch (e) { console.error("[telegram] assistant failed:", e instanceof Error ? e.message : e); return void (await say(b, "The assistant isn't available right now. Try a command like /today or /help.")); }
  await audit(b.svc, b.tenant.id, b.actor, "telegram", "assistant_query");
  await say(b, cleanText(res.reply || "I don't have an answer for that.", 3000));
  // Proposals become drafts ONLY after an explicit confirm. Everything else stays a suggestion for the admin panel.
  let others = 0, shown = 0;
  for (const p of res.proposals ?? []) for (const op of p.ops) {
    if (op.op !== "set_product_copy" || shown >= 3) { if (op.op !== "note") others++; continue; }
    const patch = copyPatch.safeParse(Object.fromEntries(Object.entries(op.patch ?? {}).filter(([, v]) => v !== undefined)));
    if (!patch.success || !SAFE_ID.test(String(op.productId))) { others++; continue; }
    shown++;
    const preview = Object.entries(patch.data).map(([k, v]) => `${k}: ${oneLine(Array.isArray(v) ? v.join(", ") : String(v), 160)}`).join("\n");
    await confirmPrompt(b, "draft_copy", { productId: op.productId, patch: patch.data }, `Save a DRAFT of new copy for product ${op.productId}? (Not published.)`, preview);
  }
  if (others) await say(b, `I also have ${others} suggested change(s) that need the admin panel to review.`);
}

/* ---------------- callbacks ---------------- */
async function onCallback(svc: Services, q: NonNullable<TgUpdate["callback_query"]>): Promise<void> {
  const chat = q.message?.chat ?? { id: q.from.id, type: "private" };
  const chatId = String(chat.id), tgUserId = String(q.from.id);
  if (chat.type !== "private") { await answerCallback(svc, q.id); return; }
  if (await limited(svc, "tg-chat", chatId, 30)) { await answerCallback(svc, q.id, "Slow down a little."); return; }
  const data = cleanText(q.data ?? "", 64);
  const b = await loadContext(svc, chatId, tgUserId);
  if (!b) { await answerCallback(svc, q.id); return; }
  try {
    let m: RegExpExecArray | null;
    if ((m = /^(ok|no):([A-Za-z0-9_-]{8,40})$/.exec(data))) {
      const note = await resolvePending(b, m[2], m[1] === "ok");
      await answerCallback(svc, q.id, note);
    } else if ((m = /^o:(.{1,40})$/.exec(data))) { await answerCallback(svc, q.id); await showOrder(b, m[1]); }
    else if ((m = /^p:(pr|sh|dl|cx):(.{1,40})$/.exec(data))) { await answerCallback(svc, q.id); await proposeOrderStatus(b, m[2], TG_STATUS[m[1]]); }
    else if (data === "ls") { await answerCallback(svc, q.id); await lowStockList(b); }
    else if (data === "sy") { await answerCallback(svc, q.id); await sync(b); }
    else await answerCallback(svc, q.id);
  } catch (e) { await answerCallback(svc, q.id); await failed(b, e); }
}

/** Confirm / cancel. Refuses anything that doesn't match chat + telegram user + tenant + admin, is expired or already used. */
async function resolvePending(b: B, token: string, confirm: boolean): Promise<string> {
  const p = await claimPending(b.svc, token, b.chatId, b.tgUserId);
  if (!p || p.tenantId !== b.tenant.id || p.userId !== b.conn.userId) {
    await audit(b.svc, b.tenant.id, b.actor, "telegram", "confirm_refused");
    await say(b, "That confirmation isn't valid any more (expired, already used, or not yours). Ask me again if you still want it.");
    return "Not valid";
  }
  if (!confirm) { await audit(b.svc, b.tenant.id, b.actor, "telegram", "action_cancelled", { kind: p.kind }); await say(b, "Cancelled. Nothing was changed."); return "Cancelled"; }
  try {
    const msg = await execute(b, p);
    await audit(b.svc, b.tenant.id, b.actor, "telegram", "action_confirmed", { kind: p.kind });
    await say(b, msg);
    return "Done";
  } catch (e) {
    await audit(b.svc, b.tenant.id, b.actor, "telegram", "action_failed", { kind: p.kind });
    await failed(b, e);
    return "Failed";
  }
}

async function execute(b: B, p: PendingRow): Promise<string> {
  const x = p.payload ?? {};
  switch (p.kind) {
    case "order_status": {
      if (!ALLOWED_STATUS.has(x.status) || typeof x.orderId !== "string") throw new HttpError(400, "bad_action", "that action is no longer valid");
      const o = await updateOrderStatus(b.svc, b.tenant, x.orderId, x.status, b.actor);
      return `✅ Order #${o.number} is now ${o.status}.`;
    }
    case "stock_adjust": {
      if (!SAFE_ID.test(String(x.productId)) || !SAFE_ID.test(String(x.variantId))) throw new HttpError(400, "bad_action", "that action is no longer valid");
      const change = Number.isInteger(x.set) && x.set >= 0 ? { set: x.set as number } : Number.isInteger(x.delta) ? { delta: x.delta as number } : null;
      if (!change) throw new HttpError(400, "bad_action", "that action is no longer valid");
      const r = await adjustStock(b.svc, b.tenant, x.productId, x.variantId, change, "telegram", b.actor);
      return `✅ Stock updated${r.stock == null ? "" : `: now ${r.stock}`}.`;
    }
    case "draft_copy": {
      const patch = copyPatch.safeParse(x.patch);
      if (!patch.success || !SAFE_ID.test(String(x.productId))) throw new HttpError(400, "bad_action", "that action is no longer valid");
      await putDoc(b.svc, b.tenant.id, `draft:product_copy:${x.productId}`, { patch: patch.data, by: b.conn.userId, via: "telegram", at: new Date().toISOString() });
      return "✅ Saved as a draft. Review and publish it in the admin panel.";
    }
    default: throw new HttpError(400, "bad_action", "unknown action");
  }
}
