/**
 * The onboarding chat on looqstore.com. Stateless: nothing about a conversation is stored; the browser sends the last
 * few messages each time. Engines, in order: Cloudflare Workers AI (free daily allowance, capped globally per UTC day),
 * then deterministic keyword answers. Whatever the model says is sanitised before it leaves (no HTML, only our own links).
 */
import type { Services } from "../services.js";
import { HttpError } from "../http/errors.js";
import { basicAnswer, detectTopic, factSheet, pricingFor, suggestionsFor, SYSTEM_RULES, supportEmail } from "./knowledge.js";

export const MODEL = "@cf/meta/llama-3.1-8b-instruct";
export const MAX_HISTORY = 16;
export const MAX_REPLY_CHARS = 700;
export const AI_DAILY_CAP = 400;       // global Workers AI calls per UTC day (free tier headroom)
export const IP_DAILY_CAP = 150;       // chat messages per IP per UTC day

export interface ChatMsg { role: "user" | "assistant"; content: string }
export interface ChatReply { reply: string; suggestions: string[]; mode: "ai" | "basic" }

const day = () => new Date().toISOString().slice(0, 10);
const secondsToMidnightUtc = () => { const n = new Date(); return Math.max(1, Math.ceil((Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1) - n.getTime()) / 1000)); };

/** Expiring counter in D1 (an atomic upsert; D1's free daily writes are 100x KV's). Returns the new count. */
export async function bumpCounter(svc: Services, key: string, ttlSec: number): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  if (Math.random() < 0.01) await svc.db.run("DELETE FROM counters WHERE exp < ?", now).catch(() => {});
  const r = await svc.db.first<{ n: number }>(
    "INSERT INTO counters (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = CASE WHEN counters.exp < ? THEN 1 ELSE counters.n + 1 END, exp = CASE WHEN counters.exp < ? THEN excluded.exp ELSE counters.exp END RETURNING n",
    key, now + ttlSec, now, now,
  ).catch(() => null);
  return Number(r?.n ?? 0);
}
const bump = (svc: Services, key: string) => bumpCounter(svc, `${key}:${day()}`, secondsToMidnightUtc() + 3600);

/** Per-IP per-minute cap (D1, not KV). Throws 429. */
export async function ipMinuteLimit(svc: Services, ip: string, limit: number): Promise<void> {
  const bucket = Math.floor(Date.now() / 60_000);
  if ((await bumpCounter(svc, `ob:chat:min:${ip}:${bucket}`, 120)) > limit) {
    const s = 60 - (Math.floor(Date.now() / 1000) % 60);
    throw new HttpError(429, "rate_limited", "Too many messages. Please wait a moment.", { retryAfterSeconds: s }, { "Retry-After": String(s) });
  }
}

/** Per-IP daily message cap. Throws 429 when used up. */
export async function ipDailyLimit(svc: Services, ip: string): Promise<void> {
  if ((await bump(svc, `ob:chat:ip:${ip}`)) > IP_DAILY_CAP) {
    const s = secondsToMidnightUtc();
    throw new HttpError(429, "rate_limited", "You've reached today's chat limit. Please come back tomorrow, or email support.", { retryAfterSeconds: s }, { "Retry-After": String(s) });
  }
}

/* ------------------------------ what visitors must not paste ------------------------------ */
const EMAIL_RE = /[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}/i;
const looksLikeCard = (t: string) => /\b(?:\d[ -]?){13,19}\b/.test(t);
const looksLikeSecret = (t: string) =>
  /\b(password|passwd|pwd|passcode|pin|cvv|cvc)\b\s*(is|=|:)\s*\S{3,}/i.test(t) || /\b(password|passwd|pwd|passcode)\s+\S*\d\S*/i.test(t)
  || /\b(otp|code|verification)\b[^.\n]{0,20}\b\d{4,8}\b/i.test(t) || /^\s*\d{4,8}\s*$/.test(t);

/** Long digit runs are never needed to answer a question about looq: drop them before anything is sent to a model. */
const redact = (t: string) => t.replace(/(?:\d[ -]?){6,}/g, "[number removed]");

function guard(text: string): string | null {
  if (looksLikeCard(text) || looksLikeSecret(text)) return "Please don't share passwords, card numbers, PINs or OTP codes here. I can't use them and never need them. Your password isn't needed to start, and payment happens on the secure checkout page.";
  if (EMAIL_RE.test(text)) return 'Thanks! No need to type your email here. Tap "Create my shop": it asks for your store name and email, sends you a 6-digit code, then opens secure checkout.';
  return null;
}

/* ------------------------------ output sanitising ------------------------------ */
const ALLOWED_HOST = (host: string) => host === "looqstore.com" || host.endsWith(".looqstore.com");
function linkAllowed(raw: string): boolean {
  const m = raw.replace(/^[a-z]+:\/\//i, "").replace(/[.,;:!?)\]'"]+$/, "");
  const host = m.split(/[/?#]/)[0].toLowerCase().replace(/^www\./, "");
  const path = m.slice(host.length);
  if (/^[a-z]+:\/\//i.test(raw) && !/^https?:\/\//i.test(raw)) return false;
  if (ALLOWED_HOST(host)) return true;
  return host === "github.com" && /^\/looq01(\/|$)/i.test(path.split(/[?#]/)[0]);
}
const TLDS = "com|net|org|io|in|co|app|dev|ai|me|xyz|info|biz|store|shop|online|site|link|ly|gg|tv|to|us|uk|de|fr|ru|cn|tk|ml|ga|cf|gq|top|club|live|vip|cc|ws";
// scheme URLs, www. hosts, or bare domains (optionally with a path)
const URL_RE = new RegExp(String.raw`(?:\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"')\]]+)|(?:\bwww\.[^\s<>"')\]]+)|(?:\b(?:[a-z0-9-]+\.)+(?:${TLDS})\b(?:\/[^\s<>"')\]]*)?)`, "gi");

export function sanitizeReply(input: string, keepEmail = ""): string {
  let t = String(input ?? "");
  t = t.replace(/<(script|style)\b[\s\S]*?(<\/\1\s*>|$)/gi, " ").replace(/<[^>]*>/g, " ").replace(/[<>]/g, "");                  // no HTML
  t = t.replace(/\[([^\]]{0,200})\]\((?:[^)]{0,500})\)/g, "$1");           // markdown links: keep the text, drop the target
  t = t.replace(/[*_`#]+/g, "");                                           // no markdown emphasis
  t = t.replace(/\b(?:javascript|data|vbscript):\S*/gi, "");
  // keep an address's own e-mail domain intact: only judge hosts that are not part of an e-mail
  t = t.replace(/[^\s@<>"']+@[^\s@<>"']+/g, (m) => (/@(?:[a-z0-9-]+\.)*looqstore\.com$/i.test(m.replace(/[.,;:!?)]+$/, "")) || (!!keepEmail && m.replace(/[.,;:!?)]+$/, "").toLowerCase() === keepEmail.toLowerCase()) ? m : ""));
  t = t.replace(URL_RE, (m) => (linkAllowed(m) ? m : ""));
  t = t.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").replace(/ +([.,;:!?])/g, "$1").trim();
  if (t.length > MAX_REPLY_CHARS) {
    const cut = t.slice(0, MAX_REPLY_CHARS);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
    t = end > 300 ? cut.slice(0, end + 1) : `${cut.replace(/\s+\S*$/, "")}…`;
  }
  return t;
}

/* ------------------------------ engines ------------------------------ */
async function askModel(svc: Services, system: string, history: ChatMsg[]): Promise<string | null> {
  const ai = svc.env.AI;
  if (!ai) return null;
  // the global daily allowance: when it is used up, everyone gets the keyword answers until tomorrow
  if ((await bump(svc, "ob:ai")) > AI_DAILY_CAP) return null;
  try {
    const out = await Promise.race([
      ai.run(MODEL, { messages: [{ role: "system", content: system }, ...history.map((m) => ({ role: m.role, content: redact(m.content) }))], max_tokens: 250, temperature: 0.3 }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 15_000)),
    ]) as { response?: unknown } | string | null;
    const text = typeof out === "string" ? out : typeof out?.response === "string" ? out.response : "";
    return text.trim() || null;
  } catch (e) {
    console.error("[onboard-chat] workers ai failed:", e instanceof Error ? e.message : "error");
    return null;
  }
}

export async function chatReply(svc: Services, messagesIn: ChatMsg[], opts: { country: string; page?: string }): Promise<ChatReply> {
  // a rolling window: older messages are silently dropped, and the model always answers the latest visitor message
  let history = messagesIn.slice(-MAX_HISTORY);
  while (history.length && history[history.length - 1].role !== "user") history = history.slice(0, -1);
  while (history.length && history[0].role !== "user") history = history.slice(1);
  const last = history[history.length - 1]?.content ?? "";
  const topic = detectTopic(last);
  const p = await pricingFor(svc, opts.country);

  const warned = guard(last);
  if (warned) return { reply: warned, suggestions: suggestionsFor("signup"), mode: "basic" };

  const page = opts.page ? opts.page.replace(/[^\w/.#?=&-]/g, "").slice(0, 60) : "";
  const raw = history.length ? await askModel(svc, `${SYSTEM_RULES}\n\n${factSheet(svc, p, page)}`, history) : null;
  const clean = raw ? sanitizeReply(raw, supportEmail(svc)) : "";
  if (clean.length >= 2) return { reply: clean, suggestions: suggestionsFor(topic), mode: "ai" };

  const b = basicAnswer(svc, p, last);
  return { reply: sanitizeReply(b.reply, supportEmail(svc)) || `Please email ${supportEmail(svc)}.`, suggestions: suggestionsFor(b.topic), mode: "basic" };
}
