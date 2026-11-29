// `hexactra agent doctor` reports what the node's agent files directories hold (E57.9, #1143), from the agent's own
// `hexactra-agent files`: counts, sizes and free space, never a file's name.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { nodeFilesChecks, type AgentDeps } from './agent.js';

function deps(stdout: string, code = 0) {
  const current = mkdtempSync(join(tmpdir(), 'hx-files-'));
  mkdirSync(join(current, 'bin'));
  writeFileSync(join(current, 'bin', 'hexactra-agent'), '');
  const calls: string[][] = [];
  const d = { paths: { current }, exec: (argv: string[]) => (calls.push(argv), { code, stdout, stderr: '' }) } as unknown as AgentDeps;
  return { d, calls, current };
}

describe('agent files checks', () => {
  it("turns the agent's lines into checks, one per profile", () => {
    const { d, calls, current } = deps(
      [
        'ok   files default: downloads 3 files 12.0 MiB, staging 1 files 2.0 KiB, 80.5 GiB free (downloads /home/ana/.local/share/hexactra/profiles/default/hexactra-files/downloads, staging /home/ana/.local/state/hexactra/profile-staging/default)',
        'warn files work: downloads 0 files 0 B, staging 0 files 0 B, 512.0 MiB free, under the 2.0 GiB floor: downloads and uploads are refused (downloads /p/work/hexactra-files/downloads, staging /hexactra-staging/work)',
        'something else',
      ].join('\n'),
    );
    const checks = nodeFilesChecks(d, { profilesDir: '/p' });
    expect(calls).toEqual([[join(current, 'bin', 'hexactra-agent'), 'files', '--profiles-dir', '/p']]);
    expect(checks).toEqual([
      { name: 'files default', ok: true, warning: false, detail: 'downloads 3 files 12.0 MiB, staging 1 files 2.0 KiB, 80.5 GiB free (downloads /home/ana/.local/share/hexactra/profiles/default/hexactra-files/downloads, staging /home/ana/.local/state/hexactra/profile-staging/default)' },
      { name: 'files work', ok: true, warning: true, detail: 'downloads 0 files 0 B, staging 0 files 0 B, 512.0 MiB free, under the 2.0 GiB floor: downloads and uploads are refused (downloads /p/work/hexactra-files/downloads, staging /hexactra-staging/work)' },
    ]);
  });

  it("attended: asks for the Hexactra folder in the person's Downloads, as one check", () => {
    const { d, calls, current } = deps('ok   files default: downloads 0 files 0 B, staging 0 files 0 B, 200.0 GiB free (downloads /home/ana/Downloads/Hexactra, staging /home/ana/.local/state/hexactra/staging)');
    const checks = nodeFilesChecks(d, { attended: true });
    expect(calls).toEqual([[join(current, 'bin', 'hexactra-agent'), 'files', '--attended']]);
    expect(checks).toEqual([{ name: 'files', ok: true, warning: false, detail: 'downloads 0 files 0 B, staging 0 files 0 B, 200.0 GiB free (downloads /home/ana/Downloads/Hexactra, staging /home/ana/.local/state/hexactra/staging)' }]);
  });

  it('adds nothing when the agent is older (no `files` command) or missing', () => {
    expect(nodeFilesChecks(deps("error: unrecognized subcommand 'files'", 2).d, { profilesDir: '/p' })).toEqual([]);
    const d = { paths: { current: '/nonexistent' }, exec: () => { throw new Error('not called'); } } as unknown as AgentDeps;
    expect(nodeFilesChecks(d, { attended: true })).toEqual([]);
  });

  it("reads an unattended node's private directories as the node user, without a prompt, and says how when sudo asks", () => {
    const { d, calls, current } = deps('ok   files default: downloads 0 files 0 B, staging 0 files 0 B, 9.0 GiB free (/x)');
    const bin = join(current, 'bin', 'hexactra-agent');
    expect(nodeFilesChecks(d, { profilesDir: '/nonexistent/hexactra/profiles' }, { bin, runAs: 'hexactra' })).toHaveLength(1);
    expect(calls).toEqual([['sudo', '-n', '-u', 'hexactra', bin, 'files', '--profiles-dir', '/nonexistent/hexactra/profiles']]);
    const refused = deps('', 1);
    const bin2 = join(refused.current, 'bin', 'hexactra-agent');
    expect(nodeFilesChecks(refused.d, { profilesDir: '/nonexistent/hexactra/profiles' }, { bin: bin2, runAs: 'hexactra' })).toEqual([
      { name: 'files', ok: true, warning: true, detail: `the agent files directories need hexactra's access: run \`sudo -u hexactra ${bin2} files --profiles-dir /nonexistent/hexactra/profiles\`` },
    ]);
  });
});
