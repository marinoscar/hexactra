// Plans of browser actions (E58.27, #1278): one model turn carries a few actions, each run through `executeTool` (Stop and Pause before each,
// the gates, intent recording, the step), stopping early at a failure, a question, a commit or a page that moved. Off: the tool is not offered.
import { GatePipeline, ToolRegistry } from '@marinoscar/hexactra-agent';
import { executeTool, offerTools } from '@marinoscar/hexactra-agent/engine';

import { fakeBrowserRun } from '../src/testing';
import { browserTools } from '../src/tools';
import { browserPlan, pageMoved, PLAN_TOOLS } from '../src/tools/plan';

type Run = ReturnType<typeof fakeBrowserRun>;
const all = [...browserTools.core, browserTools.typeSecret, browserTools.finish];

function planned(policy: Record<string, unknown> = { planActions: true }, more: Parameters<typeof fakeBrowserRun>[0] = {}) {
  const run = fakeBrowserRun({ policy, ...more });
  const registry = new ToolRegistry().registerAll(all as never);
  const pipeline = new GatePipeline(run.gates as never);
  const offered = offerTools(run.ctx as never, registry as never, pipeline as never);
  const plan = (steps: { tool: string; args: Record<string, unknown> }[]) => executeTool(run.ctx, browserPlan as never, { steps, reason: 'sign in' }, pipeline as never);
  return { run, offered, plan };
}
const sent = (run: Run) => run.browser.actions.map((a) => a.type);

describe('off', () => {
  it('is not offered, and no runner is bound, without planActions or with several actions per reply', () => {
    const off = planned({});
    expect(off.offered.map((t) => t.name)).not.toContain('browser_plan');
    expect(off.run.ctx.tools).toBeUndefined();
    expect(planned({ planActions: true, actionsPerReply: 3 }).offered.map((t) => t.name)).not.toContain('browser_plan');
    expect(planned().offered.map((t) => t.name)).toContain('browser_plan');
  });
});

describe('a plan', () => {
  it('runs a sign-in form in one turn: type, type, tick, click; one step per action, the click last', async () => {
    const { run, plan } = planned();
    run.browser.digests = ['00000001', '00000002', '00000003', '00000004', '00000005'];
    const text = await plan([
      { tool: 'type_text', args: { selector: '#email', text: 'me@example.test', submit: false } },
      { tool: 'type_keys', args: { text: 'x' } },
      { tool: 'click', args: { selector: '#remember', reason: 'stay signed in' } },
      { tool: 'click', args: { selector: '#sign-in', reason: 'sign in' } },
    ]);
    expect(sent(run)).toEqual(['type', 'type_keys', 'click', 'click']);
    expect(text.split('\n')).toHaveLength(4);
    expect(text).toMatch(/^1\. type_text: ok\n2\. type_keys: ok\n3\. click: /);
    expect(text).not.toContain('Plan stopped');
    expect(run.ctx.state.stepCount).toBe(4);
  });

  it('stops when a step moves the page, and says which steps were not run', async () => {
    const { run, plan } = planned();
    run.browser.digests = ['00000001', '00000002'];
    run.browser.places = [{ url: 'https://shop.example.test/a', title: 'A' }, { url: 'https://shop.example.test/b', title: 'B' }];
    const text = await plan([
      { tool: 'click', args: { selector: '#next', reason: 'next' } },
      { tool: 'type_text', args: { selector: '#q', text: 'x', submit: false } },
      { tool: 'click', args: { selector: '#go', reason: 'go' } },
    ]);
    expect(sent(run)).toEqual(['click']);
    expect(text).toContain('Plan stopped after step 1 (click): the page went to a new address. Steps 2-3 were not run.');
  });

  it('stops at a failed step', async () => {
    const { run, plan } = planned();
    run.browser.failNext = { state: 'failed', error: 'No element matches #email' };
    const text = await plan([
      { tool: 'type_text', args: { selector: '#email', text: 'x', submit: false } },
      { tool: 'click', args: { selector: '#go', reason: 'go' } },
    ]);
    expect(sent(run)).toEqual(['type']);
    expect(text).toContain('Plan stopped after step 1 (type_text): it did not work. Step 2 was not run.');
  });

  it('ends at Stop: a step after Stop is never sent and records nothing', async () => {
    const { run, plan } = planned();
    const steps = [
      { tool: 'type_text', args: { selector: '#a', text: 'x', submit: false } },
      { tool: 'type_text', args: { selector: '#b', text: 'y', submit: false } },
      { tool: 'type_text', args: { selector: '#c', text: 'z', submit: false } },
    ];
    const act = run.browser.act.bind(run.browser);
    run.browser.act = async (a) => {
      const out = await act(a);
      if (a.type === 'type' && a.selector === '#a') run.control.requested = true;
      return out;
    };
    const text = await plan(steps);
    expect(sent(run)).toEqual(['type']);
    expect(text).toContain('Plan stopped after step 1 (type_text): it ended this turn. Steps 2-3 were not run.');
    expect(run.ctx.state.stepCount).toBe(1);
  });

  it('refuses the whole plan before running anything when a step names a tool it may not run or arguments that do not fit', async () => {
    const { run, plan } = planned();
    const text = await plan([
      { tool: 'type_text', args: { selector: '#a', text: 'x', submit: false } },
      { tool: 'request_human', args: { kind: 'other', prompt: 'hi' } },
      { tool: 'click', args: { selector: 7 } },
    ]);
    expect(sent(run)).toEqual([]);
    expect(text).toMatch(/^Not run: step 2: request_human cannot be part of a plan; step 3: the arguments for click do not fit it/);
  });

  it('runs a gated click through its gate: a refused click stops the plan and nothing after it is sent', async () => {
    const { run, plan } = planned({ planActions: true }, { allowedDomains: ['shop.example.test'] });
    const text = await plan([
      { tool: 'navigate', args: { url: 'https://elsewhere.example.test/', reason: 'go' } },
      { tool: 'click', args: { selector: '#go', reason: 'go' } },
    ]);
    expect(sent(run)).toEqual([]);
    expect(text).toContain('Plan stopped after step 1 (navigate): it did not work.');
  });
});

describe('pageMoved', () => {
  const at = { url: 'https://a.example.test/', title: 'A', dialogs: 0 };
  it('names what moved, and nothing for a page that only changed inside', () => {
    expect(pageMoved(at, { ...at })).toBeNull();
    expect(pageMoved(at, { ...at, title: 'B' })).toBe('the page changed its title');
    expect(pageMoved(at, { ...at, dialogs: 1, dialog: 'Verify' })).toBe('a dialog opened ("Verify")');
    expect(pageMoved({ ...at, dialogs: 1 }, at)).toBe('a dialog closed');
    expect(pageMoved(at, { ...at, alert: 'Wrong password' })).toBe('the page announced "Wrong password"');
    expect(pageMoved(at, null)).toBe('the page could not be checked after it');
    expect(pageMoved(null, at)).toBeNull();
  });

  it('lists only action tools: no question, look, finish, script, tabs or desktop', () => {
    for (const t of ['request_human', 'look', 'finish', 'run_javascript', 'tabs', 'new_tab', 'switch_tab', 'desktop_click', 'browser_plan']) expect(PLAN_TOOLS).not.toContain(t);
  });
});
