/**
 * Platform owner accounts (table platform_owners). Never a public sign-up: an owner is created from the backend by the
 * operator, with the setup key (ADMIN_KEY). Nothing is seeded by any migration.
 *
 * CREATE AN OWNER (operator, run by hand once; replace the placeholders):
 *
 *   curl -X POST https://admin.looqstore.com/api/system/owners \
 *     -H "x-admin-key: <ADMIN_KEY>" -H "content-type: application/json" \
 *     -d '{"email":"you@example.com","password":"<A-LONG-PASSWORD-OF-12+-CHARACTERS>"}'
 *
 * Leave "password" out for a Google-only owner. Posting an existing email again with a password replaces it (a reset).
 * Without the endpoint, a Google-only owner can also be added straight in D1:
 *
 *   npx wrangler d1 execute looq-store --remote --command "INSERT INTO platform_owners (email, password_hash, created_at) VALUES ('you@example.com', NULL, strftime('%s','now'))"
 *
 * Remove an owner (signs them out too, on their next request):
 *
 *   npx wrangler d1 execute looq-store --remote --command "DELETE FROM platform_owners WHERE email = 'you@example.com'"
 */
import { dummyVerify, hashPassword, verifyPassword } from "../crypto/index.js";
import type { Services } from "../services.js";

export const normEmail = (e: string) => e.trim().toLowerCase();

export const findOwner = (svc: Services, email: string) =>
  svc.db.first<{ email: string; password_hash: string | null }>("SELECT email, password_hash FROM platform_owners WHERE email = ?", normEmail(email));

/** Email + password check. Always does one PBKDF2 run, so timing doesn't reveal whether the email exists. */
export async function checkOwnerPassword(svc: Services, email: string, password: string): Promise<string | null> {
  const row = await findOwner(svc, email);
  if (!row?.password_hash) { await dummyVerify(password); return null; }
  return (await verifyPassword(password, row.password_hash)) ? row.email : null;
}

export async function saveOwner(svc: Services, email: string, password: string | null): Promise<{ created: boolean }> {
  const e = normEmail(email);
  const hash = password ? await hashPassword(password) : null;
  const existing = await svc.db.first<{ email: string }>("SELECT email FROM platform_owners WHERE email = ?", e);
  if (existing) {
    if (hash) await svc.db.run("UPDATE platform_owners SET password_hash = ? WHERE email = ?", hash, e);
    return { created: false };
  }
  await svc.db.run("INSERT INTO platform_owners (email, password_hash, created_at) VALUES (?,?,?)", e, hash, Math.floor(Date.now() / 1000));
  return { created: true };
}
