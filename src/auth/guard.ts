import type { AuthConfig } from "../contract/index.js";
import type { Services } from "../services.js";
import type { Tenant } from "../tenancy/tenants.js";
import type { Ctx, Principal } from "../http/router.js";
import { getDoc, putDoc } from "../storage/docs.js";
import { decryptString, encryptString } from "../crypto/index.js";
import { forbidden, unavailable } from "../http/errors.js";
import { MIN_SECRET_LENGTH } from "../env.js";

const DOC_KEY = "auth:config";

/** What is persisted in doc `auth:config`. The Google client secret only ever exists here, AES-GCM encrypted. */
interface StoredAuth {
  allowSignups?: boolean;
  requireEmailVerification?: boolean;
  google?: { enabled?: boolean; clientId?: string; secretEnc?: string };
}

/** Key that encrypts stored credentials. Fails closed in production when unset. */
export function secretKey(svc: Services): string {
  const s = svc.env.SESSION_SECRET;
  if (svc.env.NODE_ENV === "development") return s || "looq-dev-insecure-session-secret";
  if (s && s.length >= MIN_SECRET_LENGTH) return s;
  throw unavailable("misconfigured", s ? `SESSION_SECRET is too short (use at least ${MIN_SECRET_LENGTH} random characters)` : "The server is missing SESSION_SECRET");
}

async function load(svc: Services, tenant: Tenant): Promise<StoredAuth> {
  return getDoc<StoredAuth>(svc, tenant.id, DOC_KEY, {});
}

/** The platform-wide Google OAuth client (env). Used by "Connect Google Sheet" and as the sign-in fallback. */
export function platformGoogleCreds(svc: Services): { clientId: string; clientSecret: string } | null {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = svc.env;
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}
/** A store that saved its own client id + secret uses them; otherwise the platform client applies unless the store switched Google sign-in off. */
const usesPlatformGoogle = (svc: Services, s: StoredAuth): boolean =>
  !(s.google?.clientId && s.google.secretEnc) && s.google?.enabled !== false && !!platformGoogleCreds(svc);

/** Public-safe view: never contains the client secret (only `hasSecret`). */
export async function getAuthConfig(svc: Services, tenant: Tenant): Promise<AuthConfig> {
  const s = await load(svc, tenant);
  if (usesPlatformGoogle(svc, s)) {
    return {
      allowSignups: s.allowSignups ?? true,
      requireEmailVerification: s.requireEmailVerification ?? true,
      google: { enabled: true, clientId: platformGoogleCreds(svc)!.clientId, hasSecret: true },
    };
  }
  return {
    allowSignups: s.allowSignups ?? true,
    requireEmailVerification: s.requireEmailVerification ?? true,
    google: { enabled: !!s.google?.enabled, clientId: s.google?.clientId ?? "", hasSecret: !!s.google?.secretEnc },
  };
}

/** Google is offered only when enabled AND both the client id and secret are present. */
export function isGoogleConfigured(cfg: AuthConfig): boolean {
  return !!(cfg.google.enabled && cfg.google.clientId && cfg.google.hasSecret);
}

export interface AuthConfigPatch {
  allowSignups?: boolean;
  requireEmailVerification?: boolean;
  /** `clientSecret: string` replaces it, `null` clears it, omitted keeps it. */
  google?: { enabled?: boolean; clientId?: string; clientSecret?: string | null };
}
export async function saveAuthConfig(svc: Services, tenant: Tenant, patch: AuthConfigPatch): Promise<AuthConfig> {
  const cur = await load(svc, tenant);
  const g = { ...(cur.google ?? {}) };
  if (patch.google) {
    if (patch.google.enabled !== undefined) g.enabled = patch.google.enabled;
    if (patch.google.clientId !== undefined) g.clientId = patch.google.clientId.trim();
    if (patch.google.clientSecret === null) delete g.secretEnc;
    else if (typeof patch.google.clientSecret === "string" && patch.google.clientSecret.length) g.secretEnc = await encryptString(secretKey(svc), patch.google.clientSecret);
  }
  const next: StoredAuth = {
    allowSignups: patch.allowSignups ?? cur.allowSignups ?? true,
    requireEmailVerification: patch.requireEmailVerification ?? cur.requireEmailVerification ?? true,
    google: g,
  };
  await putDoc(svc, tenant.id, DOC_KEY, next);
  return getAuthConfig(svc, tenant);
}

/** Server-side use only (OAuth code exchange). */
export async function getGoogleCredentials(svc: Services, tenant: Tenant): Promise<{ clientId: string; clientSecret: string } | null> {
  const s = await load(svc, tenant);
  if (usesPlatformGoogle(svc, s)) return platformGoogleCreds(svc);
  if (!s.google?.enabled || !s.google.clientId || !s.google.secretEnc) return null;
  try { return { clientId: s.google.clientId, clientSecret: await decryptString(secretKey(svc), s.google.secretEnc) }; }
  catch { return null; }
}

/** Admin-only (not staff): the setup key or a session with role "admin". */
export async function requireFullAdmin(c: Ctx): Promise<Principal> {
  const p = await c.requireAdmin();
  if (p.via !== "key" && p.user.role !== "admin") throw forbidden("admin_only", "Only store admins can do this");
  return p;
}
