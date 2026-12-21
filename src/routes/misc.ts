/** Misc public forms: newsletter subscribe + contact-us. Both rate limited, validated, and never reveal whether an address is already known. */
import { z } from "zod";
import type { Router } from "../http/router.js";
import { rateLimit } from "../http/router.js";
import { json } from "../http/respond.js";
import { background } from "../services.js";
import { randomId } from "../crypto/index.js";
import { sendMail } from "../mail/index.js";
import { cleanText, emailSchema, phoneSchema } from "../auth/validate.js";
import { getStorefront } from "../commerce/storefrontConfig.js";
import { nowIso, plain, stripHtml } from "../commerce/util.js";
import { bodyZ } from "../sources/types.js";

const NO_STORE = { "cache-control": "no-store" };

const Newsletter = z.object({ email: emailSchema, website: z.string().max(200).optional() }); // `website` = honeypot
const Contact = z.object({
  name: z.string().max(400).transform(plain).pipe(z.string().min(1, "Enter your name").max(100)),
  email: emailSchema,
  phone: z.union([z.literal(""), phoneSchema]).optional(),
  subject: z.string().max(600).transform(plain).pipe(z.string().max(150)).optional(),
  message: z.string().max(12_000).transform((s) => stripHtml(s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")).trim()).pipe(z.string().min(5, "Write a few words").max(4000, "Message is too long")),
  orderNumber: z.string().max(60).transform(cleanText).pipe(z.string().max(30)).optional(),
  website: z.string().max(200).optional(), // honeypot
});

export function register(r: Router): void {
  r.post("/api/newsletter", async (c) => {
    const b = await bodyZ(c, Newsletter, 1024);
    if (b.website) return json({ ok: true }, 200, NO_STORE); // bots fill the hidden field; pretend success
    // INSERT OR IGNORE: duplicates are silently accepted, so the answer never reveals who is subscribed
    await c.svc.db.run("INSERT OR IGNORE INTO newsletter_subscribers (tenant_id, email, created_at) VALUES (?,?,?)", c.tenant.id, b.email, nowIso());
    return json({ ok: true }, 200, NO_STORE);
  }, { rate: { limit: 6, windowSec: 600, name: "newsletter" }, maxBody: 1024 });

  r.post("/api/contact", async (c) => {
    const b = await bodyZ(c, Contact, 16 * 1024);
    if (b.website) return json({ ok: true }, 200, NO_STORE);
    await rateLimit(c.svc, "contact-email", `${c.tenant.id}:${b.email}`, 5, 86_400); // per sender per day
    const id = randomId("msg");
    await c.svc.db.run("INSERT INTO contact_messages (id, tenant_id, name, email, phone, subject, message, order_number, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
      id, c.tenant.id, b.name, b.email, b.phone || null, b.subject || null, b.message, b.orderNumber || null, nowIso());
    // acknowledgement + owner notification: best effort, never blocks or fails the request
    background(c.svc, "contact-mail", (async () => {
      const cfg = await getStorefront(c.svc, c.tenant);
      const store = cfg.storeName || c.tenant.name;
      await sendMail(c.svc, {
        to: b.email, subject: `We got your message — ${store}`,
        // deliberately does NOT quote the sender's text: anyone could otherwise make us mail arbitrary content to any address
        text: `Hello,\n\nThanks for contacting ${store}. We've received your message and will reply as soon as we can${cfg.contact.hours ? ` (support hours: ${cfg.contact.hours})` : ""}.\n\nIf you didn't write to us, you can ignore this email.\n\n— ${store}`,
      });
      if (cfg.contact.email) await sendMail(c.svc, { to: cfg.contact.email, subject: `New contact message: ${b.subject || "(no subject)"}`.slice(0, 200), text: `From: ${b.name} <${b.email}>${b.phone ? ` / ${b.phone}` : ""}${b.orderNumber ? `\nOrder: ${b.orderNumber}` : ""}\n\n${b.message}` });
    })());
    return json({ ok: true }, 200, NO_STORE);
  }, { rate: { limit: 5, windowSec: 600, name: "contact" }, maxBody: 16 * 1024 });
}
