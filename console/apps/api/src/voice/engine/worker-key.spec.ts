// The worker signing key without .env (#1593): the environment's when set, otherwise the shared volume's file, created once and never
// replaced.
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { workerKeySource } from './worker-key';

describe('the voice worker signing key', () => {
  it('uses HEXACTRA_VOICE_WORKER_KEY when the deployment has one, and creates no file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vwk-'));
    expect(workerKeySource({ HEXACTRA_VOICE_WORKER_KEY: 'env-key-invented-0123456789', HEXACTRA_VOICE_KEY_DIR: dir })()).toBe('env-key-invented-0123456789');
    expect(() => statSync(join(dir, 'worker.key'))).toThrow();
  });

  it('creates a random key once in the shared directory (owner read-only) and every later source reads the same one', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'vwk-')), 'voice');
    const a = workerKeySource({ HEXACTRA_VOICE_KEY_DIR: dir })();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(dir, 'worker.key'), 'utf8')).toBe(a);
    expect(statSync(join(dir, 'worker.key')).mode & 0o777).toBe(0o400);
    // Another API process (or a restart) never writes a second key.
    expect(workerKeySource({ HEXACTRA_VOICE_KEY_DIR: dir })()).toBe(a);
  });

  it('never replaces an existing key file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vwk-'));
    writeFileSync(join(dir, 'worker.key'), 'existing-key-invented-0123456789\n');
    expect(workerKeySource({ HEXACTRA_VOICE_KEY_DIR: dir })()).toBe('existing-key-invented-0123456789');
  });

  it('is undefined where no key can be had (no volume, not writable)', () => {
    const fs = { read: () => { throw new Error('ENOENT'); }, createExclusive: () => { throw new Error('EROFS'); }, ensureDir: () => undefined };
    expect(workerKeySource({}, fs)()).toBeUndefined();
  });
});
