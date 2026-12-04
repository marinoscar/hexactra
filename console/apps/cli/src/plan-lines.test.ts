// `hexactra runs show` prints the run plan (E60.4): the progress, then one line per item with its mark and any note.
import { describe, expect, it } from 'vitest';

import { planLines } from './runs.command.js';

describe('planLines', () => {
  it('prints nothing without a plan', () => {
    expect(planLines(null)).toEqual([]);
    expect(planLines(undefined)).toEqual([]);
  });

  it('prints the progress and each item', () => {
    expect(
      planLines({
        done: 1,
        total: 3,
        items: [
          { id: 'p1', text: 'Read the profile', status: 'done', note: null },
          { id: 'p2', text: 'Read Experience', status: 'blocked', note: 'Section hidden' },
          { id: 'p3', text: 'Write the document', status: 'doing', note: null },
        ],
      }),
    ).toEqual(['plan: 1 of 3 done', '  [x] Read the profile', '  [!] Read Experience (Section hidden)', '  [>] Write the document']);
  });
});
