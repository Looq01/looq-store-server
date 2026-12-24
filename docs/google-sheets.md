# Google Sheets: two ways to connect

A store's catalogue (and its order tabs) can live in a Google Sheet. The owner picks one of two ways in **Admin → Data source**. Both are supported side by side; each store uses exactly one per sheet (`source.auth`).

| | A. Connect Google Sheet (recommended) | B. Share with our robot (fallback) |
|---|---|---|
| Owner does | signs in with Google, picks the sheet in Google's file picker | shares the sheet with our service-account e-mail as Editor, pastes the link |
| Access we get | **only the picked file** (`drive.file`, a non-sensitive scope: no Google app verification needed) | any sheet shared with the robot |
| Stored | per-store refresh token, AES-GCM encrypted in D1 (`google_connections`) | nothing per store |
| `source.auth` | `"oauth"` | `"service_account"` (default, also for stores that existed before) |
| Needs | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_PICKER_API_KEY` | `GOOGLE_SA_EMAIL`, `GOOGLE_SA_PRIVATE_KEY` |

If the three values for A are not all set, the admin hides option A and shows only B.

## Flow (A)

1. Admin calls `POST /api/admin/google/sheets/connect` and goes to the returned Google URL (scope `drive.file openid email`, `access_type=offline`, `prompt=consent`).
2. Google redirects to `${PUBLIC_API_URL}/api/google/sheets/callback` (Google forbids wildcard redirect URIs, so this lives on the API host). The `state` is an HMAC-signed token (`SESSION_SECRET`, 10 min) carrying store id, user id, admin origin and return path: no KV/D1 write. The callback only ever redirects to that store's admin origin (`ADMIN_URL` template, else `https://<slug>-admin.<BASE_DOMAIN>`; localhost only when `NODE_ENV=development`).
3. The refresh token is encrypted (HKDF-SHA256 from `SESSION_SECRET`, AES-GCM, tenant id as authenticated data) and stored; the browser lands on `<admin>/<page>?google=connected`.
4. The admin opens the Google Picker with a short-lived access token from `GET /api/admin/google/sheets/picker` (`{ accessToken, apiKey, appId, googleEmail }`). On pick it calls `POST /api/admin/google/sheets/select { spreadsheetId }`: the server proves access, points the store's source at the sheet with `auth: "oauth"` (same save path as pasting a link: drops a stale column map, resets the catalogue, audits) and the admin continues to column mapping.
5. Reads and order mirroring (`looq_*` tabs) use the owner's access token (cached in isolate memory only). `drive.file` allows editing the picked file.

Other routes: `GET /api/admin/google/sheets/status` (`connected, googleEmail, serviceAccountEmail, pickerAvailable, sourceAuth, needsReconnect`), `DELETE /api/admin/google/sheets/connection`.

**Disconnect** revokes the grant at Google (best effort) and deletes the token. A store whose sheet was picked with Google keeps its source and column mapping but cannot be read: `needsReconnect` is true, the catalogue shows its last known copy, checkout order-mirroring pauses. Connecting again and picking the sheet restores it. We deliberately do **not** fall back to the robot silently (the sheet was never shared with it). A revoked/expired grant (`invalid_grant`) is handled the same way (the dead row is deleted).

Stores that save the *same* sheet again by link keep `oauth`; pasting a *different* link switches the store to the robot.

## Google Cloud setup (once, for the platform)

1. Create/choose a project. Note its **project number** (Picker `appId`; derived from the client id unless `GOOGLE_PROJECT_NUMBER` is set).
2. **APIs & Services → Library**: enable **Google Sheets API**, **Google Drive API** and **Google Picker API**.
3. **OAuth consent screen**: External, app name, support e-mail, domains. Scopes: `openid`, `email`, `…/auth/drive.file` (non-sensitive). Publish to production (testing mode expires refresh tokens after 7 days).
4. **Credentials → OAuth client ID** (Web application). Authorized redirect URIs (exact, no wildcards):
   - `https://api.looqstore.com/api/auth/google/callback` (sign-in)
   - `https://api.looqstore.com/api/google/sheets/callback` (Connect Google Sheet)
5. **Credentials → API key** for the Picker. Application restriction: HTTP referrers `https://*.looqstore.com/*`. API restriction: Google Picker API. It is public by design (it ships to the browser).
6. Set on the Worker: secrets `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (`npx wrangler secret put …`); var or secret `GOOGLE_PICKER_API_KEY`; optional `GOOGLE_PROJECT_NUMBER`. Apply migration `0009_google_connections.sql` (`wrangler d1 migrations apply`).

`GOOGLE_CLIENT_ID/SECRET` also act as the **fallback client for Google sign-in**: a store that has not saved its own client (Settings → Sign-in) gets Google sign-in with the platform client unless it switched it off.

## Admin CSP

The admin's `_headers` allows what the Picker needs: `script-src https://apis.google.com`, `frame-src https://docs.google.com https://drive.google.com https://accounts.google.com https://content.googleapis.com`, `connect-src https://www.googleapis.com https://content.googleapis.com`, `img-src https://*.googleusercontent.com https://ssl.gstatic.com`. `scripts/cloudflare-prepare.mjs` still rewrites the placeholders around them.
