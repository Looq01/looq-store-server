import type { MailMessage } from "./index.js";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function layout(store: string, heading: string, lines: string[], cta?: { label: string; url: string }, foot?: string): { text: string; html: string } {
  const text = [heading, "", ...lines, ...(cta ? ["", `${cta.label}: ${cta.url}`] : []), "", foot ?? "If you didn't expect this email you can ignore it.", "", `— ${store}`].join("\n");
  const html = `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#111">
<h2 style="margin:0 0 16px">${esc(heading)}</h2>
${lines.map((l) => `<p style="margin:0 0 12px;line-height:1.5">${esc(l)}</p>`).join("\n")}
${cta ? `<p style="margin:20px 0"><a href="${esc(cta.url)}" style="background:#111;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;display:inline-block">${esc(cta.label)}</a></p><p style="font-size:12px;color:#555;word-break:break-all">${esc(cta.url)}</p>` : ""}
<p style="font-size:12px;color:#777;margin-top:24px">${esc(foot ?? "If you didn't expect this email you can ignore it.")}<br>— ${esc(store)}</p></div>`;
  return { text, html };
}

export function verifyEmailMail(store: string, to: string, name: string, url: string): MailMessage {
  const l = layout(store, "Confirm your email", [`Hi ${name}, welcome to ${store}.`, "Confirm your email address to finish creating your account. The link works once and expires in 24 hours."], { label: "Confirm email", url });
  return { to, subject: `Confirm your email for ${store}`, ...l };
}
export function alreadyRegisteredMail(store: string, to: string, resetUrl: string): MailMessage {
  const l = layout(store, "You already have an account", [`Someone (hopefully you) tried to sign up to ${store} with this email address, but an account already exists.`, "You can sign in as usual. If you forgot your password you can reset it:"], { label: "Reset password", url: resetUrl });
  return { to, subject: `You already have an account at ${store}`, ...l };
}
export function resetPasswordMail(store: string, to: string, url: string): MailMessage {
  const l = layout(store, "Reset your password", ["We received a request to reset your password. The link works once and expires in 1 hour."], { label: "Choose a new password", url }, "If you didn't ask for this you can ignore it; your password stays the same.");
  return { to, subject: `Reset your ${store} password`, ...l };
}
export function passwordChangedMail(store: string, to: string): MailMessage {
  const l = layout(store, "Your password was changed", ["The password for your account was just changed and you were signed out of your other devices.", "If this wasn't you, reset your password right away."]);
  return { to, subject: `Your ${store} password was changed`, ...l };
}
