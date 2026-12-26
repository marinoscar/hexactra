'use strict';
// The one table of connection problems (E58.17, #1245): for each closed code a connection, a connection test or a capability call
// returns, a plain-language headline (what happened, in one sentence), the one thing that fixes it, the words of the card's chip, and
// the action button. Built from codes only, never from a provider's text. The API (the diagnostics summary, the notification of a
// broken connection, the text a run reads), the web app (the Test dialog, the connection card) and the docs table in
// docs/connections.md (scripts/diagnostics-doc.mjs) read it. apps/api/test/connection-problems.spec.ts fails when a code a connection
// can return has no entry.
//
// Placeholders: `{provider}` (Google, Microsoft, or "the service"), `{api}` (a Google API's name, or "an API it needs").
//
// Actions (a closed list): `reconnect` (a new sign-in), `test` (try again: run the test), `resume` (switch the connection on),
// `change_capabilities` (switch a capability on or ask for a permission again), `provider_console` (the provider's own console: an
// administrator's fix), `admin_settings` (Administration, Connections: an administrator's fix), `none`.
// `who: 'admin'` means only an administrator can fix it: anyone else reads "Ask your administrator" and gets no button.

const RECONNECT = 'Press Reconnect and sign in again.';
const TRY_LATER = 'Nothing was changed. Press Test again in a few minutes.';
const TESTING_NOTE =
  "If this happens again about 7 days after each sign-in, the administrator's Google app is still in Testing: in Google Cloud, OAuth consent screen, press Publish app.";

/** code → { chip, headline, fix, action, who?, note? }. */
const CONNECTION_PROBLEMS = {
  // Sign-in: a reconnect fixes it.
  UNAUTHORIZED: { chip: 'Sign-in rejected', headline: "{provider} stopped accepting Hexactra's sign-in (it was revoked or expired).", fix: RECONNECT, action: 'reconnect', note: TESTING_NOTE },
  TOKEN_REJECTED: { chip: 'Sign-in rejected', headline: "{provider} stopped accepting Hexactra's sign-in (it was revoked or expired).", fix: RECONNECT, action: 'reconnect', note: TESTING_NOTE },
  GRANT_REVOKED: { chip: 'Sign-in rejected', headline: "{provider} stopped accepting Hexactra's sign-in (it was revoked or expired).", fix: RECONNECT, action: 'reconnect', note: TESTING_NOTE },
  CONSENT_SCREEN_TESTING_EXPIRY: {
    chip: 'Sign-in expired',
    headline: "Google ended Hexactra's sign-in after 7 days because the administrator's Google app is still in Testing.",
    fix: 'Press Reconnect to use it now. To stop it happening every week, the administrator publishes the app in Google Cloud (OAuth consent screen, Publish app).',
    action: 'reconnect',
  },
  CONNECTION_NEEDS_RECONNECT: { chip: 'Needs reconnect', headline: "{provider} no longer accepts this account's sign-in.", fix: RECONNECT, action: 'reconnect' },
  NO_REFRESH_TOKEN: { chip: 'Sign-in missing', headline: "Hexactra's saved sign-in for this account is missing, so it cannot stay signed in.", fix: RECONNECT, action: 'reconnect' },
  TOKEN_STORE_FAILED: { chip: 'Sign-in not saved', headline: 'Hexactra could not save the renewed sign-in for this account.', fix: RECONNECT, action: 'reconnect' },
  AUTH_REFUSED: { chip: 'Sign-in rejected', headline: 'The server refused the sign-in Hexactra has for it.', fix: 'Press Reconnect and give it a new sign-in.', action: 'reconnect' },
  NO_SECRET: { chip: 'Sign-in missing', headline: 'The token Hexactra saved for this server is gone.', fix: 'Press Reconnect and give it the token again.', action: 'reconnect' },
  NEEDS_A_SIGN_IN: { chip: 'Not checked', headline: "{provider}'s answer does not tell whether the app's client id and secret are accepted.", fix: 'Connect an account to check them.', action: 'none', who: 'admin' },
  // Permissions.
  PERMISSION_MISSING: { chip: 'Permission missing', headline: "Hexactra wasn't given a permission this needs.", fix: 'Press Reconnect and allow it on the consent screen.', action: 'reconnect' },
  FORBIDDEN: { chip: 'Permission missing', headline: '{provider} refused: this account is not allowed to do this.', fix: 'Press Reconnect and allow everything on the consent screen.', action: 'reconnect' },
  DRIVE_RECONNECT_FOR_FULL: { chip: 'Needs your whole Drive', headline: 'Hexactra can see only the Drive files it created or you picked.', fix: 'Press Reconnect to give it your whole Drive.', action: 'reconnect' },
  CAPABILITY_OFF: { chip: 'Switched off', headline: 'This is switched off for this account.', fix: 'Switch it on in "Change what it can do" if you want it used.', action: 'change_capabilities' },
  ADMIN_CONSENT_REQUIRED: { chip: 'Needs admin approval', headline: "The account's organization requires an administrator to approve Hexactra before anyone can use it.", fix: "Send the approval link from the Connect dialog to your organization's administrator, then press Reconnect.", action: 'reconnect' },
  TENANT_NOT_ALLOWED: { chip: 'Not your organization', headline: 'Your administrator allows only accounts of your organization here, and this one belongs to another.', fix: 'Choose who may connect in Administration, Connections, or connect a work account of your organization.', action: 'admin_settings', who: 'admin' },
  // The deployment's app at the provider: an administrator's fix.
  API_DISABLED: { chip: 'API off', headline: "The {api} is turned off in the administrator's Google Cloud project.", fix: 'Turn it on there, then press Test.', action: 'provider_console', who: 'admin' },
  API_DISABLED_GMAIL: { chip: 'API off', headline: "The Gmail API is turned off in the administrator's Google Cloud project.", fix: 'Turn it on there, then press Test.', action: 'provider_console', who: 'admin' },
  API_DISABLED_CALENDAR: { chip: 'API off', headline: "The Google Calendar API is turned off in the administrator's Google Cloud project.", fix: 'Turn it on there, then press Test.', action: 'provider_console', who: 'admin' },
  API_DISABLED_DRIVE: { chip: 'API off', headline: "The Google Drive API is turned off in the administrator's Google Cloud project.", fix: 'Turn it on there (documents also need the Docs and Sheets APIs), then press Test.', action: 'provider_console', who: 'admin' },
  API_DISABLED_DOCS: { chip: 'API off', headline: "The Google Docs API is turned off in the administrator's Google Cloud project.", fix: 'Turn it on there, then press Test.', action: 'provider_console', who: 'admin' },
  API_DISABLED_SHEETS: { chip: 'API off', headline: "The Google Sheets API is turned off in the administrator's Google Cloud project.", fix: 'Turn it on there, then press Test.', action: 'provider_console', who: 'admin' },
  API_DISABLED_PEOPLE: { chip: 'API off', headline: "The People API is turned off in the administrator's Google Cloud project.", fix: 'Turn it on there, then press Test.', action: 'provider_console', who: 'admin' },
  APP_REFUSED: { chip: 'App settings wrong', headline: "{provider} refused Hexactra's app settings: the Client ID or secret doesn't match the provider's project.", fix: 'Fix the Client ID and secret in Administration, Connections, then press Test.', action: 'admin_settings', who: 'admin' },
  APP_CREDENTIALS_REFUSED: { chip: 'App settings wrong', headline: "{provider} refused Hexactra's app settings: the Client ID or secret doesn't match the provider's project.", fix: 'Fix the Client ID and secret in Administration, Connections, then press Test.', action: 'admin_settings', who: 'admin' },
  APP_NOT_CONFIGURED: { chip: 'App not set up', headline: "Hexactra's app at {provider} is missing its Client ID or secret.", fix: 'Set them in Administration, Connections.', action: 'admin_settings', who: 'admin' },
  NOT_INSTALLED: { chip: 'Not installed', headline: 'This kind of connection is not installed on this console.', fix: 'Install it on the console.', action: 'none', who: 'admin' },
  PROVIDER_DISABLED: { chip: 'Switched off here', headline: 'Your administrator switched this kind of connection off for this console.', fix: 'Switch it on in Administration, Connections.', action: 'admin_settings', who: 'admin' },
  PROVIDER_OFF: { chip: 'Switched off here', headline: 'This provider is switched off for this console.', fix: 'Switch it on in Administration, Connections.', action: 'admin_settings', who: 'admin' },
  REDIRECT_NOT_HTTPS: { chip: 'Redirect not https', headline: '{provider} sends people back to an address that is not https.', fix: "Set the console's public address (APP_URL) to its https address and register that redirect at the provider.", action: 'admin_settings', who: 'admin' },
  APP_URL_MISMATCH: { chip: 'Redirect mismatch', headline: 'The redirect address Hexactra sends differs from the address you reached it on.', fix: 'Set APP_URL to the public address and register the same redirect at the provider.', action: 'admin_settings', who: 'admin' },
  TENANT_NOT_FOUND: { chip: 'Tenant not found', headline: "Microsoft does not know the tenant set for Hexactra's app.", fix: "Set your company's domain or directory (tenant) id in Administration, Connections.", action: 'admin_settings', who: 'admin' },
  PICKER_KEY_MISSING: { chip: 'Picker key missing', headline: 'The Google file picker has no API key, so owners cannot pick files in it.', fix: 'Save a browser API key restricted to the Google Picker API in Administration, Connections.', action: 'admin_settings', who: 'admin' },
  QUOTA_EXCEEDED: { chip: 'Quota used up', headline: 'The quota at {provider} is used up.', fix: 'It resets later; the administrator can raise it in the provider\'s console.', action: 'provider_console', who: 'admin' },
  REFRESH_STALE: { chip: 'Not renewed', headline: "This account's sign-in was not renewed for more than 44 hours, although a daily job should keep it fresh.", fix: "Check that the console's jobs are running.", action: 'none', who: 'admin' },
  CLOCK_SKEW: { chip: 'Clock off', headline: "The console's clock differs from {provider}'s by more than two minutes, so sign-ins may fail.", fix: 'Set the server to synchronise its clock (NTP).', action: 'none', who: 'admin' },
  // The account.
  CONNECTION_PAUSED: { chip: 'Paused', headline: 'This connection is paused, so nothing uses it.', fix: 'Switch it on to use it again.', action: 'resume' },
  CONNECTION_NOT_FOUND: { chip: 'Not found', headline: 'This connection no longer exists.', fix: 'Connect the account again on the Accounts and tools page.', action: 'none' },
  NO_MAILBOX: { chip: 'No mailbox', headline: 'This account has no mailbox {provider} can read.', fix: 'Switch Mail off for it, or connect another account.', action: 'change_capabilities' },
  MAILBOX_NOT_FOUND: { chip: 'No mailbox', headline: 'This Microsoft account has no Exchange Online mailbox.', fix: 'Switch Mail off for it, or connect an account that has a mailbox.', action: 'change_capabilities' },
  LICENSE_MISSING: { chip: 'No licence', headline: "The account's organization has not given it a licence for this service.", fix: "Ask the organization's administrator to assign one, or switch the capability off.", action: 'change_capabilities' },
  // Passing trouble: try again.
  UNAVAILABLE: { chip: 'Not reachable', headline: '{provider} did not answer, or answered with an error.', fix: TRY_LATER, action: 'test' },
  RATE_LIMITED: { chip: 'Slowed down', headline: '{provider} asked Hexactra to slow down.', fix: 'Wait a minute, then press Test again.', action: 'test' },
  REFUSED: { chip: 'Refused', headline: '{provider} refused to renew the sign-in this time.', fix: 'Press Test again later; if it keeps failing, press Reconnect.', action: 'test' },
  TIMEOUT: { chip: 'Too slow', headline: '{provider} did not answer in time.', fix: TRY_LATER, action: 'test' },
  DEADLINE_EXCEEDED: { chip: 'Too slow', headline: 'The test took longer than 20 seconds and the rest was not run.', fix: 'Press Test again in a few minutes.', action: 'test' },
  SLOW: { chip: 'Slow', headline: 'Everything works, but {provider} took more than 5 seconds to answer.', fix: 'Runs that use it may be slow; nothing to change.', action: 'none' },
  NETWORK: { chip: 'Network error', headline: 'The connection to {provider} failed.', fix: TRY_LATER, action: 'test' },
  ABORTED: { chip: 'Stopped', headline: 'The check was stopped before it finished.', fix: 'Press Test again.', action: 'test' },
  NOT_FOUND: { chip: 'Not found', headline: '{provider} answered that what this check reads does not exist for this account.', fix: 'Press Test again; if it keeps failing, connect the account again.', action: 'test' },
  FAILED: { chip: 'Failed', headline: '{provider} answered in a way Hexactra did not expect.', fix: 'Press Test again; if it keeps failing, tell your administrator.', action: 'test' },
  PROVIDER_ERROR: { chip: 'Failed', headline: '{provider} could not do it.', fix: 'Try again later.', action: 'test' },
  UNKNOWN: { chip: 'Failed', headline: 'Something failed that Hexactra has no words for.', fix: 'Press Test again; if it keeps failing, tell your administrator.', action: 'test' },
  TOO_LARGE: { chip: 'Too large', headline: 'The answer was larger than Hexactra reads.', fix: 'Use something smaller.', action: 'none' },
  // A request the agent made (a run's step), not the connection.
  INVALID_INPUT: { chip: 'Not valid', headline: 'The request was not valid.', fix: 'Nothing to fix on the connection.', action: 'none' },
  NOT_SUPPORTED: { chip: 'Not supported', headline: 'This account cannot do that.', fix: 'Nothing to fix on the connection.', action: 'none' },
  CONFLICT: { chip: 'Changed', headline: 'The item changed since it was read.', fix: 'Read it again and retry.', action: 'none' },
  NOTIFY_REQUIRED: { chip: 'Would email people', headline: 'The change would email the attendees, and notifying them was not allowed.', fix: 'Allow notifying them, or leave the event as it is.', action: 'none' },
  // An address-based server (MCP).
  MCP_PROTOCOL: { chip: 'Not an MCP server', headline: 'The server did not answer as an MCP server.', fix: 'Check the address.', action: 'none' },
  INVALID_URL: { chip: 'Bad address', headline: 'The address is not a valid URL.', fix: 'Check the address.', action: 'none' },
  SCHEME_NOT_ALLOWED: { chip: 'Not https', headline: 'The address does not start with https://.', fix: 'Use the https address.', action: 'none' },
  USERINFO_NOT_ALLOWED: { chip: 'Bad address', headline: 'The address contains a user name or password.', fix: 'Remove it and put a token in the sign-in instead.', action: 'none' },
  QUERY_NOT_ALLOWED: { chip: 'Bad address', headline: 'The address contains a query or a fragment.', fix: 'Remove it and put a token in the sign-in instead.', action: 'none' },
  PORT_NOT_ALLOWED: { chip: 'Port not allowed', headline: 'The address uses a port Hexactra does not connect to.', fix: 'Use the server\'s standard https address.', action: 'none' },
  PRIVATE_TARGET: { chip: 'Private address', headline: 'The address points at a private or internal network.', fix: 'Use a public address.', action: 'none' },
  UNRESOLVABLE: { chip: 'Not found', headline: 'The host name could not be found.', fix: 'Check the address, or press Test again later.', action: 'test' },
  HOST_NOT_ALLOWED: { chip: 'Host not allowed', headline: 'Your administrator allows only some hosts, and this one is not among them.', fix: 'Add it to the allowed hosts in Administration, Connections.', action: 'admin_settings', who: 'admin' },
  HOST_BLOCKED: { chip: 'Host blocked', headline: 'Your administrator blocked this host.', fix: 'Remove it from the blocked hosts in Administration, Connections.', action: 'admin_settings', who: 'admin' },
  REDIRECT: { chip: 'Redirected', headline: 'The server answered with a redirect, which Hexactra never follows.', fix: "Use the server's final address.", action: 'none' },
  RPC: { chip: 'Server error', headline: 'The server answered the request with an error.', fix: 'Press Test again; if it keeps failing, contact whoever runs the server.', action: 'test' },
};

const PROVIDER_NAMES = { google: 'Google', microsoft: 'Microsoft' };
const GOOGLE_API_NAMES = {
  'gmail.googleapis.com': 'Gmail API',
  'calendar-json.googleapis.com': 'Google Calendar API',
  'drive.googleapis.com': 'Google Drive API',
  'docs.googleapis.com': 'Google Docs API',
  'sheets.googleapis.com': 'Google Sheets API',
  'people.googleapis.com': 'People API',
};
/** The button of each action, as the owner reads it. */
const ACTION_LABELS = {
  reconnect: 'Reconnect',
  test: 'Test again',
  resume: 'Switch on',
  change_capabilities: 'Change what it can do',
  provider_console: 'Open the provider console',
  admin_settings: 'Open admin settings',
  none: '',
};

const fill = (s, provider, api) => {
  const p = PROVIDER_NAMES[provider] || 'the service';
  const out = s.replace(/\{provider\}/g, p).replace(/\{api\}/g, (api && GOOGLE_API_NAMES[api]) || 'API it needs');
  return out.charAt(0).toUpperCase() + out.slice(1);
};

/**
 * The plain-language problem of a code: `{ code, chip, headline, fix, text, action, actionLabel, who, note }`, where `text` is the
 * headline and the fix in one paragraph. An unknown code reads as `UNKNOWN`. A fix only an administrator can make reads "Ask your
 * administrator" (and has no button) unless `opts.admin`.
 */
function connectionProblem(code, opts) {
  const o = opts || {};
  const key = Object.prototype.hasOwnProperty.call(CONNECTION_PROBLEMS, code) ? code : 'UNKNOWN';
  const e = CONNECTION_PROBLEMS[key];
  const who = e.who || 'owner';
  const adminOnly = who === 'admin' && !o.admin;
  const headline = fill(e.headline, o.provider, o.api);
  const fix = adminOnly ? 'Ask your administrator to fix it.' : fill(e.fix, o.provider, o.api);
  const action = adminOnly ? 'none' : e.action;
  const note = e.note && o.provider === 'google' ? e.note : null;
  return { code: key, chip: e.chip, headline, fix, text: `${headline} ${fix}`, action, actionLabel: ACTION_LABELS[action], who, note };
}

/** The code a failed (or warned) stage stands for: its remedy key when that names a more precise entry (`API_DISABLED_GMAIL`), else its code. */
function stageProblemCode(stage) {
  if (stage.remedy && Object.prototype.hasOwnProperty.call(CONNECTION_PROBLEMS, stage.remedy)) return stage.remedy;
  return stage.code || 'UNKNOWN';
}

/**
 * The one problem of a report's stages: the first failing stage (else the first warning), as a code, with how many capability checks
 * failed and whether they all failed for that same reason. Null when nothing failed or warned.
 */
function problemOfStages(stages) {
  const list = Array.isArray(stages) ? stages : [];
  const first = list.find((s) => s && s.status === 'fail') || list.find((s) => s && s.status === 'warn');
  if (!first) return null;
  const code = stageProblemCode(first);
  const caps = list.filter((s) => s && typeof s.id === 'string' && s.id.startsWith('capability:'));
  const capFailed = caps.filter((s) => s.status === 'fail');
  const sameCause = capFailed.length > 1 && capFailed.length === caps.length && capFailed.every((s) => stageProblemCode(s) === stageProblemCode(capFailed[0]));
  const api = first.data && typeof first.data.api === 'string' ? first.data.api : undefined;
  return { code, status: first.status, stageId: first.id, api, capabilityChecks: caps.length, capabilityFailures: capFailed.length, sameCause };
}

module.exports = { CONNECTION_PROBLEMS, CONNECTION_PROBLEM_ACTIONS: Object.keys(ACTION_LABELS), ACTION_LABELS, connectionProblem, problemOfStages, stageProblemCode };
