import type { Services } from "../services.js";
import type { NotifyChannel, NotifyMessage, SendResult } from "./channel.js";
import { escapeAndCap } from "./text.js";
import { connectionsFor, deleteConnectionByChat } from "./store.js";

export const TG_API = "https://api.telegram.org";
const TIMEOUT_MS = 8000;

export interface TgConfig { token: string; username: string; secret: string }
/** All three env values must exist for the integration to work (the secret is mandatory: the webhook never fails open). */
export function tgConfig(svc: Services): TgConfig | null {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_BOT_USERNAME: username, TELEGRAM_WEBHOOK_SECRET: secret } = svc.env;
  if (!token || !username || !secret) return null;
  return { token, username: username.replace(/^@/, ""), secret };
}
export const missingConfig = (svc: Services): string[] => {
  const e = svc.env, out: string[] = [];
  if (!e.TELEGRAM_BOT_TOKEN) out.push("TELEGRAM_BOT_TOKEN");
  if (!e.TELEGRAM_BOT_USERNAME) out.push("TELEGRAM_BOT_USERNAME");
  if (!e.TELEGRAM_WEBHOOK_SECRET) out.push("TELEGRAM_WEBHOOK_SECRET");
  return out;
};

export interface TgResult { ok: boolean; status: number; description?: string; result?: any }

/** Calls the Bot API. The URL contains the token, so it is never logged. Never throws. */
export async function tgCall(svc: Services, method: string, body: Record<string, unknown>): Promise<TgResult> {
  const token = svc.env.TELEGRAM_BOT_TOKEN;
  if (!token) return { ok: false, status: 0, description: "not_configured" };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${TG_API}/bot${token}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal, redirect: "manual",
    });
    let j: any = null;
    try { j = await res.json(); } catch { /* not json */ }
    if (!res.ok || !j?.ok) console.error(`[telegram] ${method} failed: ${res.status} ${String(j?.description ?? "").slice(0, 120)}`);
    return { ok: !!(res.ok && j?.ok), status: res.status, description: j?.description, result: j?.result };
  } catch (e) {
    console.error(`[telegram] ${method} error: ${e instanceof Error ? e.name : "unknown"}`);
    return { ok: false, status: 0, description: "network_error" };
  } finally { clearTimeout(timer); }
}

function keyboard(m: NotifyMessage) {
  if (!m.buttons?.length) return undefined;
  const rows = m.buttons.map((row) => row.filter((b) => b.text && (b.data || b.url)).map((b) =>
    b.url ? { text: b.text.slice(0, 60), url: b.url } : { text: b.text.slice(0, 60), callback_data: String(b.data).slice(0, 64) })).filter((r) => r.length);
  return rows.length ? { inline_keyboard: rows } : undefined;
}

/** Sends one message to one chat. Plain text in, HTML-escaped on the wire. Drops the connection if the user blocked the bot. */
export async function sendToChat(svc: Services, chatId: string, m: NotifyMessage): Promise<TgResult> {
  const r = await tgCall(svc, "sendMessage", {
    chat_id: chatId, text: escapeAndCap(m.text), parse_mode: "HTML", disable_web_page_preview: true, reply_markup: keyboard(m),
  });
  if (!r.ok && r.status === 403) await deleteConnectionByChat(svc, chatId).catch(() => {});
  return r;
}
export const answerCallback = (svc: Services, id: string, text?: string) =>
  tgCall(svc, "answerCallbackQuery", { callback_query_id: id, ...(text ? { text: text.slice(0, 190) } : {}) });

export class TelegramChannel implements NotifyChannel {
  readonly name = "telegram";
  constructor(private svc: Services) {}
  async send(tenantId: string, to: string[] | "all-admins", message: NotifyMessage): Promise<SendResult> {
    if (!tgConfig(this.svc)) return { sent: 0, failed: 0, skipped: "not_configured" };
    const conns = await connectionsFor(this.svc, tenantId, to);
    if (!conns.length) return { sent: 0, failed: 0, skipped: "no_recipients" };
    const results = await Promise.all(conns.map((c) => sendToChat(this.svc, c.chatId, message).catch(() => ({ ok: false } as TgResult))));
    const sent = results.filter((r) => r.ok).length;
    return { sent, failed: results.length - sent };
  }
}
