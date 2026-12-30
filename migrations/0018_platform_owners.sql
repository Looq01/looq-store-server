-- Platform owner accounts: the people who may open the owner dashboard at admin.looqstore.com.
-- Schema only. There is NO sign-up for this: rows are created from the backend by the operator (see src/owner/accounts.ts).
-- password_hash is NULL for an owner who only signs in with Google.
CREATE TABLE IF NOT EXISTS platform_owners (
  email TEXT PRIMARY KEY,          -- lower-case
  password_hash TEXT,              -- pbkdf2$... (same format as shop users), NULL = Google sign-in only
  created_at INTEGER NOT NULL      -- epoch seconds
);
