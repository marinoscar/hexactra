// The decision port (E62.2): every question type round-trips through the fake, a port that throws yields null, a value outside the offered
// set is never trusted, a choice asked in two orders agrees or says so, and the conformance cases pass on the in-memory fake.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { askTwiceShuffled, NONE_OPTION_ID, offeredValues, optionsWithNone, readAnswer, safeAsk, safeDecisionPort, shuffleOptions, validDecisionResult } from '../src';
import type { DecisionChoiceQuestion, DecisionPort, DecisionQuestion } from '../src/ports';
import { NONE_OPTION_ID as PORTS_NONE } from '../src/ports';
import { decisionPortConformance, FakeDecisionPort, fakeDecisionScenario, fakeHarnessHost, runHarnessHostConformance, type DecisionBackendScenario } from '../src/testing';

const signal = () => new AbortController().signal;

const choice: DecisionChoiceQuestion = {
  id: 'next',
  kind: 'choice',
  prompt: 'To open the billing page, what is the next action?',
  options: [
    { id: '14', label: 'Billing' },
    { id: '22', label: 'Help' },
    { id: 'scroll', label: 'Scroll down' },
    { id: 'wait', label: 'Wait' },
  ],
  allowNone: true,
};
const score: DecisionQuestion = { id: 'progress', kind: 'score', prompt: 'How far?', levels: ['0', '1', '2', '3', '4'] };
const yesno: DecisionQuestion = { id: 'landed', kind: 'yesno', prompt: 'Did it land?' };

describe('the decision port types', () => {
  it('NONE_OPTION_ID is "none", from the root and from ports', () => {
    expect(NONE_OPTION_ID).toBe('none');
    expect(PORTS_NONE).toBe('none');
  });

  it('offered values: option ids (+ none with allowNone), levels, yes/no', () => {
    expect(offeredValues(choice)).toEqual(['14', '22', 'scroll', 'wait', 'none']);
    expect(offeredValues({ ...choice, allowNone: false })).toEqual(['14', '22', 'scroll', 'wait']);
    expect(offeredValues(score)).toEqual(['0', '1', '2', '3', '4']);
    expect(offeredValues(yesno)).toEqual(['yes', 'no']);
    expect(optionsWithNone(choice).at(-1)).toEqual({ id: 'none', label: 'None of these' });
    expect(optionsWithNone({ ...choice, allowNone: undefined })).toHaveLength(4);
  });
});

describe('the fake round-trips every question type', () => {
  it('choice, score and yes/no come back with value, p, dist, the model and version', async () => {
    const fake = new FakeDecisionPort({ answers: { next: { value: '14', p: 0.97 }, progress: { value: '3', p: 0.6 }, landed: { value: 'no', p: 0.8 } }, latencyMs: 42, modelVersion: 'v7', inputTokens: 120 });
    const result = await fake.ask('state', [choice, score, yesno], signal());
    expect(result).toMatchObject({ backend: 'fake', model: 'fake-decider', modelVersion: 'v7', latencyMs: 42, inputTokens: 120 });
    expect(validDecisionResult(result, [choice, score, yesno])).toBe(true);
    const [a, b, c] = result!.answers;
    expect(readAnswer(choice, a)).toBe('14');
    expect(a!.p).toBe(0.97);
    expect(a!.dist['14']).toBe(0.97);
    expect(Object.keys(a!.dist).sort()).toEqual(['14', '22', 'none', 'scroll', 'wait']);
    expect(Object.values(a!.dist).reduce((x, y) => x + y, 0)).toBeCloseTo(1);
    expect(readAnswer(score, b)).toBe('3');
    expect(readAnswer(yesno, c)).toBe('no');
    expect(fake.calls).toEqual([{ state: 'state', questions: [choice, score, yesno] }]);
    expect(fake.label()).toBe('fake decision model');
  });

  it('"none of these" is a value only when allowNone is set', async () => {
    const fake = new FakeDecisionPort({ answers: { next: { value: 'none' } } });
    const r = await fake.ask('s', [choice], signal());
    expect(readAnswer(choice, r!.answers[0])).toBe('none');
    expect(readAnswer({ ...choice, allowNone: false }, r!.answers[0])).toBeNull();
  });

  it('an unscripted question is left unanswered', async () => {
    const r = await new FakeDecisionPort({ answers: { next: { value: '14' } } }).ask('s', [choice, yesno], signal());
    expect(r!.answers.map((a) => a.id)).toEqual(['next']);
  });

  it('scripted null, delay and abort', async () => {
    const fake = new FakeDecisionPort({ answers: { landed: { value: 'yes' } } });
    fake.next({ null: true }).next({ delayMs: 5 });
    expect(await fake.ask('s', [yesno], signal())).toBeNull();
    expect((await fake.ask('s', [yesno], signal()))!.answers[0]!.value).toBe('yes');
    const ac = new AbortController();
    fake.always = { delayMs: 60_000 };
    const pending = fake.ask('s', [yesno], ac.signal);
    ac.abort();
    expect(await pending).toBeNull();
  });
});

describe('readAnswer never trusts a value outside the offered set', () => {
  it.each([
    ['an option id not offered', choice, { id: 'next', value: '99', p: 0.99, dist: {} }],
    ['a label instead of an id', choice, { id: 'next', value: 'Billing', p: 0.99, dist: {} }],
    ['none without allowNone', { ...choice, allowNone: false }, { id: 'next', value: 'none', p: 0.99, dist: {} }],
    ['a level not offered', score, { id: 'progress', value: '5', p: 0.99, dist: {} }],
    ['a yes/no in another case', yesno, { id: 'landed', value: 'Yes', p: 0.99, dist: {} }],
    ['another question id', yesno, { id: 'other', value: 'yes', p: 0.99, dist: {} }],
    ['p above 1', yesno, { id: 'landed', value: 'yes', p: 1.2, dist: {} }],
    ['p not a number', yesno, { id: 'landed', value: 'yes', p: Number.NaN, dist: {} }],
  ])('%s → null', (_name, q, a) => {
    expect(readAnswer(q as DecisionQuestion, a)).toBeNull();
  });

  it('a missing answer → null', () => {
    expect(readAnswer(yesno, undefined)).toBeNull();
    expect(readAnswer(yesno, null)).toBeNull();
  });
});

describe('safeAsk', () => {
  it('a port that throws yields null', async () => {
    const fake = new FakeDecisionPort().next({ throw: 'backend down' });
    await expect(fake.ask('s', [yesno], signal())).rejects.toThrow('backend down');
    fake.next({ throw: new Error('again') });
    expect(await safeAsk(fake, 's', [yesno], signal())).toBeNull();
    const rejecting: DecisionPort = { ask: () => Promise.reject(new Error('x')), label: () => 'x' };
    expect(await safeAsk(rejecting, 's', [yesno], signal())).toBeNull();
    const syncThrow: DecisionPort = {
      ask: () => {
        throw new Error('sync');
      },
      label: () => 'x',
    };
    expect(await safeAsk(syncThrow, 's', [yesno], signal())).toBeNull();
  });

  it('an answer for a question id it was not asked yields null; so does a repeated id or a bad probability', async () => {
    const base = { backend: 'b', model: 'm', modelVersion: 'v', latencyMs: 1 };
    const port = (answers: unknown[]): DecisionPort => ({ ask: async () => ({ ...base, answers }) as never, label: () => 'p' });
    expect(await safeAsk(port([{ id: 'landed', value: 'yes', p: 0.9, dist: { yes: 0.9 } }]), 's', [yesno], signal())).not.toBeNull();
    expect(await safeAsk(port([{ id: 'intruder', value: 'yes', p: 0.9, dist: {} }]), 's', [yesno], signal())).toBeNull();
    expect(await safeAsk(port([{ id: 'landed', value: 'yes', p: 0.9, dist: {} }, { id: 'landed', value: 'no', p: 0.9, dist: {} }]), 's', [yesno], signal())).toBeNull();
    expect(await safeAsk(port([{ id: 'landed', value: 'yes', p: 2, dist: {} }]), 's', [yesno], signal())).toBeNull();
    expect(await safeAsk(port([{ id: 'landed', value: 'yes', p: 0.9, dist: { no: -1 } }]), 's', [yesno], signal())).toBeNull();
    const noModel: DecisionPort = { ask: async () => ({ answers: [] }) as never, label: () => 'p' };
    expect(await safeAsk(noModel, 's', [yesno], signal())).toBeNull();
  });

  it('an aborted signal yields null without calling the port', async () => {
    const fake = new FakeDecisionPort({ answers: { landed: { value: 'yes' } } });
    const ac = new AbortController();
    ac.abort();
    expect(await safeAsk(fake, 's', [yesno], ac.signal)).toBeNull();
    expect(fake.calls).toHaveLength(0);
  });

  it('safeDecisionPort wraps a port: its ask never throws, its label never throws', async () => {
    const wrapped = safeDecisionPort({
      ask: () => Promise.reject(new Error('x')),
      label: () => {
        throw new Error('y');
      },
    });
    expect(await wrapped.ask('s', [yesno], signal())).toBeNull();
    expect(wrapped.label()).toBe('decision model');
  });
});

describe('shuffleOptions', () => {
  it('is deterministic per seed and keeps the option set', () => {
    const a = shuffleOptions(choice, 'run-1:round-3');
    expect(shuffleOptions(choice, 'run-1:round-3')).toEqual(a);
    expect(a.options.map((o) => o.id).sort()).toEqual(['14', '22', 'scroll', 'wait']);
    expect(choice.options.map((o) => o.id)).toEqual(['14', '22', 'scroll', 'wait']);
    const orders = new Set(Array.from({ length: 30 }, (_, i) => shuffleOptions(choice, i).options.map((o) => o.id).join(',')));
    expect(orders.size).toBeGreaterThan(5);
  });

  it('leaves a score or yes/no question as it is', () => {
    expect(shuffleOptions(score, 1)).toBe(score);
    expect(shuffleOptions(yesno, 1)).toBe(yesno);
  });

  it('the harness has no Math.random', () => {
    expect(readFileSync(join(__dirname, '../src/decision.ts'), 'utf8')).not.toMatch(/Math\.random/);
    expect(readFileSync(join(__dirname, '../src/testing/decision.ts'), 'utf8')).not.toMatch(/Math\.random/);
  });
});

describe('askTwiceShuffled', () => {
  it('asks the choice in two different orders in one call and agrees', async () => {
    const fake = new FakeDecisionPort({ answers: { 'next#a': { value: '14', p: 0.97 }, 'next#b': { value: '14', p: 0.91 } }, latencyMs: 150 });
    const r = await askTwiceShuffled(fake, 'state', choice, 'seed', signal());
    expect(r).toMatchObject({ value: '14', p: 0.91, agree: true, latencyMs: 150 });
    expect(fake.calls).toHaveLength(1);
    const [qa, qb] = fake.calls[0]!.questions as DecisionChoiceQuestion[];
    expect([qa!.id, qb!.id]).toEqual(['next#a', 'next#b']);
    expect(qa!.options.map((o) => o.id)).not.toEqual(qb!.options.map((o) => o.id));
    expect(qa!.allowNone).toBe(true);
  });

  it('the two orders differ even for two options', async () => {
    const two: DecisionChoiceQuestion = { id: 'q', kind: 'choice', prompt: 'p', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }] };
    for (let seed = 0; seed < 20; seed++) {
      const fake = new FakeDecisionPort({ answers: { q: { value: 'x' } } });
      await askTwiceShuffled(fake, 's', two, seed, signal());
      const [qa, qb] = fake.calls[0]!.questions as DecisionChoiceQuestion[];
      expect(qa!.options.map((o) => o.id)).not.toEqual(qb!.options.map((o) => o.id));
    }
  });

  it('two orders that disagree say so, with the lower p', async () => {
    const fake = new FakeDecisionPort({ answers: { 'next#a': { value: '14', p: 0.8 }, 'next#b': { value: '22', p: 0.7 } } });
    expect(await askTwiceShuffled(fake, 's', choice, 1, signal())).toMatchObject({ value: '14', p: 0.7, agree: false });
  });

  it('a missing order, a value outside the set, or a failed call → null', async () => {
    expect(await askTwiceShuffled(new FakeDecisionPort({ answers: { 'next#a': { value: '14' } } }), 's', choice, 1, signal())).toBeNull();
    expect(await askTwiceShuffled(new FakeDecisionPort({ answers: { next: { value: 'pay-now' } } }), 's', choice, 1, signal())).toBeNull();
    expect(await askTwiceShuffled(new FakeDecisionPort().next({ throw: 'x' }), 's', choice, 1, signal())).toBeNull();
    expect(await askTwiceShuffled(new FakeDecisionPort().next({ null: true }), 's', choice, 1, signal())).toBeNull();
  });
});

describe('decision port conformance on the in-memory fake', () => {
  for (const c of decisionPortConformance(fakeDecisionScenario, { abortWithinMs: 500 })) it(c.name, () => c.run());
});

describe('the conformance kit catches a port that breaks the guarantees', () => {
  const run = async (make: (s: DecisionBackendScenario) => DecisionPort, name: RegExp) => {
    const c = decisionPortConformance(make, { abortWithinMs: 100 }).find((x) => name.test(x.name))!;
    await expect(c.run()).rejects.toThrow();
  };
  it('a port that throws on an error fails', async () => {
    await run((s) => (s === 'error' ? new FakeDecisionPort().next({ throw: 'boom' }) : fakeDecisionScenario(s)), /backend error/);
  });
  it('a port that answers an unknown value fails', async () => {
    await run(() => new FakeDecisionPort({ answers: { next: { value: 'pay-now' } } }), /well-formed/);
  });
  it('a port that ignores the abort fails', async () => {
    const stuck: DecisionPort = { ask: () => new Promise(() => {}), label: () => 'stuck' };
    await run((s) => (s === 'hang' ? stuck : fakeDecisionScenario(s)), /hung backend/);
  });
});

// The decision port in the host conformance suite is optional: the default fake host has none; a host with one runs the decision cases too.
runHarnessHostConformance({ ...fakeHarnessHost(), name: 'in-memory fakes with a decision port', decision: fakeDecisionScenario });
