// E58.4 (#1211): the Drive permission of a Google connection. The setting (`full` by default, owner decision 2026-11-30; `narrow`
// the administrator's opt-in), the consent's scopes, the granted scope read back with `driveScopeOf`, the whole-Drive search
// against the in-process fake, the reconnect prompt and the `permissions` diagnostic stage. Invented data only.
import { CapabilityError } from '../src/connections/capabilities';
import { CapabilityHub } from '../src/connections/capability-hub';
import { CapabilityProviderRegistry } from '../src/connections/capability-provider.registry';
import { CAPABILITIES } from '../src/connections/connections.constants';
import { CONNECTIONS_SYSTEM_SETTINGS, resolveConnectionsSystemSettings } from '../src/connections/connections.settings';
import { DRIVE_FULL_SCOPE, driveScopeOf, driveScopeUpgradable } from '../src/connections/drive-scope';
import { connectionFileCode } from '../src/connections/files/connection-file-port';
import { GoogleConnectionAdapter } from '../src/connections/google/google.adapter';
import { GoogleCapabilityProvider } from '../src/connections/google/google.provider';
import { GoogleHttp, type TokenSource } from '../src/connections/google/google-http';
import { SCOPE, capabilitiesFromScopes, capabilityScopes } from '../src/connections/google/google.scopes';
import { FakeGoogle } from '../src/connections/google/testing';
import { permissionsOutcome, withDriveScope } from '../src/connections/oauth-diagnostics';
import { InMemoryConnections } from '../src/connections/testing';
import { OAuthClientService } from '../src/oauth-client';

describe('the setting', () => {
  it('defaults to the whole Drive; narrow is the opt-in; a patch without it keeps it', () => {
    expect(resolveConnectionsSystemSettings(null).google.driveScope).toBe('full');
    expect(resolveConnectionsSystemSettings({ providers: { google: { enabled: true } } }).google.driveScope).toBe('full');
    expect(resolveConnectionsSystemSettings({ providers: { google: { driveScope: 'narrow' } } }).google.driveScope).toBe('narrow');
    const narrowed = CONNECTIONS_SYSTEM_SETTINGS.merge({}, { providers: { google: { driveScope: 'narrow' } } });
    expect(narrowed.providers?.google?.driveScope).toBe('narrow');
    expect(CONNECTIONS_SYSTEM_SETTINGS.merge(narrowed, { providers: { google: { enabled: true } } }).providers?.google?.driveScope).toBe('narrow');
    expect(CONNECTIONS_SYSTEM_SETTINGS.storedSchema.safeParse({ providers: { google: { driveScope: 'everything' } } }).success).toBe(false);
  });
});

describe('the consent', () => {
  const fake = new FakeGoogle();
  const adapter = new GoogleConnectionAdapter(new OAuthClientService(fake), fake);
  const app = { clientId: fake.client.id, clientSecret: fake.client.secret, redirectUri: 'https://console.example.test/api/connections/callback/google' };
  const scopesOf = (url: string) => new URL(url).searchParams.get('scope')!.split(' ');

  it('asks for the whole Drive with full, and for drive.file with narrow', () => {
    const full = scopesOf(adapter.authorizeUrl({ app, state: 's', codeChallenge: 'c', scopes: adapter.scopesFor(['docs_read', 'docs_write'], { driveScope: 'full' }) }));
    expect(full).toContain(DRIVE_FULL_SCOPE);
    expect(full).not.toContain(SCOPE.driveFile);
    const narrow = scopesOf(adapter.authorizeUrl({ app, state: 's', codeChallenge: 'c', scopes: adapter.scopesFor(['docs_read'], { driveScope: 'narrow' }) }));
    expect(narrow).toContain(SCOPE.driveFile);
    expect(narrow).not.toContain(DRIVE_FULL_SCOPE);
    // Without Documents, no Drive permission at all.
    expect(scopesOf(adapter.authorizeUrl({ app, state: 's', codeChallenge: 'c', scopes: adapter.scopesFor(['mail_read'], { driveScope: 'full' }) }))).not.toContain(DRIVE_FULL_SCOPE);
  });

  it('the full scope covers every Documents capability drive.file gives', () => {
    expect(capabilityScopes(['docs_read'], 'full')).toEqual([DRIVE_FULL_SCOPE, SCOPE.documentsRead, SCOPE.sheetsRead]);
    expect(capabilitiesFromScopes([DRIVE_FULL_SCOPE, SCOPE.documents, SCOPE.sheets])).toEqual(['docs_read', 'docs_write']);
  });
});

describe('driveScopeOf', () => {
  it('reads the granted scopes; Microsoft and MCP are full', () => {
    expect(driveScopeOf({ provider: 'google', grantedScopes: [SCOPE.driveFile] })).toBe('narrow');
    expect(driveScopeOf({ provider: 'google', grantedScopes: [] })).toBe('narrow');
    expect(driveScopeOf({ provider: 'google', grantedScopes: [DRIVE_FULL_SCOPE, SCOPE.documents] })).toBe('full');
    expect(driveScopeOf({ provider: 'microsoft', grantedScopes: [] })).toBe('full');
    expect(driveScopeOf({ provider: 'mcp' })).toBe('full');
  });

  it('a narrow Google connection with Documents on is asked to reconnect only while the whole Drive is wanted', () => {
    const narrow = { provider: 'google', grantedScopes: [SCOPE.driveFile], capabilities: ['docs_read'] };
    expect(driveScopeUpgradable(narrow, 'full')).toBe(true);
    expect(driveScopeUpgradable(narrow, 'narrow')).toBe(false);
    expect(driveScopeUpgradable({ ...narrow, grantedScopes: [DRIVE_FULL_SCOPE] }, 'full')).toBe(false);
    expect(driveScopeUpgradable({ ...narrow, capabilities: ['mail_read'] }, 'full')).toBe(false);
    expect(driveScopeUpgradable({ provider: 'microsoft', grantedScopes: [], capabilities: ['docs_read'] }, 'full')).toBe(false);
  });
});

describe('the adapter with the granted scope', () => {
  const build = (scope: 'narrow' | 'full') => {
    const fake = new FakeGoogle();
    const base = Object.values(SCOPE).filter((s) => s !== SCOPE.calendar);
    const account = fake.addAccount({ scopes: scope === 'full' ? [...base, DRIVE_FULL_SCOPE] : base });
    const tokens: TokenSource = { getAccessToken: async () => account.accessToken };
    const registry = new CapabilityProviderRegistry();
    registry.register(new GoogleCapabilityProvider(new GoogleHttp(fake, undefined, { sleep: async () => undefined, random: () => 0.5 }), tokens));
    const connections = new InMemoryConnections();
    const row = connections.add({ capabilities: [...CAPABILITIES], driveScope: scope });
    const hub = new CapabilityHub({ lookup: connections.lookup, providers: registry });
    const ctx = { connectionId: row.id, userId: row.userId };
    return { account, hub, ctx };
  };

  it('full: search finds a folder the owner made in Drive with no pick, and its file is read', async () => {
    const w = build('full');
    const folder = w.account.addFile({ name: 'ATT-Bills', mimeType: 'application/vnd.google-apps.folder', visible: false });
    const pdf = w.account.addFile({ name: 'bill-2026-11.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF'), visible: false });
    const docs = w.hub.documents(w.ctx);
    expect((await docs.searchFiles({ type: 'folder' })).items.map((f) => f.name)).toEqual(['ATT-Bills']);
    expect((await docs.getFile(folder)).name).toBe('ATT-Bills');
    const content = await w.hub.files(w.ctx).getFile({ id: pdf });
    expect(content.name).toBe('bill-2026-11.pdf');
    content.stream.destroy();
    // "Not found" with the whole Drive is just that: not a file the owner has to pick.
    const e = await w.hub.files(w.ctx).getFile({ id: 'does-not-exist-0000' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CapabilityError);
    expect(connectionFileCode(e as CapabilityError)).not.toBe('NOT_SHARED_WITH_APP');
  });

  it('narrow: the same folder is invisible until picked', async () => {
    const w = build('narrow');
    w.account.addFile({ name: 'ATT-Bills', mimeType: 'application/vnd.google-apps.folder', visible: false });
    expect((await w.hub.documents(w.ctx).searchFiles({ type: 'folder' })).items).toEqual([]);
    const e = await w.hub.files(w.ctx).getFile({ id: 'does-not-exist-0000' }).catch((x: unknown) => x);
    expect(connectionFileCode(e as CapabilityError)).toBe('NOT_SHARED_WITH_APP');
  });
});

describe('the permissions stage', () => {
  const provider = { driveScope: (s: readonly string[]) => (s.includes(DRIVE_FULL_SCOPE) ? ('full' as const) : ('narrow' as const)), wantedDriveScope: 'full' as const };
  it('names the granted Drive scope, and warns a narrow grant while the whole Drive is wanted', () => {
    const pass = permissionsOutcome(['docs_read'], ['docs_read']);
    expect(withDriveScope(pass, { capabilities: ['docs_read'], grantedScopes: [DRIVE_FULL_SCOPE] }, provider)).toEqual({ status: 'pass', data: { checked: 1, drive_scope: 'full' } });
    expect(withDriveScope(pass, { capabilities: ['docs_read'], grantedScopes: [SCOPE.driveFile] }, provider)).toEqual({ status: 'warn', code: 'DRIVE_RECONNECT_FOR_FULL', data: { checked: 1, drive_scope: 'narrow' } });
    expect(withDriveScope(pass, { capabilities: ['docs_read'], grantedScopes: [SCOPE.driveFile] }, { ...provider, wantedDriveScope: 'narrow' as never })).toEqual({ status: 'pass', data: { checked: 1, drive_scope: 'narrow' } });
    // Without Documents, nothing is said about Drive.
    expect(withDriveScope(permissionsOutcome(['mail_read'], ['mail_read']), { capabilities: ['mail_read'], grantedScopes: [] }, provider)).toEqual({ status: 'pass', data: { checked: 1 } });
  });
});
