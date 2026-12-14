// The live end-to-end script (E64.23, #1526) never passes when it did not run: without its configuration it says "skipped: not
// configured" and exits 2; a summary marks a failed check. The live calls themselves are the owner's to run (they cost money).
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { mask, readEnv, REQUIRED, spoken, summary } from '../test-menu/e2e-live';

describe('the live end-to-end script', () => {
  it('without its configuration: "skipped: not configured", exit 2, nothing called', () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('VOICE_E2E_')));
    const r = spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', join(__dirname, '../test-menu/e2e-live.ts')], { env: { ...env, VOICE_E2E_MENU_URL: 'http://127.0.0.1:9' }, encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain('skipped: not configured');
    expect(r.stdout).toContain('VOICE_E2E_CONSOLE_URL');
    expect(r.stdout).not.toContain('VOICE_E2E_MENU_URL,');
  });

  it('reads every required name, and nothing passes with one missing', () => {
    const all = Object.fromEntries(REQUIRED.map((k) => [k, 'x']));
    expect(readEnv(all)).toMatchObject({ ok: true, env: { label: 'Test line account number', stopTargetMs: 3000 } });
    expect(readEnv({ ...all, VOICE_E2E_ACCOUNT_NUMBER: '' })).toEqual({ ok: false, missing: ['VOICE_E2E_ACCOUNT_NUMBER'] });
  });

  it('masks numbers and marks a failed check', () => {
    expect(mask('+15555550142')).toBe('•••0142');
    expect(spoken('+15555550142')).toBe('(555) 555-0142');
    const text = summary([{ name: 'console', ok: true }], [{ scenario: 'stop', ok: false, runId: '0123456789abcdef', checks: [{ name: 'hang-up heard', ok: false, detail: 'never' }] }]);
    expect(text).toContain('### stop: **FAIL** (run 01234567)');
    expect(text).toContain('| **FAIL** | hang-up heard | never |');
  });
});
