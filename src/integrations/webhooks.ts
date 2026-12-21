/** Outbound HMAC-signed webhooks + SSRF guard + relay keys. */
import type { DomainEvent, Services } from "../services.js";
import { decryptString, encryptString, hmacHex, randomId, randomToken, safeEqual, sha256Hex } from "../crypto/index.js";
import { secretKey } from "../auth/guard.js";
import { audit } from "./store.js";

export const WEBHOOK_EVENTS = ["order.created", "order.status_changed", "payment.received", "stock.low", "connector.failed", "mapping.issue"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
export const MAX_WEBHOOKS = 5;
const DELIVERY_TIMEOUT_MS = 5000;
const DISABLE_AFTER_FAILURES = 20;

/* ---------------- SSRF ---------------- */
export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

function privateV4(h: string): boolean {
  const p = h.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true; // not a clean dotted quad: refuse
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && c === 0) || (a === 192 && b === 0 && c === 2) || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}
const BAD_SUFFIX = [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".intranet", ".private", ".test", ".example", ".invalid", ".arpa"];
const REBIND_HOSTS = /(^|\.)(nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|traefik\.me|localhost\.run)$/;

/** https only; no credentials; no localhost / private / link-local / metadata addresses or hostnames; no IPv6 literals. */
export function checkWebhookUrl(raw: string): UrlCheck {
  if (typeof raw !== "string" || raw.length > 500) return { ok: false, reason: "URL is too long" };
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return { ok: false, reason: "Not a valid URL" }; }
  if (u.protocol !== "https:") return { ok: false, reason: "Only https:// URLs are allowed" };
  if (u.username || u.password) return { ok: false, reason: "URLs with credentials are not allowed" };
  if (u.port && !["443", "8443"].includes(u.port)) return { ok: false, reason: "Only ports 443 and 8443 are allowed" };
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return { ok: false, reason: "Missing host" };
  if (host.startsWith("[") || host.includes(":")) return { ok: false, reason: "IPv6 addresses are not allowed; use a hostname" };
  if (/^[0-9.]+$/.test(host)) return privateV4(host) ? { ok: false, reason: "Private, loopback and reserved IP addresses are not allowed" } : { ok: true, url: u };
  if (!host.includes(".") || host === "localhost" || host === "metadata" || host === "metadata.google.internal") return { ok: false, reason: "Internal hostnames are not allowed" };
  if (BAD_SUFFIX.some((s) => host.endsWith(s))) return { ok: false, reason: "Internal hostnames are not allowed" };
  if (REBIND_HOSTS.test(host) || /(^|[.-])\d{1,3}[.-]\d{1,3}[.-]\d{1,3}[.-]\d{1,3}([.-]|$)/.test(host)) return { ok: false, reason: "Hostnames that embed IP addresses are not allowed" };
  return { ok: true, url: u };
}

/* ---------------- signing ---------------- */
/** Header value `t=<unix>,v1=<hex hmac-sha256 of "<t>.<body>">`. Receivers must reject |now - t| > 300 s. */
export async function signPayload(secret: string, body: string, t = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${t},v1=${await hmacHex(secret, `${t}.${body}`)}`;
}
export const SIGNATURE_TOLERANCE_SECONDS = 300;
/** Reference verifier (what a receiver does). Exported for tests/docs. */
export async function verifySignature(secret: string, header: string, body: string, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const m = /^t=(\d{9,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (!m || Math.abs(now - Number(m[1])) > SIGNATURE_TOLERANCE_SECONDS) return false;
  return safeEqual(m[2], await hmacHex(secret, `${m[1]}.${body}`));
}

/* ---------------- CRUD ---------------- */
export interface WebhookRow { id: string; url: string; events: string[]; enabled: boolean; label?: string; createdAt: string; lastStatus?: number; lastAt?: string }
const toRow = (r: any): WebhookRow => ({
  id: r.id, url: r.url, events: JSON.parse(r.events_json), enabled: !!r.enabled, label: r.label ?? undefined, createdAt: r.created_at,
  lastStatus: r.last_status ?? undefined, lastAt: r.last_at ?? undefined,
});
export async function listWebhooks(svc: Services, tenantId: string): Promise<WebhookRow[]> {
  return (await svc.db.all("SELECT * FROM outbound_webhooks WHERE tenant_id = ? ORDER BY created_at", tenantId)).map(toRow);
}
export async function createWebhook(svc: Services, tenantId: string, url: string, events: string[], label?: string): Promise<{ row: WebhookRow; secret: string }> {
  const secret = `whsec_${randomToken(24)}`;
  const id = randomId("wh");
  const now = new Date().toISOString();
  await svc.db.run("INSERT INTO outbound_webhooks (id, tenant_id, url, secret_enc, events_json, label, created_at) VALUES (?,?,?,?,?,?,?)",
    id, tenantId, url, await encryptString(secretKey(svc), secret), JSON.stringify(events), label ?? null, now);
  return { row: { id, url, events, enabled: true, label, createdAt: now }, secret };
}
export async function deleteWebhook(svc: Services, tenantId: string, id: string): Promise<boolean> {
  return (await svc.db.run("DELETE FROM outbound_webhooks WHERE tenant_id = ? AND id = ?", tenantId, id)).changes > 0;
}
export const deleteWebhooksByLabel = (svc: Services, tenantId: string, label: string) =>
  svc.db.run("DELETE FROM outbound_webhooks WHERE tenant_id = ? AND label = ?", tenantId, label);

/* ---------------- delivery ---------------- */
/** One attempt per webhook per event, 5 s timeout, no redirects, no retries (receivers should be idempotent on `id`). Never throws. */
export async function deliverEvent(svc: Services, e: DomainEvent): Promise<void> {
  let rows: any[];
  try { rows = await svc.db.all("SELECT * FROM outbound_webhooks WHERE tenant_id = ? AND enabled = 1", e.tenantId); } catch { return; }
  const targets = rows.filter((r) => { try { return (JSON.parse(r.events_json) as string[]).includes(e.type); } catch { return false; } });
  if (!targets.length) return;
  const { tenantId, ...data } = e;
  const body = JSON.stringify({ id: randomId("evt"), type: e.type, tenantId, createdAt: new Date().toISOString(), data });
  await Promise.allSettled(targets.map(async (r) => {
    const chk = checkWebhookUrl(r.url);            // re-check at delivery time too
    let status = 0;
    if (chk.ok) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), DELIVERY_TIMEOUT_MS);
      try {
        const secret = await decryptString(secretKey(svc), r.secret_enc);
        const res = await fetch(chk.url.toString(), {
          method: "POST", redirect: "manual", signal: ctl.signal, body,
          headers: { "content-type": "application/json", "user-agent": "looq-store-webhook/1", "x-looq-event": e.type, "x-looq-signature": await signPayload(secret, body) },
        });
        status = res.status;
        void res.body?.cancel().catch(() => {});
      } catch { status = 0; } finally { clearTimeout(timer); }
    }
    const ok = status >= 200 && status < 300;
    await svc.db.run(
      "UPDATE outbound_webhooks SET last_status = ?, last_at = ?, fail_count = ?, enabled = CASE WHEN ? >= ? THEN 0 ELSE enabled END WHERE tenant_id = ? AND id = ?",
      status, new Date().toISOString(), ok ? 0 : (r.fail_count ?? 0) + 1, ok ? 0 : (r.fail_count ?? 0) + 1, DISABLE_AFTER_FAILURES, e.tenantId, r.id).catch(() => {});
  }));
}

/* ---------------- relay keys ---------------- */
/** key = lrk.<tenantId>.<secret>; only sha256(secret) is stored. */
export async function rotateRelayKey(svc: Services, tenantId: string, actor: string): Promise<{ key: string; keyHint: string }> {
  const secret = randomToken(30);
  const key = `lrk.${tenantId}.${secret}`;
  const keyHint = `lrk.…${secret.slice(-4)}`;
  const now = new Date().toISOString();
  await svc.db.run(
    `INSERT INTO relay_keys (tenant_id, key_hash, key_hint, created_at) VALUES (?,?,?,?)
     ON CONFLICT(tenant_id) DO UPDATE SET key_hash = excluded.key_hash, key_hint = excluded.key_hint, rotated_at = ?`,
    tenantId, await sha256Hex(secret), keyHint, now, now);
  await audit(svc, tenantId, actor, "relay", "relay_key_rotated");
  return { key, keyHint };
}
export async function relayKeyInfo(svc: Services, tenantId: string): Promise<{ hasKey: boolean; keyHint?: string }> {
  const r = await svc.db.first<{ key_hint: string }>("SELECT key_hint FROM relay_keys WHERE tenant_id = ?", tenantId);
  return r ? { hasKey: true, keyHint: r.key_hint } : { hasKey: false };
}
const DUMMY_HASH = "0".repeat(64);
/** Returns the tenant id for a valid key. Constant-time compare of hashes; unknown tenants cost the same as wrong keys. */
export async function verifyRelayKey(svc: Services, presented: string | null): Promise<string | null> {
  const parts = (presented ?? "").trim().split(".");
  const valid = parts.length === 3 && parts[0] === "lrk" && parts[1].length <= 64 && parts[2].length >= 20 && parts[2].length <= 80;
  const tenantId = valid ? parts[1] : "";
  const row = valid ? await svc.db.first<{ key_hash: string }>("SELECT key_hash FROM relay_keys WHERE tenant_id = ?", tenantId) : null;
  const same = safeEqual(await sha256Hex(valid ? parts[2] : ""), row?.key_hash ?? DUMMY_HASH);
  return valid && row && same ? tenantId : null;
}
