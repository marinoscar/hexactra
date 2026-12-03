// A sign-in routine's page reads and the "sign-in page" hook (E59.1, #1292): the first candidate with exactly one visible match, polled while
// the page draws it; the field gone; and after a navigation or a click on a routine's sign-in page, the host's note ends the turn.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';

import { firstSingle, noneShown, routineFind, routineFindScript, routineGone } from '../src/sign-in-routine';
import { fakeBrowserRun } from '../src/testing';
import { click } from '../src/tools/click';

type Run = ReturnType<typeof fakeBrowserRun>;
const call = (run: Run, tool: unknown, args: unknown) => executeTool(run.ctx, tool as never, args, new GatePipeline(run.gates as never) as never);

/** A context whose page answers the routine's read with the counts given, one answer per look (the last one repeats). */
function pageCtx(answers: Array<number[] | null>) {
  const scripts: string[] = [];
  const slept: number[] = [];
  const ctx = {
    ports: { control: { requested: false, pauseRequested: false } },
    ext: {
      busySleep: async (ms: number) => void slept.push(ms),
      browser: {
        act: async (a: { script: string }) => {
          scripts.push(a.script);
          const v = answers.length > 1 ? answers.shift()! : answers[0]!;
          return { id: 'op', state: 'succeeded', result: { type: 'object', value: v === null ? null : { counts: v } } };
        },
      },
    },
  };
  return { ctx: ctx as never, scripts, slept };
}

describe('the routine page script', () => {
  it('counts the visible matches of each candidate, and only counts (a read with the marker)', () => {
    const s = routineFindScript(['#userID', 'input[type="email"]']);
    expect(s.startsWith('/* hexactra:routine-find */')).toBe(true);
    expect(s).toContain('["#userID","input[type=\\"email\\"]"]');
    expect(s).toContain('return { counts };');
    expect(firstSingle([0, 2, 1])).toBe(2);
    expect(firstSingle([-1, 0])).toBe(-1);
    expect(noneShown([0, -1])).toBe(true);
    expect(noneShown([0, 1])).toBe(false);
  });
});

describe('routineFind and routineGone', () => {
  it('takes the first candidate that matches exactly one element, never one that matches two', async () => {
    const p = pageCtx([[2, 1]]);
    expect(await routineFind(p.ctx, ['input', '#password'], 0)).toBe('#password');
  });

  it('polls while the page draws the field, then gives up after the wait', async () => {
    const p = pageCtx([[0], [0], [1]]);
    expect(await routineFind(p.ctx, ['#password'], 5000)).toBe('#password');
    expect(p.scripts).toHaveLength(3);
    const q = pageCtx([[0]]);
    expect(await routineFind(q.ctx, ['#password'], 2000)).toBeNull();
    expect(q.slept.reduce((a, b) => a + b, 0)).toBe(2000);
  });

  it('a page that cannot be asked is neither found nor gone', async () => {
    const p = pageCtx([null]);
    expect(await routineFind(p.ctx, ['#a'], 0)).toBeNull();
    expect(await routineGone(p.ctx, ['#a'], 0)).toBe(false);
    expect(await routineGone(pageCtx([[0, 0]]).ctx, ['#a', '#b'], 0)).toBe(true);
  });
});

describe('the sign-in page hook after an action', () => {
  it('without the hook nothing changes', async () => {
    const run = fakeBrowserRun();
    run.browser.digests = ['aaaa0001', 'bbbb0002'];
    expect(await call(run, click, { selector: '#signin-link', reason: 'sign in' })).toBe('ok');
    expect(run.ctx.state.stop).toBeNull();
  });

  it("with the host's note the turn ends after the click, and the model reads the note", async () => {
    const run = fakeBrowserRun();
    let asked = 0;
    run.ctx.ext.hooks.signInPage = async () => (asked++, '(This is the sign-in page of att.com.)');
    run.browser.digests = ['aaaa0001', 'bbbb0002'];
    expect(await call(run, click, { selector: '#signin-link', reason: 'sign in' })).toBe('ok\n(This is the sign-in page of att.com.)');
    expect(run.ctx.state.stop).toBe('look');
    expect(asked).toBe(1);
  });

  it('a hook that says nothing or throws adds nothing and never fails the action', async () => {
    const run = fakeBrowserRun();
    run.ctx.ext.hooks.signInPage = async () => null;
    run.browser.digests = ['aaaa0001', 'bbbb0002', 'cccc0003', 'dddd0004'];
    expect(await call(run, click, { selector: '#a', reason: 'x' })).toBe('ok');
    run.ctx.ext.hooks.signInPage = async () => {
      throw new Error('boom');
    };
    expect(await call(run, click, { selector: '#b', reason: 'x' })).toBe('ok');
    expect(run.ctx.state.stop).toBeNull();
  });
});
