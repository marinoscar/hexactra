// E62.10 (#1405): the console's side of a classified mismatch (D5), without a database.
// - No decision port: no classifier, the ladder is exactly as before.
// - The classifier asks with the step's tool, its element's role and label, the check's expected/observed and the page's visible controls.
// - A mismatch the decision model classified as an interrupt, that no detector names, is closed with the page's one close control
//   (a click through the invoker, i.e. `executeTool`); none or several: hand over. Unclassified, the rung is unchanged.
import { FakeBrowser } from '@marinoscar/hexactra-browser-agent/testing';
import { procedureVersionSchema, type DecisionKgraphPort, type MismatchRequest, type ToolCallRequest, type ToolInvocation } from '@marinoscar/hexactra-kgraph';

import { interruptStrategy } from '../src/runner/host/kgraph/interrupts';
import { mismatchClassifier } from '../src/runner/host/kgraph/replay';

const ok: ToolInvocation = { ok: true, text: 'ok', digest: 'd', refused: false, stopped: false, paused: false };
const version = procedureVersionSchema.parse({
  id: 'v1', procedure: 'p1', number: 1, state: 'active', changeClass: 'initial', sourceRun: null, parent: null, createdAt: '2026-01-01T00:00:00.000Z', entry: 's1',
  steps: [{ id: 's1', kind: 'call', label: 'download', tool: 'click', element: 'el:1', commitClass: false, args: { selector: { kind: 'literal', value: '#go' } } }],
  screens: [{ id: 'sc:1', site: 'site:example.com', label: 'x' }],
  elements: [{ id: 'el:1', screen: 'sc:1', role: 'button', label: 'Download', tag: 'button', selectors: ['#go'] }],
});
const step = version.steps[0]!;
const el = (o: Record<string, unknown>) => ({ selector: '#x', selectors: ['#x'], role: null, name: null, tag: 'button', inputType: null, anchor: null, ...o });

function setup(surface: Record<string, unknown>[]) {
  const browser = new FakeBrowser();
  browser.surface = surface;
  browser.snapshot = {};
  const calls: ToolCallRequest[] = [];
  const strategy = interruptStrategy({ browser, invoke: { invoke: async (r) => (calls.push(r), ok) }, site: async () => null });
  return { browser, strategy, calls };
}

describe('a classified mismatch (E62.10)', () => {
  it('no decision port: no classifier', () => {
    expect(mismatchClassifier(null, new FakeBrowser(), version)).toBeUndefined();
  });

  it('the classifier asks about the step and the visible controls, never page text as an instruction', async () => {
    const { browser } = setup([el({ selector: '#a', role: 'link', name: 'Home' }), el({ selector: '#b', name: 'Close', visible: false })]);
    const seen: MismatchRequest[] = [];
    const dm: DecisionKgraphPort = { judge: async () => null, locate: async () => null, classify: async (r) => (seen.push(r), 'different_page') };
    const opts = mismatchClassifier(dm, browser, version)!;
    expect(await opts.classify!({ step, kind: 'failed_check', expected: { host: 'a.example' }, observed: { host: 'b.example' } })).toBe('different_page');
    expect(seen).toEqual([{ tool: 'click', role: 'button', label: 'Download', expected: { host: 'a.example' }, observed: { host: 'b.example' }, elements: [{ n: 1, role: 'link', name: 'Home', tag: 'button' }] }]);
  });

  it('an interrupt no detector names is closed with its one close control; otherwise hand over', async () => {
    const lone = [el({ selector: '#close', name: 'Close' }), el({ selector: '#go2', name: 'Download' })];
    const unclassified = setup(lone);
    expect(await unclassified.strategy.attempt({ step, kind: 'precondition' })).toBe('no');
    expect(unclassified.calls).toEqual([]);
    const classified = setup(lone);
    expect(await classified.strategy.attempt({ step, kind: 'precondition', classified: 'interrupt' })).toBe('recovered');
    expect(classified.calls).toEqual([expect.objectContaining({ tool: 'click', args: { selector: '#close', reason: 'close a pop-up over the page' }, commitClass: false })]);
    const two = setup([...lone, el({ selector: '#x2', name: 'Dismiss' })]);
    expect(await two.strategy.attempt({ step, kind: 'precondition', classified: 'interrupt' })).toBe('no');
    expect(two.calls).toEqual([]);
  });
});
