// E57.2 (#1135): the `files` system settings, the registered storage prefix and the ownership registration. No database:
// the container is compiled, not started (as test/user-data.spec.ts).
import { Test } from '@nestjs/testing';
import { modelOwnershipRegistry, userOwnedModelRegistry } from '@marinoscar/platform-api/core';
import { allKeyPrefixes, buildObjectKey, isRegisteredStorageKey, survivingKeyPrefixes } from '@marinoscar/platform-api/storage';
import { UserDataPlanService, UserDataRegistriesDoctorCheck } from '@marinoscar/platform-api/user-data';

import { agentFileKey, fileHandle, parseFileRef } from '../src/agent-files/agent-file-keys';
import { AGENT_FILE_ERROR_CODES, AGENT_FILE_ERROR_MESSAGES, AgentFileError } from '../src/agent-files/agent-files.errors';
import { AGENT_FILE_METRICS } from '../src/agent-files/agent-files.metrics';
import { originDomainOf, sizeBucket } from '../src/agent-files/agent-files.service';
import { FILES_SETTINGS_DEFAULTS, FILES_SYSTEM_SETTINGS, fileExpiresAt, filesLimits, filesSettingsSchema, readFilesSettings } from '../src/agent-files/agent-files.settings';
import { AppModule } from '../src/app.module';
import { AGENT_FILES_KEY_PREFIX, APP_STORAGE_KEY_PREFIXES } from '../src/platform/storage/storage-prefixes';

describe('the files settings', () => {
  it('default to on, 24 hours, 500 MB a file and 5 GB an owner', () => {
    expect(FILES_SETTINGS_DEFAULTS).toEqual({ enabled: true, keepHours: 24, maxFileMb: 500, ownerQuotaMb: 5120, webFetchSaveMb: 100, fileReadChars: 200_000, fileReadCallChars: 50_000, fileReadMaxMb: 50, mcpFileArgumentMb: 5, viewPagesPerRun: 20 });
    expect(FILES_SYSTEM_SETTINGS.key).toBe('files');
    expect(readFilesSettings(undefined)).toEqual(FILES_SETTINGS_DEFAULTS);
    expect(readFilesSettings(null)).toEqual(FILES_SETTINGS_DEFAULTS);
  });

  it('keep the hours between 1 and 720 and a file between 1 and 500 MB', () => {
    const ok = (patch: object) => filesSettingsSchema.safeParse({ ...FILES_SETTINGS_DEFAULTS, ...patch }).success;
    expect(ok({ keepHours: 1 })).toBe(true);
    expect(ok({ keepHours: 720 })).toBe(true);
    expect(ok({ keepHours: 0 })).toBe(false);
    expect(ok({ keepHours: 721 })).toBe(false);
    expect(ok({ keepHours: 1.5 })).toBe(false);
    expect(ok({ maxFileMb: 500 })).toBe(true);
    expect(ok({ maxFileMb: 501 })).toBe(false);
    expect(ok({ maxFileMb: 0 })).toBe(false);
    expect(ok({ ownerQuotaMb: 0 })).toBe(false);
    expect(ok({ enabled: 'yes' })).toBe(false);
  });

  it('are salvaged field by field: a malformed or missing field takes its default, the others are kept', () => {
    expect(readFilesSettings({ enabled: false, keepHours: 9999, maxFileMb: 'big', ownerQuotaMb: 100 })).toEqual({ ...FILES_SETTINGS_DEFAULTS, enabled: false, keepHours: 24, maxFileMb: 500, ownerQuotaMb: 100 });
    expect(readFilesSettings({ keepHours: 48 })).toEqual({ ...FILES_SETTINGS_DEFAULTS, keepHours: 48 });
    expect(readFilesSettings('nonsense')).toEqual(FILES_SETTINGS_DEFAULTS);
  });

  it('merge a patch over the stored value and the defaults', () => {
    expect(FILES_SYSTEM_SETTINGS.merge({ keepHours: 48 } as never, { enabled: false })).toEqual({ ...FILES_SETTINGS_DEFAULTS, keepHours: 48, enabled: false });
  });

  it('become bytes and milliseconds for the store', () => {
    expect(filesLimits(FILES_SETTINGS_DEFAULTS)).toEqual({ enabled: true, keepMs: 86_400_000, maxFileBytes: 524_288_000, ownerQuotaBytes: 5_368_709_120 });
    const at = new Date('2026-11-29T10:00:00Z');
    expect(fileExpiresAt(at, 24).toISOString()).toBe('2026-11-30T10:00:00.000Z');
    expect(fileExpiresAt(at, 1).toISOString()).toBe('2026-11-29T11:00:00.000Z');
  });
});

describe('keys, handles and codes', () => {
  const USER = '0b0e7a0c-1111-4222-8333-444455556666';
  const ID = 'AB12CD34-ef56-4789-9abc-def012345678';

  it('builds the object key from ids only', () => {
    expect(agentFileKey(USER, ID.toLowerCase())).toBe(`agent-files/${USER}/${ID.toLowerCase()}`);
    expect(isRegisteredStorageKey(agentFileKey(USER, ID.toLowerCase()))).toBe(true);
    expect(() => buildObjectKey('agent-files', {}, ID)).toThrow();
  });

  it('makes a handle of file_ and ten hex digits, and reads an id or a handle back', () => {
    expect(fileHandle(ID)).toBe('file_ab12cd34ef');
    expect(parseFileRef('file_ab12cd34ef')).toEqual({ handle: 'file_ab12cd34ef' });
    expect(parseFileRef(' FILE_AB12CD34EF ')).toEqual({ handle: 'file_ab12cd34ef' });
    expect(parseFileRef(ID)).toEqual({ id: ID.toLowerCase() });
    for (const bad of ['', 'file_', 'file_zzzzzzzzzz', 'file_ab12cd34ef0', '../etc/passwd', 'statement.pdf', null, 7, {}]) expect(parseFileRef(bad)).toBeNull();
  });

  it('has a closed list of codes, each with a fixed sentence', () => {
    expect([...AGENT_FILE_ERROR_CODES]).toEqual(['FILE_NOT_FOUND', 'FILE_EXPIRED', 'FILE_TOO_LARGE', 'QUOTA_EXCEEDED', 'FILES_OFF', 'STORAGE_UNAVAILABLE']);
    for (const code of AGENT_FILE_ERROR_CODES) {
      const err = new AgentFileError(code);
      expect(err.code).toBe(code);
      expect(err.message).toBe(AGENT_FILE_ERROR_MESSAGES[code]);
    }
  });

  it('keeps a registrable domain only, never a full address', () => {
    expect(originDomainOf('https://secure.mybank.example.co.uk/statements/2026/march.pdf?account=12345678')).toBe('example.co.uk');
    expect(originDomainOf('downloads.example.com')).toBe('example.com');
    expect(originDomainOf('EXAMPLE.com')).toBe('example.com');
    expect(originDomainOf('http://127.0.0.1:8080/x')).toBe('127.0.0.1');
    expect(originDomainOf('')).toBeNull();
    expect(originDomainOf(null)).toBeNull();
    expect(originDomainOf('not a host at all')).toBeNull();
  });

  it('labels sizes and metrics with bounded values only', () => {
    expect([0, 1, 1024 * 1024, 10 * 1024 * 1024, 100 * 1024 * 1024, 500 * 1024 * 1024].map(sizeBucket)).toEqual(['empty', 'lt_1mb', 'lt_10mb', 'lt_100mb', 'lt_500mb', 'gte_500mb']);
    expect(AGENT_FILE_METRICS.map((m) => m.name)).toEqual(['app.agent_files.bytes', 'app.agent_files.count', 'app.agent_files.rejected']);
    for (const m of AGENT_FILE_METRICS) for (const attr of Object.values(m.attributes ?? {})) expect(attr.kind).toBe('enum');
  });
});

describe('agent files in the composed app', () => {
  it('registers the agent-files/ prefix, so the storage purge and the factory reset remove its objects', async () => {
    expect(APP_STORAGE_KEY_PREFIXES).toContain(AGENT_FILES_KEY_PREFIX);
    expect(AGENT_FILES_KEY_PREFIX).toMatchObject({ id: 'agent-files', prefix: 'agent-files/', scope: 'user' });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    // What `runStoragePurge` and the factory reset enumerate; the reset keeps only the surviving prefixes.
    expect(allKeyPrefixes()).toContain('agent-files/');
    expect(survivingKeyPrefixes()).not.toContain('agent-files/');
    await moduleRef.close();
  });

  it('deletes a user\'s files with the user, keeps them out of the data export, and passes the registries check', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    expect(moduleRef.get(UserDataPlanService).user().steps.map((s) => s.model)).toContain('AgentFile');
    expect(userOwnedModelRegistry.get('AgentFile')).toMatchObject({ ownerField: 'userId', purge: 'delete', export: 'exclude' });
    expect(modelOwnershipRegistry.get('AgentFile')).toMatchObject({ kind: 'user' });
    const outcome = await moduleRef.get(UserDataRegistriesDoctorCheck).run();
    expect(outcome).toMatchObject({ status: 'pass' });
    await moduleRef.close();
  });
});
