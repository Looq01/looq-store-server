import type { Services } from "../services.js";

export interface MailMessage {
  to: string; subject: string; text: string; html?: string;
  /** Sender display name (usually the shop's name). The address always stays MAIL_FROM's, so SPF/DKIM stay aligned. */
  fromName?: string;
  /** Where replies go: the shop's contact address for shopper mail, the shopper for owner notifications. */
  replyTo?: string;
  /** Short label for the mail provider's logs (verify, reset, order-confirmation...). */
  tag?: string;
}
export interface OutboxEntry { at: string; to: string; subject: string; text: string }

const OUTBOX_MAX = 20;
const outbox: OutboxEntry[] = [];

/** Last mails sent by the console mailer (development only). Used by GET /api/dev/outbox for smoke tests. */
export function devOutbox(): OutboxEntry[] { return outbox.slice().reverse(); }
export function clearDevOutbox(): void { outbox.length = 0; }

const isDev = (svc: Services) => svc.env.NODE_ENV === "development";
const cleanEmail = (e?: string) => { const v = (e ?? "").trim(); return /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v) ? v : ""; };
/** "Shop name <hello@looqstore.com>": the display name is the shop, the address is always the verified sending address. */
function fromHeader(mailFrom: string, name?: string): string {
  const addr = mailFrom.match(/<([^>]+)>/)?.[1] ?? mailFrom.trim();
  const display = (name ?? mailFrom.replace(/<[^>]*>/, "")).replace(/["<>\r\n\\]/g, "").trim().slice(0, 70);
  return display ? `"${display}" <${addr}>` : addr;
}
const maskEmail = (e: string) => e.replace(/^(.).*(@.*)$/, "$1***$2");

/**
 * Sends one transactional email. MAILER=console (default) logs it; MAILER=resend posts to Resend's HTTP API.
 * Never put passwords in a mail body. Throws on delivery failure: callers that must not leak timing/existence run it in `background()`.
 */
export async function sendMail(svc: Services, m: MailMessage): Promise<void> {
  const mailer = (svc.env.MAILER ?? "console").toLowerCase();
  if (mailer === "resend") {
    if (!svc.env.RESEND_API_KEY || !svc.env.MAIL_FROM) throw new Error("MAILER=resend needs RESEND_API_KEY and MAIL_FROM");
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${svc.env.RESEND_API_KEY}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        from: fromHeader(svc.env.MAIL_FROM, m.fromName), to: [m.to], subject: m.subject, text: m.text,
        ...(m.html ? { html: m.html } : {}),
        ...(cleanEmail(m.replyTo ?? svc.env.MAIL_REPLY_TO) ? { reply_to: cleanEmail(m.replyTo ?? svc.env.MAIL_REPLY_TO) } : {}),
        ...(m.tag ? { tags: [{ name: "type", value: m.tag.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256) }] } : {}),
      }),
    });
    if (!res.ok) throw new Error(`resend responded ${res.status}`);
    return;
  }
  if (isDev(svc)) {
    outbox.push({ at: new Date().toISOString(), to: m.to, subject: m.subject, text: m.text });
    while (outbox.length > OUTBOX_MAX) outbox.shift();
    const link = m.text.match(/https?:\/\/\S+/)?.[0];
    console.log(`[mail:console] to=${m.to} subject="${m.subject}"${link ? ` link=${link}` : ""}`);
  } else {
    console.log(`[mail:console] to=${maskEmail(m.to)} (body not logged outside development)`);
  }
}
