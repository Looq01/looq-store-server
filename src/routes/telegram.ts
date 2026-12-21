import { z } from "zod";
import type { Ctx, Router } from "../http/router.js";
import { rateLimit } from "../http/router.js";
import { HttpError, forbidden, notFound, unauthorized, unavailable } from "../http/errors.js";
import { json, noContent } from "../http/respond.js";
import { background } from "../services.js";
import { safeEqual } from "../crypto/index.js";
import { tenantById } from "../tenancy/tenants.js";
import type { NotifyPrefs, TelegramLink, TelegramStatus } from "../contract/index.js";
import { DEFAULT_PREFS, audit, claimUpdate, connectionOf, createLinkCode, deleteConnection, listConnections, mergePrefs, savePrefs } from "../integrations/store.js";
import { TelegramChannel, missingConfig, tgConfig } from "../integrations/telegram.js";
import { processUpdate, updateSchema } from "../integrations/bot.js";
import { MAX_WEBHOOKS, WEBHOOK_EVENTS, checkWebhookUrl, createWebhook, deleteWebhook, deleteWebhooksByLabel, listWebhooks, relayKeyInfo, rotateRelayKey, verifyRelayKey } from "../integrations/webhooks.js";
import { cleanText } from "../integrations/text.js";
import "../integrations/notifier.js"; // registers the domain-event subscriptions

const NO_STORE = { "cache-control": "no-store" };
const ok = (data: unknown = { ok: true }, status = 200) => json(data, status, NO_STORE);

const SETUP_STEPS = [
  "Open Telegram, chat with @BotFather and send /newbot to create a bot; copy the token it gives you.",
  "Set the server environment variables TELEGRAM_BOT_TOKEN, TELEGRAM_BOT_USERNAME (without @) and TELEGRAM_WEBHOOK_SECRET (a long random string), then restart the server.",
  "Register the webhook once: curl -X POST https://api.telegram.org/bot<TOKEN>/setWebhook -d url=https://<your-api-host>/api/integrations/telegram/webhook -d secret_token=<TELEGRAM_WEBHOOK_SECRET>",
  "Come back here and press “Connect Telegram”.",
];

/** A real signed-in admin/staff user (the bootstrap ADMIN_KEY has no Telegram identity). */
async function adminUserOf(c: Ctx) {
  const p = await c.requireAdmin();
  if (p.via === "key") throw forbidden("user_required", "Sign in as an admin user to manage your Telegram connection");
  return p.user;
}
/** Account-wide secrets (relay key, webhooks) need a full admin, not staff. */
async function ownerOf(c: Ctx) {
  const p = await c.requireAdmin();
  if (p.user.role !== "admin") throw forbidden("admin_only", "Only admins can manage keys and webhooks");
  return p.via === "key" ? "admin-key" : `user:${p.user.id}`;
}

const prefsSchema = z.object({
  newOrder: z.boolean(), orderStatus: z.boolean(), payment: z.boolean(), lowStock: z.boolean(), syncFailed: z.boolean(),
  dailySummary: z.object({ enabled: z.boolean(), hour: z.number().int().min(0).max(23) }).partial(),
}).partial().strict();

const relayBody = z.object({
  text: z.string().min(1).max(2000),
  title: z.string().max(80).optional(),
  source: z.string().max(40).optional(),
}).strict();

export function register(r: Router): void {
  /* ---------------- admin: Telegram ---------------- */
  r.get("/api/admin/integrations/telegram", async (c) => {
    const u = await adminUserOf(c).catch((e) => { if (e instanceof HttpError && e.code === "user_required") return null; throw e; });
    const cfg = tgConfig(c.svc);
    const conns = await listConnections(c.svc, c.tenant.id);
    const mine = u ? conns.find((x) => x.userId === u.id) : undefined;
    const status: TelegramStatus & { setup?: string[]; missing?: string[] } = {
      configured: !!cfg,
      ...(cfg ? { botUsername: cfg.username } : { setup: SETUP_STEPS, missing: missingConfig(c.svc) }),
      connections: conns.map((x) => ({ userId: x.userId, name: x.name ?? "Admin", username: x.username, connectedAt: x.connectedAt })),
      mine: { connected: !!mine, username: mine?.username, prefs: mine?.prefs ?? DEFAULT_PREFS },
    };
    return ok(status);
  }, { access: "admin" });

  r.post("/api/admin/integrations/telegram/link", async (c) => {
    const u = await adminUserOf(c);
    const cfg = tgConfig(c.svc);
    if (!cfg) return ok({ configured: false, missing: missingConfig(c.svc), setup: SETUP_STEPS });
    await rateLimit(c.svc, "tg-link", u.id, 10, 3600);
    const { code, expiresAt } = await createLinkCode(c.svc, c.tenant.id, u.id);
    await audit(c.svc, c.tenant.id, `user:${u.id}`, "telegram", "link_code_created");
    const link: TelegramLink & { configured: true } = { configured: true, code, deepLink: `https://t.me/${cfg.username}?start=${code}`, expiresAt: new Date(expiresAt * 1000).toISOString() };
    return ok(link, 201);
  }, { access: "admin" });

  r.put("/api/admin/integrations/telegram/prefs", async (c) => {
    const u = await adminUserOf(c);
    const patch = await c.body(prefsSchema);
    const cur = await connectionOf(c.svc, c.tenant.id, u.id);
    if (!cur) throw new HttpError(409, "not_connected", "Connect Telegram first");
    const next: NotifyPrefs = mergePrefs({ ...cur.prefs, ...patch, dailySummary: { ...cur.prefs.dailySummary, ...(patch.dailySummary ?? {}) } });
    await savePrefs(c.svc, c.tenant.id, u.id, next);
    await audit(c.svc, c.tenant.id, `user:${u.id}`, "telegram", "prefs_changed");
    return ok(next);
  }, { access: "admin" });

  const disconnect = async (c: Ctx) => {
    const u = await adminUserOf(c);
    await deleteConnection(c.svc, c.tenant.id, u.id);
    await audit(c.svc, c.tenant.id, `user:${u.id}`, "telegram", "unlinked");
    return noContent();
  };
  r.del("/api/admin/integrations/telegram", disconnect, { access: "admin" });
  r.del("/api/admin/integrations/telegram/connection", disconnect, { access: "admin" });

  r.post("/api/admin/integrations/telegram/test", async (c) => {
    const u = await adminUserOf(c);
    if (!tgConfig(c.svc)) throw unavailable("telegram_not_configured", "Telegram isn't configured on this server yet");
    if (!(await connectionOf(c.svc, c.tenant.id, u.id))) throw new HttpError(409, "not_connected", "Connect Telegram first");
    await rateLimit(c.svc, "tg-test", u.id, 10, 600);
    const res = await new TelegramChannel(c.svc).send(c.tenant.id, [u.id], { text: `✅ Test message from ${cleanText(c.tenant.name, 60)}. Notifications are working.` });
    await audit(c.svc, c.tenant.id, `user:${u.id}`, "telegram", "test_sent", { sent: res.sent });
    if (!res.sent) throw new HttpError(502, "delivery_failed", "Telegram didn't accept the message. Check that you haven't blocked the bot.");
    return ok({ ok: true });
  }, { access: "admin" });

  /* ---------------- Telegram -> server ---------------- */
  r.post("/api/integrations/telegram/webhook", async (c) => {
    const secret = c.svc.env.TELEGRAM_WEBHOOK_SECRET;
    const sent = c.header("x-telegram-bot-api-secret-token") ?? "";
    // never fail open: no configured secret = nobody is let in; compare in constant time
    if (!secret) { console.error("[telegram] webhook hit but TELEGRAM_WEBHOOK_SECRET is not set; rejecting"); throw unauthorized("webhook_unauthorized", "Invalid webhook credentials"); }
    if (!sent || !safeEqual(sent, secret)) throw unauthorized("webhook_unauthorized", "Invalid webhook credentials");
    let raw: unknown = null;
    try { raw = JSON.parse(await c.text()); } catch { /* handled below */ }
    const parsed = updateSchema.safeParse(raw);
    if (!parsed.success) return ok({ ok: true, ignored: true }); // 200 so Telegram doesn't retry junk
    if (!(await claimUpdate(c.svc, parsed.data.update_id))) return ok({ ok: true, duplicate: true });
    background(c.svc, "telegram-update", processUpdate(c.svc, parsed.data));
    return ok({ ok: true });
  }, { access: "public", noTenant: true, noCsrf: true, maxBody: 64 * 1024, rate: { limit: 600, windowSec: 60, name: "tg-webhook" } });

  /* ---------------- relay (external system -> store admins) ---------------- */
  r.post("/api/integrations/telegram/relay", async (c) => {
    const tenantId = await verifyRelayKey(c.svc, c.header("x-relay-key"));
    if (!tenantId) throw unauthorized("invalid_relay_key", "Missing or invalid relay key");
    await rateLimit(c.svc, "relay", tenantId, 30, 60);
    const body = await c.body(relayBody, 8 * 1024);
    const tenant = await tenantById(c.svc, tenantId);
    if (!tenant) throw unauthorized("invalid_relay_key", "Missing or invalid relay key");
    if (!tgConfig(c.svc)) throw unavailable("telegram_not_configured", "Telegram isn't configured on this server yet");
    const head = body.source ? `📡 ${cleanText(body.source, 40)}` : "📡 Relay";
    const text = `${head}${body.title ? ` · ${cleanText(body.title, 80)}` : ""}\n${cleanText(body.text, 1800)}`;
    const res = await new TelegramChannel(c.svc).send(tenantId, "all-admins", { text });
    await audit(c.svc, tenantId, "relay", "telegram", "relay_push", { source: body.source ? cleanText(body.source, 40) : undefined, delivered: res.sent });
    return ok({ ok: true, delivered: res.sent });
  }, { access: "public", noTenant: true, noCsrf: true, maxBody: 8 * 1024, rate: { limit: 60, windowSec: 60, name: "relay" } });

  /* ---------------- admin: relay key + outbound webhooks ---------------- */
  const relayView = async (c: Ctx) => {
    const hooks = await listWebhooks(c.svc, c.tenant.id);
    return { ...(await relayKeyInfo(c.svc, c.tenant.id)), webhookUrl: hooks.find((h) => h.label === "relay")?.url };
  };
  r.get("/api/admin/integrations/relay", async (c) => { await ownerOf(c); return ok(await relayView(c)); }, { access: "admin" });
  r.post("/api/admin/integrations/relay/key", async (c) => {
    const actor = await ownerOf(c);
    const k = await rotateRelayKey(c.svc, c.tenant.id, actor);
    return ok({ key: k.key, keyHint: k.keyHint, note: "Store this key now: it is shown only once." }, 201);
  }, { access: "admin", rate: { limit: 10, windowSec: 600, name: "relay-key" } });
  r.put("/api/admin/integrations/relay", async (c) => {
    const actor = await ownerOf(c);
    const { webhookUrl } = await c.body(z.object({ webhookUrl: z.string().max(500).nullable() }).strict());
    // validate first: a bad URL must not wipe the working relay webhook
    const chk = webhookUrl ? checkWebhookUrl(webhookUrl) : null;
    if (chk && !chk.ok) throw new HttpError(422, "invalid_webhook_url", chk.reason);
    await deleteWebhooksByLabel(c.svc, c.tenant.id, "relay");
    let secret: string | undefined;
    if (chk?.ok) {
      if ((await listWebhooks(c.svc, c.tenant.id)).length >= MAX_WEBHOOKS) throw new HttpError(409, "too_many_webhooks", `At most ${MAX_WEBHOOKS} webhooks per store`);
      secret = (await createWebhook(c.svc, c.tenant.id, chk.url.toString(), [...WEBHOOK_EVENTS], "relay")).secret;
      await audit(c.svc, c.tenant.id, actor, "relay", "webhook_set", { host: chk.url.hostname });
    }
    return ok({ ...(await relayView(c)), ...(secret ? { webhookSecret: secret, note: "Store the signing secret now: it is shown only once." } : {}) });
  }, { access: "admin" });

  r.get("/api/admin/integrations/webhooks", async (c) => {
    await ownerOf(c);
    return ok({ items: await listWebhooks(c.svc, c.tenant.id), events: WEBHOOK_EVENTS });
  }, { access: "admin" });
  r.post("/api/admin/integrations/webhooks", async (c) => {
    const actor = await ownerOf(c);
    const b = await c.body(z.object({ url: z.string().max(500), events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length).optional() }).strict());
    const chk = checkWebhookUrl(b.url);
    if (!chk.ok) throw new HttpError(422, "invalid_webhook_url", chk.reason);
    if ((await listWebhooks(c.svc, c.tenant.id)).length >= MAX_WEBHOOKS) throw new HttpError(409, "too_many_webhooks", `At most ${MAX_WEBHOOKS} webhooks per store`);
    const { row, secret } = await createWebhook(c.svc, c.tenant.id, chk.url.toString(), [...new Set(b.events ?? WEBHOOK_EVENTS)]);
    await audit(c.svc, c.tenant.id, actor, "webhook", "webhook_created", { id: row.id, host: chk.url.hostname });
    return ok({ ...row, secret, note: "Store the signing secret now: it is shown only once." }, 201);
  }, { access: "admin" });
  r.del("/api/admin/integrations/webhooks/:id", async (c) => {
    const actor = await ownerOf(c);
    if (!(await deleteWebhook(c.svc, c.tenant.id, c.params.id))) throw notFound("webhook_not_found", "No such webhook");
    await audit(c.svc, c.tenant.id, actor, "webhook", "webhook_deleted", { id: c.params.id });
    return noContent();
  }, { access: "admin" });
}
