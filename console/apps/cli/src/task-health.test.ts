import { describe, expect, it } from 'vitest';

import { healthLine, healthLines, type CliTaskHealth } from './task-health.js';

const item: CliTaskHealth = { taskId: 't1', taskName: 'Marriott keep-alive', on: true, source: 'default', site: 'marriott.com', status: 'failed', problem: 'asked', reason: 'marriott.com asked for the password (saved login rejected)', fix: 'Update your saved login.', lastRunId: '1a2b3c4d-0000', checkedAt: '2026-12-02T06:00:00.000Z', signedInAt: '2026-11-25T06:00:00.000Z' };

describe('tasks health (E59.2)', () => {
  it('says what broke and the fix for a failed check', () => {
    expect(healthLine(item)).toBe('FAILED  Marriott keep-alive [marriott.com]  marriott.com asked for the password (saved login rejected) -> Update your saved login. (2026-12-02 06:00, run 1a2b3c4d) (keep-alive default)');
  });

  it('lists the checked tasks and the sites; off tasks only with --all', () => {
    const list = { items: [item, { ...item, taskId: 't2', taskName: 'Report', on: false, source: 'default' as const, status: null, site: null }], sites: [{ site: 'marriott.com', signedInAt: '2026-11-25T06:00:00.000Z', status: 'failed' as const }] };
    expect(healthLines(list)).toEqual([healthLine(item), '', 'marriott.com: signed in as of 2026-11-25 06:00 (last check failed)']);
    expect(healthLines(list, true)).toHaveLength(4);
    expect(healthLines({ items: [], sites: [] })[0]).toMatch(/^No task is a health check/);
  });
});
