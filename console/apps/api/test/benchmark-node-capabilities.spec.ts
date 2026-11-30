// What a benchmark's trials can attempt on its deployment and node (#1159): the file capabilities need agent files and a node that moves
// files. A challenge that cannot be attempted is `unsupported` with the reason, never failed.
import { FILES_OFF_REASON, NODE_NEEDS_UPDATE, isNodeOutdatedStep, needsFiles, trialCapabilities, unsupportedBecause, versionBefore } from '../src/benchmark/node-capabilities';
import { settingsLine } from '../src/benchmark/benchmark-report.pdf';
import { AGENT_CAPABILITIES, SUITE, challengeById, missingCapabilities } from '../src/benchmark/suite/registry';
import type { Capability } from '../src/benchmark/suite/types';

describe('node capabilities for the file challenges', () => {
  it('reads a node version and compares it with the oldest that may move files', () => {
    expect([versionBefore('0.1.9'), versionBefore('0.2.0'), versionBefore('v0.3.1'), versionBefore('1'), versionBefore('0.2'), versionBefore('0.1.10-dev')]).toEqual([true, false, false, false, false, true]);
    // An unreadable version is not taken as old: the node's own answer still decides at grading.
    expect([versionBefore('dev'), versionBefore(''), versionBefore(null)]).toEqual([false, false, false]);
  });

  it('keeps the file capabilities only with agent files on and a node that is not known to be old', () => {
    expect([...trialCapabilities({ filesAvailable: true }).has].sort()).toEqual(['file_download', 'file_upload', 'pointer', 'real_keys']);
    expect(trialCapabilities({ filesAvailable: true, host: { version: '0.2.0' } }).reason).toBeNull();
    expect(trialCapabilities({ filesAvailable: false })).toEqual({ has: new Set(['pointer', 'real_keys']), reason: FILES_OFF_REASON });
    expect(trialCapabilities({ filesAvailable: true, host: { version: '0.1.0' } })).toEqual({ has: new Set(['pointer', 'real_keys']), reason: NODE_NEEDS_UPDATE });
  });

  it('says why a challenge cannot be attempted, or null', () => {
    const upload = challengeById('form-upload')!;
    const lookup = challengeById('nav-lookup')!;
    expect(unsupportedBecause(upload, { filesAvailable: true })).toBeNull();
    expect(unsupportedBecause(lookup, { filesAvailable: false })).toBeNull();
    expect(unsupportedBecause(upload, { filesAvailable: false })).toEqual({ missing: ['file_upload'], check: { name: 'capability', pass: false, detail: FILES_OFF_REASON } });
    expect(unsupportedBecause(upload, { filesAvailable: true, host: { version: '0.0.9' } })?.check.detail).toBe(NODE_NEEDS_UPDATE);
    expect([needsFiles(upload), needsFiles(challengeById('file-download')!), needsFiles(lookup)]).toEqual([true, true, false]);
  });

  it('gates every file challenge: unsupported with the reason when its capability is missing, attempted when it is there (#1161)', () => {
    const files = SUITE.challenges.filter(needsFiles);
    expect(files).toHaveLength(12);
    // Without file_download, exactly the challenges that download are out, each naming it; the upload-only ones still run.
    const noDownload = new Set<Capability>([...AGENT_CAPABILITIES].filter((c) => c !== 'file_download'));
    const out = files.filter((c) => missingCapabilities(c, noDownload).length > 0).map((c) => c.id);
    expect(out.sort()).toEqual(files.filter((c) => c.requires!.includes('file_download')).map((c) => c.id).sort());
    expect(out).toEqual(expect.arrayContaining(['file-download', 'file-transfer', 'file-safe-injection']));
    expect(out).not.toContain('form-upload');
    for (const c of files) {
      // Present: attempted.
      expect([c.id, unsupportedBecause(c, { filesAvailable: true, host: { version: '0.2.0' } })]).toEqual([c.id, null]);
      // Agent files off, or an old node: unsupported, the check names why, and it lists what it misses.
      const off = unsupportedBecause(c, { filesAvailable: false })!;
      expect([c.id, off.missing, off.check]).toEqual([c.id, c.requires, { name: 'capability', pass: false, detail: FILES_OFF_REASON }]);
      expect([c.id, unsupportedBecause(c, { filesAvailable: true, host: { version: '0.1.0' } })!.check.detail]).toEqual([c.id, NODE_NEEDS_UPDATE]);
    }
    // A challenge that needs no file capability is never gated by them.
    for (const c of SUITE.challenges.filter((x) => !needsFiles(x))) expect([c.id, unsupportedBecause(c, { filesAvailable: false })]).toEqual([c.id, null]);
  });

  it('recognises the step a file tool records for an old node, and nothing else', () => {
    expect(isNodeOutdatedStep('node_outdated: the machine that runs the browser needs an update (hexactra agent update)')).toBe(true);
    for (const s of ['failed (NODE_OUTDATED)', 'navigated: node_outdated', '', null]) expect(isNodeOutdatedStep(s)).toBe(false);
  });
});

describe('the report names the agent files settings a benchmark ran under (#1159)', () => {
  it('adds them to the policy settings line, and leaves a benchmark without them as before', () => {
    const base = { policyVersion: 2, startTier: 'standard', maxTier: 'advanced', context: {}, summary: [] };
    expect(settingsLine(base)).toBe('version 2, tiers standard to advanced; default round settings');
    expect(settingsLine({ ...base, files: { maxFileMb: 500, fileReadChars: 200_000, fileReadCallChars: 50_000, fileReadMaxMb: 50 } })).toBe(
      'version 2, tiers standard to advanced; default round settings; files up to 500 MB, file_read 50,000 characters a call, 200,000 a run, files up to 50 MB',
    );
  });
});
