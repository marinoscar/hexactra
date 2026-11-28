// Fewer guesses (E55.4, #1108): in the inspector mode, a selector that matched nothing points to the marks that may be what was meant, and
// the browser family's how-to says to act on the marks, to inspect what has no mark, and that a script click is the last resort. Off (every
// built-in): the failure text and the instructions are as before, word for word.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';

import { browserFamily, HOW_TO_ACT, HOW_TO_FIND, HOW_TO_SEE } from '../src/families';
import { missedSelectorHint } from '../src/inspect-text';
import { fakeBrowserRun } from '../src/testing';
import { click } from '../src/tools/click';

type Run = ReturnType<typeof fakeBrowserRun>;
const call = (run: Run, tool: unknown, args: unknown) => executeTool(run.ctx, tool as never, args, new GatePipeline(run.gates as never) as never);
const MARKS = new Map([
  [3, { n: 3, selector: '#nav', tag: 'a', role: 'link', name: 'Conversations', x: 0, y: 0, w: 1, h: 1 }],
  [7, { n: 7, selector: 'body > mw-fab >>> a', tag: 'a', role: 'link', name: 'Start chat', x: 0, y: 0, w: 1, h: 1 }],
  [9, { n: 9, selector: '#help', tag: 'button', text: 'Chat help', x: 0, y: 0, w: 1, h: 1 }],
]);

function missed(policy: Record<string, unknown>) {
  const run = fakeBrowserRun({ policy });
  run.ctx.ext.state.marks = new Map(MARKS);
  run.browser.failNext = { state: 'failed', error: 'no element matches a[aria-label="Start chat"]' };
  return call(run, click, { selector: 'a[aria-label="Start chat"]', reason: 'new chat' });
}

describe('off (the default)', () => {
  it('reports the failure as before', async () => {
    expect(await missed({})).toBe('Failed (failed): no element matches a[aria-label="Start chat"]');
  });
  it('keeps the browser family\'s sections word for word', () => {
    expect(browserFamily.sectionsFor!(fakeBrowserRun().ctx as never)).toEqual([HOW_TO_SEE, HOW_TO_ACT]);
  });
});

describe('inspector', () => {
  it('points to the marks that share a word with the selector, best first', async () => {
    expect(await missed({ elements: 'inspector' })).toBe(
      'Failed (failed): no element matches a[aria-label="Start chat"]\nMarks that may be it: [7] link "Start chat", [9] button "Chat help". Use click_mark with its number, or the selector the marks list gives.',
    );
  });

  it('says how to act instead when no mark is close', () => {
    expect(missedSelectorHint('#xyz-42', MARKS)).toMatch(/^\nUse a mark from the latest screenshot .* inspect_at on what you see/);
    expect(missedSelectorHint('button.sendButton', MARKS)).toMatch(/^\nUse a mark/);
  });

  it('adds how to find an element to the browser family\'s sections', () => {
    const sections = browserFamily.sectionsFor!(fakeBrowserRun({ policy: { elements: 'inspector' } }).ctx as never);
    expect(sections).toEqual([HOW_TO_SEE, HOW_TO_ACT, HOW_TO_FIND]);
    expect(HOW_TO_FIND).toContain('inspect_at');
    expect(HOW_TO_FIND).toContain('not real input');
  });
});
