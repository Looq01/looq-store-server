import { z } from "zod";

/** Remove control chars + collapse whitespace. */
export const cleanText = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();

export const emailSchema = z.string().max(254).transform((s) => s.trim().toLowerCase()).pipe(z.string().email().max(254));
export const nameSchema = z.string().max(300).transform(cleanText).pipe(z.string().min(1).max(100));
export const phoneSchema = z.string().max(40).transform(cleanText).pipe(z.string().regex(/^(|\+?[0-9][0-9 ()\-]{5,19})$/, "Invalid phone number"));
export const tokenSchema = z.string().min(20).max(200);

export const MIN_PASSWORD = 10;
export const MAX_PASSWORD = 200;
const DENY = new Set([
  "password12", "password123", "password1234", "passw0rd123", "1234567890", "12345678910", "0123456789", "qwertyuiop", "qwerty12345",
  "iloveyou123", "letmein1234", "welcome1234", "administrator", "admin12345", "abcdefghij", "1q2w3e4r5t", "changeme123", "looqstore123",
]);
export const passwordSchema = z.string().min(MIN_PASSWORD, `Use at least ${MIN_PASSWORD} characters`).max(MAX_PASSWORD)
  .refine((p) => !DENY.has(p.toLowerCase()) && !/^(.)\1+$/.test(p), "That password is too common");

export const roleSchema = z.enum(["customer", "staff", "admin"]);

/** Only same-origin PATHS are accepted for post-login redirects. */
export function safeRedirectPath(p: string | undefined | null): string {
  if (!p || p.length > 500) return "/";
  if (!p.startsWith("/") || p.startsWith("//") || p.includes("\\") || /[\u0000-\u001f\u007f]/.test(p)) return "/";
  try {
    const u = new URL(p, "http://x.invalid");
    if (u.host !== "x.invalid") return "/";
  } catch { return "/"; }
  return p;
}
