// `hexactra tasks import` (#1257): what it prints for a new task, its notes and a webhook's one-time secret.
import { describe, expect, it } from 'vitest';

import { importLines } from './runs.command.js';

describe('importLines', () => {
  it('names the new task, each note, and a webhook secret once', () => {
    expect(
      importLines({
        taskId: 'aaaaaaaa-0000-4000-8000-000000000001',
        name: 'Pay the rent (imported)',
        notes: [{ code: 'schedules_off', message: 'Its schedule is off: turn it on when you are ready.' }],
        deliveries: [
          { id: 'd1', kind: 'email', signingSecret: null },
          { id: 'd2', kind: 'webhook', signingSecret: 'whsec_abc' },
        ],
      }),
    ).toEqual([
      'created  Pay the rent (imported)  aaaaaaaa-0000-4000-8000-000000000001',
      'note     Its schedule is off: turn it on when you are ready.',
      'secret   webhook d2: whsec_abc (shown once)',
    ]);
  });
});
