// The Google permissions of each capability, exactly as the decision record lists them (docs/decisions/connections-auth.md,
// "Permission sets per capability"; E39.1, #598). Least privilege: only what the switched-on capabilities need.
//
//   mail_read      gmail.readonly                                (restricted)
//   mail_send      gmail.send                                    (sensitive)
//   mail_modify    gmail.modify                                  (restricted; includes read)
//   calendar_read  calendar.readonly                             (sensitive)
//   calendar_write calendar.events (+ calendar.readonly via the read it brings)
//   docs_read      drive.file + documents.readonly + spreadsheets.readonly
//   docs_write     drive.file + documents + spreadsheets
//   contacts_read  contacts.readonly                             (sensitive; E39.12, #1473)
//
// Always asked: openid, email, profile (who the account is).
//
// E58.4 (#1211): the Drive permission is the full `drive` by default (owner decision 2026-11-30; system setting
// `connections.providers.google.driveScope`, `full` unless the administrator opts into `narrow`). With `full`, `drive` replaces
// `drive.file` in docs_read and docs_write; it includes `drive.file`, so a connection granted `drive` has every Documents
// capability `drive.file` gives. `capabilityScopes` without a Drive scope argument asks for the narrow one (the decision record's
// least-privilege set); the connect flow always passes the setting.
//
// Where the issue text and the record differ, the record wins: Google documents are read by id (or from files the owner picked or
// the app created) because `drive.file` is the only Drive permission, and `mail_modify` is its own switch.
import { CAPABILITIES, type Capability } from '../connections.constants';

const AUTH = 'https://www.googleapis.com/auth/';

export const GOOGLE_IDENTITY_SCOPES = ['openid', 'email', 'profile'] as const;

export const SCOPE = {
  gmailRead: `${AUTH}gmail.readonly`,
  gmailSend: `${AUTH}gmail.send`,
  gmailModify: `${AUTH}gmail.modify`,
  calendarRead: `${AUTH}calendar.readonly`,
  calendarEvents: `${AUTH}calendar.events`,
  calendar: `${AUTH}calendar`,
  driveFile: `${AUTH}drive.file`,
  documentsRead: `${AUTH}documents.readonly`,
  documents: `${AUTH}documents`,
  sheetsRead: `${AUTH}spreadsheets.readonly`,
  sheets: `${AUTH}spreadsheets`,
  contactsRead: `${AUTH}contacts.readonly`,
  contacts: `${AUTH}contacts`,
} as const;

/** Google's full Drive permission (restricted). Kept out of {@link SCOPE}: only the connect flow asks for it, from the setting. */
export const DRIVE_FULL_SCOPE = `${AUTH}drive`;

/** Which Drive permission a connection holds or a consent asks for (E58.4). */
export type DriveScope = 'narrow' | 'full';

const SCOPES_OF: Record<Capability, readonly string[]> = {
  mail_read: [SCOPE.gmailRead],
  mail_send: [SCOPE.gmailSend],
  mail_modify: [SCOPE.gmailModify],
  calendar_read: [SCOPE.calendarRead],
  calendar_write: [SCOPE.calendarEvents],
  docs_read: [SCOPE.driveFile, SCOPE.documentsRead, SCOPE.sheetsRead],
  docs_write: [SCOPE.driveFile, SCOPE.documents, SCOPE.sheets],
  contacts_read: [SCOPE.contactsRead],
};

/** A permission that already includes another one: asking for both is redundant (and a read-only one next to its write version is noise on the consent screen). */
const SUBSUMES: Record<string, readonly string[]> = {
  [SCOPE.gmailModify]: [SCOPE.gmailRead],
  [SCOPE.documents]: [SCOPE.documentsRead],
  [SCOPE.sheets]: [SCOPE.sheetsRead],
  [SCOPE.calendar]: [SCOPE.calendarRead, SCOPE.calendarEvents],
  // Never asked for (the agent does not write contacts), but an account that granted it to this app reads contacts with it.
  [SCOPE.contacts]: [SCOPE.contactsRead],
  [DRIVE_FULL_SCOPE]: [SCOPE.driveFile],
};

/** The scopes to ask for the given capabilities, without redundant read-only ones, without the identity scopes. */
export function capabilityScopes(capabilities: readonly Capability[], driveScope: DriveScope = 'narrow'): string[] {
  const all = new Set(capabilities.flatMap((c) => SCOPES_OF[c].map((s) => (s === SCOPE.driveFile && driveScope === 'full' ? DRIVE_FULL_SCOPE : s))));
  for (const [big, small] of Object.entries(SUBSUMES)) if (all.has(big)) for (const s of small) all.delete(s);
  return [...all];
}

/** `scopesFor` of the adapter: the identity scopes plus the capabilities'. */
export const scopesForCapabilities = (capabilities: readonly Capability[], driveScope: DriveScope = 'narrow'): string[] => [...GOOGLE_IDENTITY_SCOPES, ...capabilityScopes(capabilities, driveScope)];

/** The Drive permission a set of GRANTED scopes holds: `full` only with Google's `drive` scope. */
export const googleDriveScope = (scopes: readonly string[]): DriveScope => (scopes.includes(DRIVE_FULL_SCOPE) ? 'full' : 'narrow');

const covers = (granted: ReadonlySet<string>, scope: string): boolean => granted.has(scope) || (SUBSUMES_BY[scope] ?? []).some((big) => granted.has(big));

// For each scope, the bigger scopes that include it.
const SUBSUMES_BY: Record<string, string[]> = {};
for (const [big, small] of Object.entries(SUBSUMES)) for (const s of small) (SUBSUMES_BY[s] ??= []).push(big);

/** What a set of GRANTED scopes allows: a capability is granted only if every scope it needs is (a bigger scope also covers a smaller one). */
export function capabilitiesFromScopes(scopes: readonly string[]): Capability[] {
  const granted = new Set(scopes);
  return CAPABILITIES.filter((c) => SCOPES_OF[c].every((s) => covers(granted, s)));
}
