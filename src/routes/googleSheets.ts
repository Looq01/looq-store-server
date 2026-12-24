/**
 * "Connect Google Sheet": OAuth (drive.file) + Google Picker, as an alternative to sharing the sheet with the robot e-mail.
 *
 *   POST   /api/admin/google/sheets/connect      -> { url }  Google consent screen
 *   GET    /api/google/sheets/callback           (API host, no tenant) -> 302 back to the shop's admin host
 *   GET    /api/admin/google/sheets/picker       -> { accessToken, apiKey, appId, googleEmail }
 *   POST   /api/admin/google/sheets/select       { spreadsheetId, name? }
 *   DELETE /api/admin/google/sheets/connection
 *   GET    /api/admin/google/sheets/status
 *
 * Google forbids wildcard redirect URIs, so the callback lives on the API host (PUBLIC_API_URL) and the browser is then
 * sent back to <slug>-admin.<base>. State is an HMAC-signed, expiring token (no KV / D1 write per attempt).
 */
import { z } from "zod";
import type { Ctx, Router } from "../http/router.js";
import { HttpError, conflict, notFound, unavailable } from "../http/errors.js";
import { json, redirect } from "../http/respond.js";
import { requireFullAdmin } from "../auth/guard.js";
import { safeRedirectPath } from "../auth/validate.js";
import { findUserById } from "../auth/users.js";
import { tenantById } from "../tenancy/tenants.js";
import { invalidateCatalog } from "../catalog/service.js";
import { serviceAccountEmail } from "../sources/gsheet.js";
import { bodyZ } from "../sources/types.js";
import { audit } from "../integrations/store.js";
import {
  CONNECT_SCOPES, DRIVE_FILE_SCOPE, GOOGLE_AUTH_URL, GOOGLE_TOKEN_URL, adminOriginFor, deleteConnection, emailFromIdToken, getConnection,
  googleProjectNumber, googleSheetsCreds, oauthAccessToken, pickerAvailable, revokeAtGoogle, saveConnection, sheetsRedirectUri,
  signState, validateAdminOrigin, verifyState,
} from "../sources/gsheetOauth.js";
import { assertSheetFree, commitSourceConfig, publicConfig } from "./mapping.js";
import type { SourceConfig } from "../tenancy/tenants.js";

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const actorOf = (me: { via: string; user: { id: string } }) => (me.via === "key" ? "admin-key" : `user:${me.user.id}`);

/** `<origin><path>?google=…` with the path already validated as a same-origin path. */
function backTo(origin: string, path: string, params: Record<string, string>): string {
  const u = new URL(path, origin);
  if (u.origin !== origin) u.href = `${origin}/`;
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}
const noStore = { "cache-control": "no-store" };

const ConnectBody = z.object({ returnTo: z.string().max(500).optional() });
const SelectBody = z.object({ spreadsheetId: z.string().trim().regex(/^[A-Za-z0-9_-]{20,128}$/, "Not a Google spreadsheet id"), name: z.string().trim().max(300).optional() });

export function register(r: Router): void {
  r.post("/api/admin/google/sheets/connect", async (c) => {
    const me = await requireFullAdmin(c);
    if (!googleSheetsCreds(c.svc)) throw unavailable("google_not_configured", "Connecting a Google account is not set up on this server yet. Share the sheet with our robot e-mail instead.");
    const b = await bodyZ(c, ConnectBody);
    // the browser goes back to the admin host that started the flow; anything that is not THIS store's admin origin is ignored
    const origin = validateAdminOrigin(c.svc, c.tenant, c.header("origin")) ?? adminOriginFor(c.svc, c.tenant);
    if (!origin) throw unavailable("misconfigured", "Set ADMIN_URL or BASE_DOMAIN so the server knows where this store's admin lives");
    const state = await signState(c.svc, { t: c.tenant.id, u: me.user.id, o: origin, p: safeRedirectPath(b.returnTo) });
    const q = new URLSearchParams({
      client_id: googleSheetsCreds(c.svc)!.clientId,
      redirect_uri: sheetsRedirectUri(c.svc, c.url.origin, c.tenant.slug),
      response_type: "code",
      scope: CONNECT_SCOPES,
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      state,
    });
    return json({ url: `${GOOGLE_AUTH_URL}?${q}` });
  }, { access: "admin", rate: { limit: 40, windowSec: 60, name: "gsheets-connect" } });

  r.get("/api/google/sheets/callback", async (c) => {
    const state = await verifyState(c.svc, c.query("state") ?? "");
    if (!state) throw new HttpError(400, "invalid_state", "This link is invalid or has expired. Go back to your store admin and press Connect Google Sheet again.", undefined, noStore);
    const tenant = await tenantById(c.svc, state.t);
    if (!tenant) throw notFound("tenant_not_found", "No store lives at this address");
    const origin = validateAdminOrigin(c.svc, tenant, state.o);
    if (!origin) throw new HttpError(400, "invalid_origin", "Cannot return to that address.", undefined, noStore);
    const path = safeRedirectPath(state.p);
    const failTo = (reason: string) => redirect(backTo(origin, path, { google: "error", reason }), 302, noStore);

    if (c.query("error")) return failTo(c.query("error") === "access_denied" ? "cancelled" : "google_error");
    const code = c.query("code") ?? "";
    if (!code || code.length > 2048) return failTo("google_error");
    const creds = googleSheetsCreds(c.svc);
    if (!creds) return failTo("not_configured");

    // the person who started the flow must still be an enabled admin of this store
    if (state.u !== "admin-key") {
      const u = await findUserById(c.svc, tenant.id, state.u);
      if (!u || u.disabled || u.role !== "admin") return failTo("not_allowed");
    }

    let refresh = "", scope = "", email = "";
    try {
      const res = await fetch(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, client_id: creds.clientId, client_secret: creds.clientSecret, redirect_uri: sheetsRedirectUri(c.svc, c.url.origin, tenant.slug), grant_type: "authorization_code" }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`token endpoint ${res.status}`);
      const body = (await res.json()) as { refresh_token?: string; scope?: string; id_token?: string };
      refresh = body.refresh_token ?? "";
      scope = body.scope ?? "";
      email = emailFromIdToken(body.id_token);
    } catch (e) {
      console.error("[google-sheets] code exchange failed:", e instanceof Error ? e.message : "error");
      return failTo("exchange_failed");
    }
    // Google's granular consent lets the person untick the Drive checkbox
    if (!scope.split(/\s+/).includes(DRIVE_FILE_SCOPE)) return failTo("scope_missing");
    if (!refresh) return failTo("no_refresh_token");
    await saveConnection(c.svc, tenant.id, email, refresh, scope);
    await audit(c.svc, tenant.id, state.u === "admin-key" ? "admin-key" : `user:${state.u}`, "admin", "google_sheets_connected", { email });
    return redirect(backTo(origin, path, { google: "connected" }), 302, noStore);
  }, { noTenant: true, rate: { limit: 40, windowSec: 300, name: "gsheets-callback" } });

  r.get("/api/admin/google/sheets/status", async (c) => {
    const [conn, robot] = await Promise.all([getConnection(c.svc, c.tenant.id), serviceAccountEmail(c.svc, c.tenant)]);
    const src = c.tenant.config.source;
    return json({
      connected: !!conn,
      googleEmail: conn?.googleEmail ?? "",
      serviceAccountEmail: robot ?? undefined,
      pickerAvailable: pickerAvailable(c.svc),
      sourceAuth: src.kind === "gsheet" ? src.auth ?? "service_account" : undefined,
      /** the store's sheet was picked with Google but the account is no longer connected */
      needsReconnect: src.kind === "gsheet" && src.auth === "oauth" && !conn,
    });
  }, { access: "admin" });

  r.get("/api/admin/google/sheets/picker", async (c) => {
    await requireFullAdmin(c);
    if (!pickerAvailable(c.svc)) throw unavailable("picker_unavailable", "The Google file picker is not set up on this server.");
    const conn = await getConnection(c.svc, c.tenant.id);
    if (!conn) throw conflict("google_not_connected", "Connect your Google account first.");
    const accessToken = await oauthAccessToken(c.svc, c.tenant.id);
    return json({ accessToken, apiKey: c.svc.env.GOOGLE_PICKER_API_KEY, appId: googleProjectNumber(c.svc), googleEmail: conn.googleEmail });
  }, { access: "admin", rate: { limit: 60, windowSec: 60, name: "gsheets-picker" } });

  r.post("/api/admin/google/sheets/select", async (c) => {
    const me = await requireFullAdmin(c);
    const b = await bodyZ(c, SelectBody);
    const conn = await getConnection(c.svc, c.tenant.id);
    if (!conn) throw conflict("google_not_connected", "Connect your Google account first.");
    // prove the connected account can open it (drive.file only covers files the person picked with our Picker)
    const token = await oauthAccessToken(c.svc, c.tenant.id);
    let res: Response;
    try {
      res = await fetch(`${SHEETS}/${b.spreadsheetId}?fields=spreadsheetId,properties.title`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new HttpError(502, "google_unreachable", "Could not reach Google Sheets. Try again in a moment.");
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) throw new HttpError(422, "sheet_no_access", "The connected Google account cannot open that sheet. Pick it again with the Google file picker.");
    if (!res.ok) throw new HttpError(502, "google_error", `Google Sheets error ${res.status}`);
    const meta = (await res.json()) as { spreadsheetId?: string; properties?: { title?: string } };
    const id = meta.spreadsheetId || b.spreadsheetId;
    await assertSheetFree(c, id);

    const prev = c.tenant.config.source;
    const next: SourceConfig = { kind: "gsheet", sheetUrl: `https://docs.google.com/spreadsheets/d/${id}/edit`, spreadsheetId: id, auth: "oauth" };
    if (prev.kind === "gsheet" && prev.spreadsheetId === id && prev.productsTab) next.productsTab = prev.productsTab;
    await commitSourceConfig(c, me, next, `gsheet:${id}`);
    await audit(c.svc, c.tenant.id, actorOf(me), "admin", "google_sheet_selected", { spreadsheetId: id });
    return json({ ...publicConfig(next), title: meta.properties?.title ?? b.name ?? "", googleEmail: conn.googleEmail });
  }, { access: "admin", rate: { limit: 30, windowSec: 60, name: "gsheets-select" } });

  /**
   * Disconnect = revoke the grant at Google (best effort) and forget the token. A source that was picked with Google is LEFT as it is
   * (same sheet, same column mapping) but cannot be read any more: status shows `needsReconnect: true`, the catalogue serves its last
   * known copy, checkout order-mirroring pauses, and reconnecting + picking the sheet again restores everything. We do not silently fall
   * back to the robot e-mail: the sheet was never shared with it, so that would only produce confusing "no access" errors.
   */
  r.del("/api/admin/google/sheets/connection", async (c) => {
    const me = await requireFullAdmin(c);
    const revoked = await revokeAtGoogle(c.svc, c.tenant.id);
    await deleteConnection(c.svc, c.tenant.id);
    const src = c.tenant.config.source;
    const needsReconnect = src.kind === "gsheet" && src.auth === "oauth";
    if (needsReconnect) invalidateCatalog(c.tenant.id);
    await audit(c.svc, c.tenant.id, actorOf(me), "admin", "google_sheets_disconnected", { revoked });
    return json({ ok: true, revoked, needsReconnect });
  }, { access: "admin", rate: { limit: 20, windowSec: 60, name: "gsheets-disconnect" } });
}
