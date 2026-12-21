/** Owner's own payment-provider secrets (Razorpay / Stripe): AES-GCM at rest, write-only. Never returned by any endpoint, never logged. */
import type { Services } from "../services.js";
import { decryptString, encryptString } from "../crypto/index.js";
import { secretKey } from "../auth/guard.js";
import { delDoc, getDoc, putDoc } from "../storage/docs.js";

export const OWN_PAYMENT_DOC = "payments:own";
export type GatewayProvider = "razorpay" | "stripe";
export const isGateway = (p: unknown): p is GatewayProvider => p === "razorpay" || p === "stripe";

/** Secrets are bound to the provider they were saved for. */
interface StoredOwn { provider?: string; secretEnc?: string; webhookEnc?: string }

export async function loadOwnStored(svc: Services, tenantId: string): Promise<StoredOwn> {
  const d = await getDoc<StoredOwn>(svc, tenantId, OWN_PAYMENT_DOC, {});
  return d && typeof d === "object" ? d : {};
}
/** True when a secret key is saved for exactly this provider (drives `ownPayment.secretConfigured`). */
export async function ownSecretsConfigured(svc: Services, tenantId: string, provider: string): Promise<boolean> {
  if (!isGateway(provider)) return false;
  const d = await loadOwnStored(svc, tenantId);
  return d.provider === provider && !!d.secretEnc;
}

/** Encrypts and stores. `undefined` keeps the current value, "" removes it. Switching provider drops secrets of the old provider. */
export async function saveOwnSecrets(svc: Services, tenantId: string, provider: string, patch: { secretKey?: string; webhookSecret?: string }): Promise<void> {
  const cur = await loadOwnStored(svc, tenantId);
  const keep = cur.provider === provider ? cur : {};
  const next: StoredOwn = { provider };
  const key = secretKey(svc);
  const pick = async (v: string | undefined, old: string | undefined) => (v === undefined ? old : v === "" ? undefined : await encryptString(key, v));
  next.secretEnc = isGateway(provider) ? await pick(patch.secretKey, keep.secretEnc) : undefined;
  next.webhookEnc = isGateway(provider) ? await pick(patch.webhookSecret, keep.webhookEnc) : undefined;
  if (!next.secretEnc && !next.webhookEnc) await delDoc(svc, tenantId, OWN_PAYMENT_DOC);
  else await putDoc(svc, tenantId, OWN_PAYMENT_DOC, next);
}
/** Decrypted secrets for the given provider; null parts when missing or saved for another provider. */
export async function loadOwnSecrets(svc: Services, tenantId: string, provider: string): Promise<{ secretKey: string | null; webhookSecret: string | null }> {
  const d = await loadOwnStored(svc, tenantId);
  if (d.provider !== provider) return { secretKey: null, webhookSecret: null };
  const key = secretKey(svc);
  const dec = async (v?: string) => { if (!v) return null; try { return await decryptString(key, v); } catch { return null; } };
  return { secretKey: await dec(d.secretEnc), webhookSecret: await dec(d.webhookEnc) };
}
