// Which Drive permission a connection holds (E58.4, #1211; epic E58 #1207). The one helper every E58 piece reads.
//
//   * Google: `narrow` (`drive.file`: only files the app created or the owner picked) unless the account GRANTED Google's full
//     `drive` scope, which the consent asks for by default (`connections.providers.google.driveScope`, `full` unless the
//     administrator opted into `narrow`; owner decision 2026-11-30). A connection made before it stays narrow until reconnected.
//   * Microsoft: `full` (Files.ReadWrite sees the whole OneDrive; nothing to pick).
//   * Anything else (an MCP server): `full`, there is no Drive permission to widen and nothing to pick.
//
// Read from the stored `grantedScopes` (what the provider's token response said), never from the setting: a connection made with
// the other scope keeps what it was granted until it is reconnected.
import { DRIVE_FULL_SCOPE, googleDriveScope, type DriveScope } from './google/google.scopes';

export type { DriveScope };
export { DRIVE_FULL_SCOPE };

/** `narrow` or `full`: what the connection's Drive permission lets the app see. */
export function driveScopeOf(connection: { provider: string; grantedScopes?: readonly string[] | null }): DriveScope {
  if (connection.provider !== 'google') return 'full';
  return googleDriveScope(connection.grantedScopes ?? []);
}

/** A Google connection whose Drive permission is narrower than the one the administrator now asks for (`Reconnect to see your whole Drive`). */
export function driveScopeUpgradable(connection: { provider: string; grantedScopes?: readonly string[] | null; capabilities?: readonly string[] | null }, wanted: DriveScope): boolean {
  if (connection.provider !== 'google' || wanted !== 'full') return false;
  const docs = (connection.capabilities ?? []).some((c) => c === 'docs_read' || c === 'docs_write');
  return docs && driveScopeOf(connection) === 'narrow';
}
