import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { semverGreater, syncVersionWithServer } from './android-version-sync.js';

let root: string;
let file: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hexactra-version-sync-'));
  mkdirSync(join(root, 'apps', 'android'), { recursive: true });
  file = join(root, 'apps', 'android', 'version.properties');
  writeFileSync(file, '# the version\nversionName=0.1.0\nversionCode=1\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('syncing the version with the server before a release', () => {
  it('raises a checkout that is behind, so the bump lands above what is published', async () => {
    const line = await syncVersionWithServer(root, {
      list: async () => [
        { versionName: '0.1.1', versionCode: 2 },
        { versionName: '0.2.0', versionCode: 5 },
      ],
    });
    expect(line).toContain('0.2.0 (5)');
    expect(readFileSync(file, 'utf8')).toBe('# the version\nversionName=0.2.0\nversionCode=5\n');
  });

  it('keeps a local name that is already higher, and moves only the code', async () => {
    writeFileSync(file, 'versionName=1.0.0\nversionCode=1\n');
    await syncVersionWithServer(root, { list: async () => [{ versionName: '0.9.0', versionCode: 4 }] });
    expect(readFileSync(file, 'utf8')).toBe('versionName=1.0.0\nversionCode=4\n');
  });

  it('leaves the file alone when it is level with, or ahead of, the server', async () => {
    for (const code of [1, 0]) {
      expect(await syncVersionWithServer(root, { list: async () => [{ versionName: '0.0.1', versionCode: code }] })).toBeUndefined();
    }
    expect(await syncVersionWithServer(root, { list: async () => [] })).toBeUndefined();
    expect(readFileSync(file, 'utf8')).toBe('# the version\nversionName=0.1.0\nversionCode=1\n');
  });

  it('does nothing when the server cannot be asked', async () => {
    expect(
      await syncVersionWithServer(root, {
        list: async () => {
          throw new Error('Not logged in');
        },
      }),
    ).toBeUndefined();
    expect(readFileSync(file, 'utf8')).toContain('versionCode=1');
  });

  it('compares x.y.z names numerically', () => {
    expect(semverGreater('0.10.0', '0.9.0')).toBe(true);
    expect(semverGreater('1.0.0', '1.0.0')).toBe(false);
    expect(semverGreater('beta', '1.0.0')).toBe(false);
  });
});
