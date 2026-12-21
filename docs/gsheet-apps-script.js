/**
 * Looq Store: instant refresh when the owner edits their Google Sheet.
 *
 * WITHOUT this script the store re-reads your sheet every ~60 seconds anyway. Install it to make edits show up
 * within a second or two.
 *
 * INSTALL (2 minutes)
 *  1. Open your Google Sheet -> Extensions -> Apps Script.
 *  2. Delete the sample code, paste this whole file, press Save.
 *  3. In the function dropdown pick `looqSetup`, edit the two values below (WEBHOOK_URL and SECRET) and press Run.
 *     Google asks you to authorise the script once (it only needs to call your store and read this sheet).
 *       WEBHOOK_URL = https://<your-store-subdomain>.<platform-domain>/webhooks/gsheet
 *       SECRET      = the GSHEET_WEBHOOK_SECRET your platform admin gave you
 *     (The URL and secret are saved in Script Properties, not in the code, so they are not visible to sheet viewers.)
 *  4. In the Apps Script sidebar choose Triggers (clock icon) -> Add Trigger:
 *       function: onLooqEdit   |  event source: From spreadsheet  |  event type: On edit
 *     (An INSTALLABLE trigger is required: the simple `onEdit` trigger is not allowed to call external URLs.)
 *  5. Edit any cell in your product tab: the store refreshes right away.
 *
 * The script never sends sheet contents, only a tiny "something changed" ping with the secret in a header.
 */

function looqSetup() {
  var WEBHOOK_URL = 'https://your-store.example.com/webhooks/gsheet'; // <- change me
  var SECRET = 'paste-the-webhook-secret-here';                       // <- change me
  if (/your-store\.example\.com/.test(WEBHOOK_URL) || /paste-the/.test(SECRET)) {
    throw new Error('Edit WEBHOOK_URL and SECRET in looqSetup() first.');
  }
  PropertiesService.getScriptProperties().setProperties({ LOOQ_WEBHOOK_URL: WEBHOOK_URL, LOOQ_WEBHOOK_SECRET: SECRET });
  Logger.log('Saved. Now add an "On edit" trigger for onLooqEdit (see the install notes at the top).');
}

/** Installable "On edit" trigger target. Debounced: at most one ping every 3 seconds. */
function onLooqEdit(e) {
  var props = PropertiesService.getScriptProperties();
  var url = props.getProperty('LOOQ_WEBHOOK_URL');
  var secret = props.getProperty('LOOQ_WEBHOOK_SECRET');
  if (!url || !secret) return;

  // Ignore edits to the tabs Looq writes to itself (orders, stock log): they do not change the catalogue.
  try {
    var name = e && e.range && e.range.getSheet().getName();
    if (name && /^looq_/i.test(name)) return;
  } catch (err) { /* ignore */ }

  var cache = CacheService.getScriptCache();
  if (cache.get('looq_recent')) return;
  cache.put('looq_recent', '1', 3);

  try {
    UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'X-Webhook-Secret': secret },
      payload: JSON.stringify({ source: 'apps-script', at: new Date().toISOString() }),
      muteHttpExceptions: true,
    });
  } catch (err) {
    console.error('Looq webhook failed: ' + err);
  }
}

/** Optional: run once from the editor to test the connection. Check Executions / the log for the HTTP status. */
function looqTestPing() {
  var props = PropertiesService.getScriptProperties();
  var res = UrlFetchApp.fetch(props.getProperty('LOOQ_WEBHOOK_URL'), {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Webhook-Secret': props.getProperty('LOOQ_WEBHOOK_SECRET') },
    payload: '{}',
    muteHttpExceptions: true,
  });
  Logger.log('Webhook answered HTTP ' + res.getResponseCode() + ' (202 = OK, 401 = wrong secret, 503 = not enabled on the server)');
}
