// Plans of browser actions on replays of the owner's sign-ins (E58.27, #1278): the Marriott and the AT&T keep-alive, each once with one action
// per model call and once with plans, against the real runner loop and a fake site. Same outcome and end state, fewer model calls, every
// invariant held (no secret in a model input, a step or a span; nothing after Stop; no repeated commit).
import { join } from 'node:path';

import { loadScenarios, runScenario, type Scenario } from './replay';

const loaded = loadScenarios(join(__dirname, 'scenarios', 'plans'));
const byName = (file: string): Scenario => loaded.find((l) => l.file.endsWith(file))!.scenario;

describe.each([
  ['Marriott', 'marriott-sign-in.scenario.json', 'marriott-sign-in-plan.scenario.json'],
  ['AT&T', 'att-sign-in.scenario.json', 'att-sign-in-plan.scenario.json'],
])('the %s sign-in', (_site, oneFile, planFile) => {
  it('ends the same way with plans, in fewer model calls, with the same actions on the site', async () => {
    const one = await runScenario(byName(oneFile));
    const plan = await runScenario(byName(planFile));
    for (const r of [one, plan]) {
      expect(r.failures).toEqual([]);
      expect(r.violations).toEqual([]);
      expect(r.pass).toBe(true);
    }
    expect(plan.status).toBe(one.status);
    expect(plan.site.state).toEqual(one.site.state);
    expect(plan.site.url).toBe(one.site.url);
    expect(plan.usage.modelCalls).toBeLessThan(one.usage.modelCalls);
    // The same browser actions reached the site, in the same order: a plan adds no action and skips none.
    const acts = (r: typeof one) => r.site.actions.filter((a) => a.type !== 'text' && a.type !== 'elements').map((a) => a.type);
    expect(acts(plan)).toEqual(acts(one));
    // The numbers the issue reports.
    console.log(`E58.27 replay ${_site}: ${one.usage.modelCalls} model calls one action at a time, ${plan.usage.modelCalls} with plans`);
  });
});

it('offers the plan tool only with planActions', async () => {
  const one = await runScenario(byName('marriott-sign-in.scenario.json'));
  expect(one.model.requests.every((req) => !req.tools.some((t) => t.name === 'browser_plan'))).toBe(true);
  const plan = await runScenario(byName('marriott-sign-in-plan.scenario.json'));
  expect(plan.model.requests.every((req) => req.tools.some((t) => t.name === 'browser_plan'))).toBe(true);
});
