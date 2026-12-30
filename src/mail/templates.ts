import type { MailMessage } from "./index.js";

/*
 * Transactional e-mail layout. Built for inboxes, not browsers:
 *  - table layout + inline styles (Gmail strips <style>, Outlook ignores most CSS)
 *  - a "bulletproof" button (the link fills a coloured table cell, so it is clickable in Outlook too) and the raw link under it
 *  - hidden preheader text (the grey line inboxes show next to the subject)
 *  - always a plain-text part with the same content (missing text parts are a spam signal)
 *  - at most one small hosted logo, no tracking pixels, no URL shorteners; links point at looqstore.com or github.com/Looq01
 */

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const INK = "#111111";
const MUTED = "#5f6368";

export interface MailRow { label: string; value: string; strong?: boolean }
interface LayoutOpts {
  store: string;
  preheader: string;
  heading: string;
  lines: string[];
  cta?: { label: string; url: string };
  rows?: MailRow[];          // a small two-column table (order lines, totals)
  after?: string[];          // paragraphs after the button / table
  foot?: string;             // why the reader got this e-mail
  code?: string;             // a one-time code, shown big and boxed at the very top
  logoUrl?: string;          // a hosted logo image shown in the header (platform emails); falls back to the store name text
  // a light brand strip at the bottom (kept text-only for deliverability). A point may be a real https link so bare domains aren't auto-linked as http.
  promo?: { title: string; body: string; points?: (string | { text: string; href: string })[]; cta?: { label: string; url: string } };
}

function layout(o: LayoutOpts): { text: string; html: string } {
  const foot = o.foot ?? "If you didn't expect this email, you can safely ignore it.";
  const text = [
    o.heading, "",
    ...(o.code ? [`Your code: ${o.code}`, ""] : []),
    ...o.lines.flatMap((l) => [l, ""]),
    ...(o.rows?.length ? [...o.rows.map((r) => `${r.label}: ${r.value}`), ""] : []),
    ...(o.cta ? [`${o.cta.label}:`, o.cta.url, ""] : []),
    ...(o.after ?? []).flatMap((l) => [l, ""]),
    ...(o.promo ? [`— ${o.promo.title} —`, o.promo.body, ...(o.promo.points ?? []).map((pt) => (typeof pt === "string" ? `• ${pt}` : `• ${pt.text} (${pt.href})`)), ...(o.promo.cta ? [`${o.promo.cta.label}: ${o.promo.cta.url}`] : []), ""] : []),
    "--", foot, `${o.store} · sent with looq store (looqstore.com)`,
  ].join("\n");

  const p = (t: string) => `<p style="margin:0 0 14px;font-family:${FONT};font-size:16px;line-height:24px;color:${INK}">${esc(t)}</p>`;
  const button = o.cta ? `
<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:24px 0 8px">
  <tr><td align="center" bgcolor="${INK}" style="border-radius:10px">
    <a href="${esc(o.cta.url)}" target="_blank" style="display:inline-block;padding:14px 26px;font-family:${FONT};font-size:16px;font-weight:600;line-height:20px;color:#ffffff;text-decoration:none;border-radius:10px">${esc(o.cta.label)}</a>
  </td></tr>
</table>
<p style="margin:0 0 18px;font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED}">Button not working? Copy this link into your browser:<br><a href="${esc(o.cta.url)}" target="_blank" style="color:${INK};word-break:break-all">${esc(o.cta.url)}</a></p>` : "";
  // a big, boxed one-time code at the very top — the one thing the reader wants, impossible to miss
  const codeBox = o.code ? `
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 22px">
  <tr><td align="center" style="padding:20px 16px;background:#f6f6f7;border:1px solid #e8e8e8;border-radius:12px">
    <div style="font-family:${FONT};font-size:12px;letter-spacing:1px;text-transform:uppercase;color:${MUTED};margin:0 0 8px">Your verification code</div>
    <div style="font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:38px;line-height:44px;font-weight:700;letter-spacing:10px;color:${INK}">${esc(o.code)}</div>
  </td></tr>
</table>` : "";
  // a light brand strip under the card: text only, one same-domain link, no images — keeps it inbox-safe
  const promo = o.promo ? `
<tr><td style="padding:16px 4px 0">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#ffffff;border:1px solid #eeeeee;border-radius:12px">
    <tr><td style="padding:18px 20px">
      <div style="font-family:${FONT};font-size:14px;font-weight:700;color:${INK};margin:0 0 6px">${esc(o.promo.title)}</div>
      <div style="font-family:${FONT};font-size:14px;line-height:21px;color:${MUTED};margin:0 0 ${o.promo.points?.length ? "10px" : "4px"}">${esc(o.promo.body)}</div>
      ${(o.promo.points ?? []).map((pt) => `<div style="font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED}">• ${typeof pt === "string" ? esc(pt) : `<a href="${esc(pt.href)}" target="_blank" style="color:${INK};text-decoration:none">${esc(pt.text)}</a>`}</div>`).join("")}
      ${o.promo.cta ? `<div style="margin:12px 0 0"><a href="${esc(o.promo.cta.url)}" target="_blank" style="font-family:${FONT};font-size:14px;font-weight:600;color:${INK};text-decoration:none">${esc(o.promo.cta.label)} &rarr;</a></div>` : ""}
    </td></tr>
  </table>
</td></tr>` : "";
  const table = o.rows?.length ? `
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:8px 0 18px;border-top:1px solid #e8e8e8">
  ${o.rows.map((r) => `<tr>
    <td style="padding:10px 0;border-bottom:1px solid #e8e8e8;font-family:${FONT};font-size:15px;line-height:22px;color:${r.strong ? INK : MUTED};${r.strong ? "font-weight:700;" : ""}">${esc(r.label)}</td>
    <td align="right" style="padding:10px 0 10px 12px;border-bottom:1px solid #e8e8e8;font-family:${FONT};font-size:15px;line-height:22px;color:${INK};white-space:nowrap;${r.strong ? "font-weight:700;" : ""}">${esc(r.value)}</td>
  </tr>`).join("")}
</table>` : "";

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(o.heading)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f5">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(o.preheader)}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f4f4f5">
  <tr><td align="center" style="padding:32px 16px">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px">
      <tr><td style="padding:0 4px 16px">${o.logoUrl
        ? `<img src="${esc(o.logoUrl)}" alt="${esc(o.store)}" width="193" height="63" style="display:block;border:0;outline:none;height:auto;max-width:193px">`
        : `<span style="font-family:${FONT};font-size:18px;font-weight:800;letter-spacing:-0.3px;color:${INK}">${esc(o.store)}</span>`}</td></tr>
      <tr><td style="background:#ffffff;border:1px solid #e8e8e8;border-radius:16px;padding:32px 28px">
        <h1 style="margin:0 0 18px;font-family:${FONT};font-size:24px;line-height:30px;font-weight:800;color:${INK}">${esc(o.heading)}</h1>
        ${codeBox}
        ${o.lines.map(p).join("\n        ")}
        ${table}
        ${button}
        ${(o.after ?? []).map(p).join("\n        ")}
      </td></tr>
      ${promo}
      <tr><td style="padding:18px 4px 0;font-family:${FONT};font-size:12px;line-height:18px;color:${MUTED}">${esc(foot)}<br>${esc(o.store)} · sent with <a href="https://looqstore.com" target="_blank" style="color:${MUTED}">looq store</a></td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
  return { text, html };
}

export function verifyEmailMail(store: string, to: string, name: string, url: string): MailMessage {
  const l = layout({
    store, preheader: `One click to confirm your email for ${store}.`, heading: "Confirm your email",
    lines: [`Hi ${name},`, `Thanks for joining ${store}. Please confirm this is your email address to finish setting up your account.`],
    cta: { label: "Confirm my email", url },
    after: ["The link works once and expires in 24 hours."],
    foot: `You're receiving this because this address was used to create an account at ${store}. If that wasn't you, ignore this email and no account will be activated.`,
  });
  return { to, subject: `Confirm your email for ${store}`, tag: "verify", ...l };
}

export function platformConfirmMail(storeName: string, to: string, name: string, address: string, url: string, payFirst = false): MailMessage {
  if (payFirst) {
    const l = layout({
      store: "looq store", preheader: `Confirm your email, then ${storeName} goes live at ${address}.`, heading: "Confirm your email",
      lines: [`Hi ${name},`, `Confirm this is your email address. Next you pay for your first month, and ${storeName} goes live at ${address} straight away.`],
      cta: { label: "Confirm my email", url },
      after: ["The link expires in 24 hours. Until then the address is held for you."],
      foot: "You're receiving this because this address was used to sign up at looqstore.com. If that wasn't you, ignore this email: nothing is created and nothing is charged.",
    });
    return { to, subject: `Confirm your email for ${storeName}`, tag: "platform-confirm", ...l };
  }
  const l = layout({
    store: "looq store", preheader: `Confirm your email and ${storeName} goes live at ${address}.`, heading: "Confirm your email to create your shop",
    lines: [`Hi ${name},`, `You're one click away from your shop ${storeName} at ${address}. Confirm this is your email address and we'll create it right away.`],
    cta: { label: "Confirm and create my shop", url },
    after: ["The link works once and expires in 24 hours. After that the address is released."],
    foot: "You're receiving this because this address was used to sign up at looqstore.com. If that wasn't you, ignore this email and no shop will be created.",
  });
  return { to, subject: `Confirm your email to create ${storeName}`, tag: "platform-confirm", ...l };
}

/** First payment confirmed: a plain confirmation (Razorpay sends its own payment receipt). */
export function planPaidMail(to: string, name: string, storeName: string, shopUrl: string, adminUrl: string, amount: string): MailMessage {
  const l = layout({
    store: "looq store", preheader: `Payment received. ${storeName} is live at ${shopUrl.replace(/^https?:\/\//, "")}.`, heading: "Payment received: your shop is live",
    lines: [`Hi ${name || "there"},`, `Thank you! We received ${amount} for the looq store Hosted plan, and ${storeName} is now open at ${shopUrl.replace(/^https?:\/\//, "")}.`,
      "Next: sign in to your admin and connect your Google Sheet, Excel or CSV file. Until then your shop shows sample products."],
    cta: { label: "Open my shop admin", url: adminUrl },
    after: ["Your plan renews monthly. You can see or cancel it any time in Settings, Plan & billing.", "Razorpay sends the payment receipt separately."],
    foot: "You're receiving this because you bought the looq store Hosted plan.",
  });
  return { to, subject: `Payment received: ${storeName} is live`, tag: "plan-paid", ...l };
}

const PLATFORM_LOGO = "https://looqstore.com/email-logo.png";
const AUTO_RENEW_PROMO = (autoRenewUrl: string) => ({
  title: "Never miss a renewal",
  body: "Save a card or set up UPI AutoPay and your plan renews by itself each month. It's optional, and you can stop it any time.",
  cta: { label: "Set up automatic renewal", url: autoRenewUrl },
});

/** First payment (or a manual renewal) confirmed: thanks, the shop is live / renewed, and an optional nudge to set up automatic renewal. */
export function paymentReceivedMail(o: { to: string; name: string; storeName: string; shopUrl: string; adminUrl: string; amount: string; paidUntil: string; autoRenewUrl: string; first: boolean }): MailMessage {
  const host = o.shopUrl.replace(/^https?:\/\//, "");
  const l = layout({
    store: "looq store", logoUrl: PLATFORM_LOGO,
    preheader: o.first ? `Payment received. ${o.storeName} is live at ${host}.` : `Payment received. ${o.storeName} is paid until ${o.paidUntil}.`,
    heading: o.first ? "Payment received: your shop is live" : "Payment received: your plan is renewed",
    lines: [`Hi ${o.name || "there"},`,
      o.first ? `Thank you! We received ${o.amount} for the looq store Hosted plan, and ${o.storeName} is now open at ${host}.` : `Thank you! We received ${o.amount} for the looq store Hosted plan.`,
      `${o.storeName} is paid until ${o.paidUntil}.`,
      "Want to stop thinking about renewals? Set up automatic renewal with a card or UPI AutoPay. Nothing is charged now: the first automatic charge happens when this month ends."],
    cta: { label: "Set up automatic renewal", url: o.autoRenewUrl },
    after: ["This is optional. If you skip it, we'll email you a one-click link to pay again before this month ends, and your shop never stops without warning.", "Razorpay sends the payment receipt separately."],
    foot: "You're receiving this because you bought the looq store Hosted plan.",
    ...(o.adminUrl ? { promo: { title: o.first ? "Next: add your products" : "Your shop admin", body: o.first ? "Sign in to your admin and connect your Google Sheet, Excel or CSV file. Until then your shop shows sample products." : "Orders, products and settings live in your admin.", cta: { label: "Open my shop admin", url: o.adminUrl } } } : {}),
  });
  return { to: o.to, subject: o.first ? `Payment received: ${o.storeName} is live` : `Payment received: ${o.storeName} is renewed`, tag: "plan-payment-received", ...l };
}

/** Manual payers: the paid month is about to end. One click creates a fresh one-time payment. */
export function renewalReminderMail(o: { to: string; name: string; storeName: string; days: number; endsOn: string; amount: string; payUrl: string; autoRenewUrl: string }): MailMessage {
  const when = o.days <= 1 ? "tomorrow" : `in ${o.days} days`;
  const l = layout({
    store: "looq store", logoUrl: PLATFORM_LOGO,
    preheader: `${o.storeName} renews ${when}. Pay ${o.amount} to keep your shop open.`, heading: `Your shop renews ${when}: pay now`,
    lines: [`Hi ${o.name || "there"},`, `Your looq store Hosted plan for ${o.storeName} runs until ${o.endsOn}. To keep your shop open, pay ${o.amount} + GST for the next month.`, "One click opens a secure payment page (card, UPI or QR). It takes a minute."],
    cta: { label: `Pay ${o.amount} now`, url: o.payUrl },
    after: ["If you don't pay, your shop keeps working for 3 more days after that date and then pauses. Nothing is deleted."],
    foot: "You're receiving this because you bought the looq store Hosted plan and pay month by month.",
    promo: AUTO_RENEW_PROMO(o.autoRenewUrl),
  });
  return { to: o.to, subject: `${o.storeName} renews ${when}: pay ${o.amount} to keep it open`, tag: "plan-renewal-reminder", ...l };
}

/** The paid month ended (still in the grace days), or the grace is over and the shop is paused. */
export function paymentDueMail(o: { to: string; name: string; storeName: string; paused: boolean; endedOn: string; pausesOn: string; amount: string; payUrl: string; autoRenewUrl: string; adminUrl: string }): MailMessage {
  const l = layout({
    store: "looq store", logoUrl: PLATFORM_LOGO,
    preheader: o.paused ? `${o.storeName} is paused. Pay ${o.amount} to open it again.` : `Payment due for ${o.storeName}. Your shop stays open until ${o.pausesOn}.`,
    heading: o.paused ? "Your shop is paused" : "Payment due: your plan has ended",
    lines: [`Hi ${o.name || "there"},`,
      o.paused ? `Your looq store Hosted plan for ${o.storeName} ended on ${o.endedOn} and the grace days are over, so your shop is paused. Your products and orders are safe.` : `Your looq store Hosted plan for ${o.storeName} ended on ${o.endedOn}. Your shop stays open until ${o.pausesOn}; after that it pauses.`,
      o.paused ? `Pay ${o.amount} + GST and it opens again straight away.` : `Pay ${o.amount} + GST to keep it open.`],
    cta: { label: o.paused ? `Pay ${o.amount} and reopen my shop` : `Pay ${o.amount} now`, url: o.payUrl },
    after: o.paused && o.adminUrl ? ["You can also pay from Settings, Plan & billing in your admin."] : [],
    foot: "You're receiving this because you bought the looq store Hosted plan and pay month by month.",
    promo: AUTO_RENEW_PROMO(o.autoRenewUrl),
  });
  return { to: o.to, subject: o.paused ? `${o.storeName} is paused: pay ${o.amount} to reopen it` : `Payment due for ${o.storeName}`, tag: o.paused ? "plan-paused" : "plan-payment-due", ...l };
}

export function alreadyRegisteredMail(store: string, to: string, resetUrl: string): MailMessage {
  const l = layout({
    store, preheader: `You already have an account at ${store}.`, heading: "You already have an account",
    lines: [`Someone, hopefully you, tried to sign up to ${store} with this email address, but an account already exists.`, "You can sign in as usual. If you've forgotten your password, you can choose a new one:"],
    cta: { label: "Reset my password", url: resetUrl },
    after: ["The link works once and expires in 1 hour."],
  });
  return { to, subject: `You already have an account at ${store}`, tag: "already-registered", ...l };
}

export function resetPasswordMail(store: string, to: string, url: string): MailMessage {
  const l = layout({
    store, preheader: `Choose a new password for ${store}. The link expires in 1 hour.`, heading: "Reset your password",
    lines: ["We received a request to reset the password for your account.", "Click the button below to choose a new one."],
    cta: { label: "Choose a new password", url },
    after: ["The link works once and expires in 1 hour."],
    foot: "If you didn't ask for this, ignore this email. Your password stays the same.",
  });
  return { to, subject: `Reset your ${store} password`, tag: "reset", ...l };
}

export function passwordChangedMail(store: string, to: string): MailMessage {
  const l = layout({
    store, preheader: `The password for your ${store} account was just changed.`, heading: "Your password was changed",
    lines: ["The password for your account was just changed, and you were signed out on your other devices.", "If this was you, there's nothing else to do. If it wasn't, reset your password right away from the sign-in page."],
    foot: `This is a security notice for your ${store} account.`,
  });
  return { to, subject: `Your ${store} password was changed`, tag: "password-changed", ...l };
}

export interface OrderMailInput {
  store: string; to: string; customerName: string; number: string;
  lines: { qty: number; title: string; variant?: string; total: string }[];
  shipping: string; total: string; payment: string; trackUrl?: string;
}
export function orderConfirmationMail(o: OrderMailInput): MailMessage {
  const l = layout({
    store: o.store, preheader: `Order ${o.number} is confirmed. Total ${o.total}.`, heading: `Thanks for your order, ${o.customerName.split(" ")[0] || o.customerName}`,
    lines: [`We've received order ${o.number} and ${o.store} will get it ready for you.`],
    rows: [
      ...o.lines.map((x) => ({ label: `${x.qty} × ${x.title}${x.variant ? ` (${x.variant})` : ""}`, value: x.total })),
      { label: "Shipping", value: o.shipping },
      { label: "Total", value: o.total, strong: true },
      { label: "Payment", value: o.payment },
    ],
    cta: o.trackUrl ? { label: "Track my order", url: o.trackUrl } : undefined,
    after: ["You can track it any time with your order number and this email address or your phone number. Questions? Just reply to this email."],
    foot: `You're receiving this because you placed an order at ${o.store}.`,
  });
  return { to: o.to, subject: `Your ${o.store} order ${o.number} is confirmed`, tag: "order-confirmation", ...l };
}

export function contactAckMail(store: string, to: string, hours?: string): MailMessage {
  const l = layout({
    store, preheader: `${store} received your message.`, heading: "We got your message",
    lines: [`Thanks for contacting ${store}. We've received your message and will reply as soon as we can${hours ? ` (support hours: ${hours})` : ""}.`],
    foot: "If you didn't write to us, you can ignore this email.",
  });
  // deliberately does NOT quote the sender's text: anyone could otherwise make us mail arbitrary content to any address
  return { to, subject: `We got your message · ${store}`, tag: "contact-ack", ...l };
}

/** One-time code for the looqstore.com onboarding chat (the shop is only created after payment). */
export function otpMail(to: string, code: string): MailMessage {
  const l = layout({
    store: "looq store", preheader: `Your looq store code is ${code}. It expires in 10 minutes.`, heading: "Confirm your email",
    code, logoUrl: "https://looqstore.com/email-logo.png",
    lines: ["Enter this code in the chat to confirm your email address.", "The code expires in 10 minutes. Never share it with anyone: we will never ask you for it."],
    foot: "You're receiving this because this address was used to start a shop at looqstore.com. If this wasn't you, ignore this email: nothing is created and nothing is charged.",
    promo: {
      title: "What is looq store?",
      body: "Turn a Google Sheet, Excel file or CSV into your own online shop — orders land straight in your WhatsApp. No code, and no payment gateway to set up.",
      points: [
        { text: "Your own shop address, like mira-studio.looqstore.com", href: "https://looqstore.com" },
        "A built-in AI assistant answers your shoppers",
        { text: "Open source (AGPL-3.0): self-host free, or we host it from ₹199/month", href: "https://github.com/Looq01" },
      ],
      cta: { label: "See how it works", url: "https://looqstore.com" },
    },
  });
  return { to, subject: `Your looq store code: ${code}`, tag: "onboard-otp", ...l };
}
