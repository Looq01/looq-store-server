/** Web Crypto only (works on Workers and Node 20+). */
const enc = new TextEncoder();
const dec = new TextDecoder();

export const toB64Url = (buf: ArrayBuffer | Uint8Array): string => {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
export const fromB64Url = (s: string): Uint8Array => {
  const p = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(p);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
export const toHex = (buf: ArrayBuffer | Uint8Array): string => [...(buf instanceof Uint8Array ? buf : new Uint8Array(buf))].map((x) => x.toString(16).padStart(2, "0")).join("");

export function randomToken(bytes = 32): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return toB64Url(b);
}
export const randomId = (prefix: string): string => `${prefix}_${randomToken(12)}`;
/** 6-digit style codes are not used for security tokens; this is for human-friendly order numbers. */
export function randomDigits(n: number): string {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return [...b].map((x) => String(x % 10)).join("");
}

export async function sha256Hex(s: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

/** Constant-time string compare (length leak only). */
export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

async function hmacKey(secret: string, usage: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, usage);
}
export async function hmacHex(secret: string, data: string): Promise<string> {
  return toHex(await crypto.subtle.sign("HMAC", await hmacKey(secret, ["sign"]), enc.encode(data)));
}
export async function hmacB64(secret: string, data: string): Promise<string> {
  return toB64Url(await crypto.subtle.sign("HMAC", await hmacKey(secret, ["sign"]), enc.encode(data)));
}

/* ---------- passwords: PBKDF2-SHA256 (Workers caps iterations at 100k) ---------- */
export const PBKDF2_ITERATIONS = 100_000;
async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations }, key, 256));
}
export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const h = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toB64Url(salt)}$${toB64Url(h)}`;
}
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, it, salt, hash] = stored.split("$");
  if (alg !== "pbkdf2" || !it || !salt || !hash) return false;
  const h = await pbkdf2(password, fromB64Url(salt), Number(it));
  return safeEqual(toB64Url(h), hash);
}
/** Run when the account doesn't exist so timing doesn't reveal it. */
export async function dummyVerify(password: string): Promise<void> {
  await pbkdf2(password, new Uint8Array(16), PBKDF2_ITERATIONS);
}

/* ---------- AES-GCM at rest (stored credentials) ---------- */
async function aesKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(`looq-store/aes/v1/${secret}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encryptString(secret: string, plain: string): Promise<string> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, await aesKey(secret), enc.encode(plain));
  return `v1.${toB64Url(iv)}.${toB64Url(ct)}`;
}
export async function decryptString(secret: string, packed: string): Promise<string> {
  const [v, iv, ct] = packed.split(".");
  if (v !== "v1" || !iv || !ct) throw new Error("bad ciphertext");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64Url(iv) as BufferSource }, await aesKey(secret), fromB64Url(ct) as BufferSource);
  return dec.decode(pt);
}

/* ---------- purpose-bound AES-GCM (HKDF-SHA256 key per purpose, optional AAD) ---------- */
async function hkdfAesKey(secret: string, purpose: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("looq-store/hkdf/v1"), info: enc.encode(purpose) },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
/** Encrypts `plain` under a key derived from `secret` for `purpose`. `aad` (e.g. the tenant id) is authenticated: a ciphertext copied to another row/tenant fails to decrypt. */
export async function sealString(secret: string, purpose: string, aad: string, plain: string): Promise<string> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource, additionalData: enc.encode(aad) as BufferSource }, await hkdfAesKey(secret, purpose), enc.encode(plain));
  return `v2.${toB64Url(iv)}.${toB64Url(ct)}`;
}
export async function openString(secret: string, purpose: string, aad: string, packed: string): Promise<string> {
  const [v, iv, ct] = packed.split(".");
  if (v !== "v2" || !iv || !ct) throw new Error("bad ciphertext");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64Url(iv) as BufferSource, additionalData: enc.encode(aad) as BufferSource }, await hkdfAesKey(secret, purpose), fromB64Url(ct) as BufferSource);
  return dec.decode(pt);
}

/* ---------- signed, expiring tokens (stateless) ---------- */
export async function signToken(secret: string, payload: Record<string, unknown>, ttlSeconds: number): Promise<string> {
  const body = toB64Url(enc.encode(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds })));
  return `${body}.${await hmacB64(secret, body)}`;
}
export async function verifyToken<T = Record<string, unknown>>(secret: string, token: string): Promise<(T & { exp: number }) | null> {
  const [body, sig] = token.split(".");
  if (!body || !sig || !safeEqual(sig, await hmacB64(secret, body))) return null;
  try {
    const p = JSON.parse(dec.decode(fromB64Url(body)));
    return p.exp > Math.floor(Date.now() / 1000) ? p : null;
  } catch { return null; }
}

/* ---------- RS256 JWT (Google service account + id_token verification) ---------- */
function pemToDer(pem: string): Uint8Array {
  const b64 = pem.replace(/\\n/g, "\n").replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
export async function signJwtRS256(privateKeyPem: string, header: Record<string, unknown>, claims: Record<string, unknown>): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", pemToDer(privateKeyPem) as BufferSource, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const input = `${toB64Url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT", ...header })))}.${toB64Url(enc.encode(JSON.stringify(claims)))}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(input));
  return `${input}.${toB64Url(sig)}`;
}
export async function verifyJwtRS256(jwt: string, jwk: JsonWebKey): Promise<Record<string, any> | null> {
  const [h, p, s] = jwt.split(".");
  if (!h || !p || !s) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromB64Url(s) as BufferSource, enc.encode(`${h}.${p}`));
  return ok ? JSON.parse(dec.decode(fromB64Url(p))) : null;
}
export const decodeJwtPart = (part: string): any => JSON.parse(dec.decode(fromB64Url(part)));

export async function pkceChallenge(verifier: string): Promise<string> {
  return toB64Url(await crypto.subtle.digest("SHA-256", enc.encode(verifier)));
}
