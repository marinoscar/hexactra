// A deterministic fake of the decision port (E62.2) and the decision port's conformance cases. The fake answers what a test scripted, per
// question id; it can also be told to throw, to answer null or to wait. It keeps every call, so a test can read the state and questions back.
//
// The conformance cases use only `node:assert`, so they run under Jest, Vitest or node:test: `for (const c of decisionPortConformance(make))
// it(c.name, c.run)`. An adapter (E62.5, E62.6) runs them against a stubbed HTTP backend: `make(scenario)` returns the adapter bound to a stub
// that behaves as the scenario says.
import { strict as assert } from 'node:assert';

import { offeredValues, readAnswer, validDecisionResult } from '../decision';
import type { DecisionAnswer, DecisionPort, DecisionQuestion, DecisionResult } from '../ports/decision';
import type { DecisionThresholdsLookup } from '../decision-thresholds';

/** What the fake answers for one question id: the value, its probability (default 0.9) and, optionally, the whole distribution. */
export interface FakeDecisionAnswer {
  value: string;
  p?: number;
  dist?: Record<string, number>;
}

/** What one call does instead of answering: throw, answer null, or wait (the signal still cuts it short with null). */
export type FakeDecisionBehaviour = { throw: Error | string } | { null: true } | { delayMs: number };

export interface FakeDecisionPortOptions {
  /** Answers per question id. An id with no script is left unanswered. `<id>#a` / `<id>#b` fall back to the script for `<id>`. */
  answers?: Record<string, FakeDecisionAnswer>;
  /** The `latencyMs` reported in each result (default 0); no real wait. */
  latencyMs?: number;
  /** A real wait before every answer (default none); an aborted signal ends it with null. */
  delayMs?: number;
  backend?: string;
  model?: string;
  modelVersion?: string;
  inputTokens?: number;
  label?: string;
}

/** The fake's record of one call. */
export interface FakeDecisionCall {
  state: string;
  questions: DecisionQuestion[];
}

function wait(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * The deterministic fake. A scripted throw does throw (so a test can prove `safeAsk` turns it into null); everything else keeps the port's
 * guarantees. Behaviours queued with `next()` apply to the following calls, one each, before `always` and the scripted answers.
 */
export class FakeDecisionPort implements DecisionPort {
  readonly calls: FakeDecisionCall[] = [];
  private readonly answers = new Map<string, FakeDecisionAnswer>();
  private readonly queue: FakeDecisionBehaviour[] = [];
  /** A behaviour for every call (after the queue is empty); null to answer from the script. */
  always: FakeDecisionBehaviour | null = null;

  constructor(private readonly options: FakeDecisionPortOptions = {}) {
    for (const [id, a] of Object.entries(options.answers ?? {})) this.answers.set(id, a);
  }

  /** Scripts (or replaces) the answer for one question id. */
  answer(id: string, a: FakeDecisionAnswer): this {
    this.answers.set(id, a);
    return this;
  }

  /** Queues a behaviour for the next call. */
  next(behaviour: FakeDecisionBehaviour): this {
    this.queue.push(behaviour);
    return this;
  }

  label(): string {
    return this.options.label ?? 'fake decision model';
  }

  async ask(state: string, questions: DecisionQuestion[], signal: AbortSignal): Promise<DecisionResult | null> {
    this.calls.push({ state, questions: structuredClone(questions) });
    const behaviour = this.queue.shift() ?? this.always;
    if (behaviour && 'throw' in behaviour) throw typeof behaviour.throw === 'string' ? new Error(behaviour.throw) : behaviour.throw;
    if (behaviour && 'null' in behaviour) return null;
    const delay = behaviour && 'delayMs' in behaviour ? behaviour.delayMs : this.options.delayMs;
    if (delay !== undefined && !(await wait(delay, signal))) return null;
    if (signal.aborted) return null;
    const answers: DecisionAnswer[] = [];
    for (const q of questions) {
      const script = this.answers.get(q.id) ?? this.answers.get(q.id.replace(/#[ab]$/, ''));
      if (!script) continue;
      const p = script.p ?? 0.9;
      answers.push({ id: q.id, value: script.value, p, dist: script.dist ?? spread(offeredValues(q), script.value, p) });
    }
    const result: DecisionResult = {
      answers,
      backend: this.options.backend ?? 'fake',
      model: this.options.model ?? 'fake-decider',
      modelVersion: this.options.modelVersion ?? 'fake-1',
      latencyMs: this.options.latencyMs ?? 0,
    };
    if (this.options.inputTokens !== undefined) result.inputTokens = this.options.inputTokens;
    return result;
  }
}

/** `p` on the chosen value and the rest shared evenly over the other offered values. */
function spread(values: string[], chosen: string, p: number): Record<string, number> {
  const others = values.filter((v) => v !== chosen);
  const dist: Record<string, number> = { [chosen]: p };
  for (const v of others) dist[v] = (1 - p) / others.length;
  return dist;
}

/**
 * How the stubbed backend behind an adapter must behave for a case:
 * - `answers`: a well-formed reply that answers every question asked with a value it offered;
 * - `error`: an HTTP error status (a 500);
 * - `malformed`: a 200 whose body is not the backend's reply shape (not JSON, or JSON of another shape);
 * - `refusal`: the backend's refusal (a 4xx naming a policy or content refusal, as the backend reports one);
 * - `hang`: a request that never answers (the adapter must give up when the signal aborts).
 */
export type DecisionBackendScenario = 'answers' | 'error' | 'malformed' | 'refusal' | 'hang';

export interface DecisionConformanceCase {
  name: string;
  run(): Promise<void>;
}

/** The questions every case asks: one of each kind. */
export const CONFORMANCE_QUESTIONS: DecisionQuestion[] = [
  { id: 'next', kind: 'choice', prompt: 'To open the billing page, what is the next action?', options: [{ id: '14', label: 'Billing' }, { id: '22', label: 'Help' }, { id: 'scroll', label: 'Scroll down' }], allowNone: true },
  { id: 'progress', kind: 'score', prompt: 'How far toward the plan item is this?', levels: ['0', '1', '2', '3', '4'] },
  { id: 'landed', kind: 'yesno', prompt: 'Did the last click open a new page?' },
];

const CONFORMANCE_STATE = 'Page: billing.example.test\nMarks:\n[14] link "Billing"\n[22] link "Help"\nPlan item: open the billing page';

async function settles<T>(p: Promise<T>, ms: number): Promise<{ value: T } | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    return await Promise.race([p.then((value) => ({ value })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function askOrFail(port: DecisionPort, signal: AbortSignal, withinMs = 10_000): Promise<DecisionResult | null> {
  let outcome: { value: DecisionResult | null } | 'timeout';
  try {
    outcome = await settles(port.ask(CONFORMANCE_STATE, structuredClone(CONFORMANCE_QUESTIONS), signal), withinMs);
  } catch (err) {
    assert.fail(`ask threw (${err instanceof Error ? err.message : String(err)}): a decision port never throws`);
  }
  assert.notEqual(outcome, 'timeout', `ask did not settle within ${withinMs} ms`);
  return (outcome as { value: DecisionResult | null }).value;
}

/**
 * The decision port's guarantees as a case list. `makePort(scenario)` returns a fresh port whose backend behaves as the scenario says
 * ({@link DecisionBackendScenario}); a port with no backend (the in-memory fake) scripts the same behaviours. `abortWithinMs` bounds how long
 * a hung call may take to return null once its signal aborts (default 2000).
 */
export function decisionPortConformance(makePort: (scenario: DecisionBackendScenario) => DecisionPort | Promise<DecisionPort>, opts: { abortWithinMs?: number } = {}): DecisionConformanceCase[] {
  const abortWithin = opts.abortWithinMs ?? 2000;
  return [
    {
      name: 'label() names the backend: a non-empty line',
      async run() {
        const label = (await makePort('answers')).label();
        assert.equal(typeof label, 'string');
        assert.ok(label.trim().length > 0 && !label.includes('\n'), 'label is one non-empty line');
      },
    },
    {
      name: 'a well-formed reply: answers only asked ids, once each, offered values, p and dist in [0, 1], the model and version named',
      async run() {
        const result = await askOrFail(await makePort('answers'), new AbortController().signal);
        assert.ok(result, 'a well-formed reply gives a result');
        assert.ok(validDecisionResult(result, CONFORMANCE_QUESTIONS), 'the result keeps the shape: known ids, each once, probabilities in [0, 1]');
        assert.ok(result.answers.length > 0, 'at least one question is answered');
        for (const a of result.answers) {
          const q = CONFORMANCE_QUESTIONS.find((x) => x.id === a.id)!;
          assert.notEqual(readAnswer(q, a), null, `answer ${a.id} = ${a.value} is a value the question offered`);
        }
        assert.ok(result.backend.length > 0 && result.model.length > 0 && result.modelVersion.length > 0, 'backend, model and pinned version are named');
        assert.ok(result.latencyMs >= 0);
      },
    },
    {
      name: 'a backend error gives null, without throwing',
      async run() {
        assert.equal(await askOrFail(await makePort('error'), new AbortController().signal), null);
      },
    },
    {
      name: 'a malformed reply gives null, without throwing',
      async run() {
        assert.equal(await askOrFail(await makePort('malformed'), new AbortController().signal), null);
      },
    },
    {
      name: 'a refusal gives null, without throwing',
      async run() {
        assert.equal(await askOrFail(await makePort('refusal'), new AbortController().signal), null);
      },
    },
    {
      name: 'a hung backend: the call returns null soon after the signal aborts',
      async run() {
        const port = await makePort('hang');
        const ac = new AbortController();
        const pending = port.ask(CONFORMANCE_STATE, structuredClone(CONFORMANCE_QUESTIONS), ac.signal);
        setTimeout(() => ac.abort(), 20);
        let outcome: { value: DecisionResult | null } | 'timeout';
        try {
          outcome = await settles(pending, 20 + abortWithin);
        } catch (err) {
          assert.fail(`ask threw on abort (${err instanceof Error ? err.message : String(err)}): a decision port never throws`);
        }
        assert.notEqual(outcome, 'timeout', `ask did not return within ${abortWithin} ms of the abort`);
        assert.equal((outcome as { value: DecisionResult | null }).value, null);
      },
    },
    {
      name: 'a signal already aborted gives null, without throwing',
      async run() {
        const ac = new AbortController();
        ac.abort();
        assert.equal(await askOrFail(await makePort('answers'), ac.signal), null);
      },
    },
  ];
}

/** The in-memory fake bound to each scenario: what `decisionPortConformance` runs on in the package's own tests. */
export function fakeDecisionScenario(scenario: DecisionBackendScenario): DecisionPort {
  const fake = new FakeDecisionPort({ answers: { next: { value: '14', p: 0.97 }, progress: { value: '3', p: 0.6 }, landed: { value: 'yes', p: 0.99 } }, latencyMs: 12 });
  // The fake does not police its own scripts; a real adapter maps each scenario to null itself. Here the conformance cases see the
  // behaviour a correct adapter has: an error, a malformed reply and a refusal are null; a hang waits until the signal aborts.
  if (scenario === 'error' || scenario === 'malformed' || scenario === 'refusal') fake.always = { null: true };
  if (scenario === 'hang') fake.always = { delayMs: 60_000 };
  return fake;
}

/**
 * TEST ONLY (E62.10): a thresholds lookup with a NON-provisional row for the fake's default version (`openai/gpt-6-luna`), so a test can
 * prove a live point acts. Production uses the calibrated table (`decisionThresholdsFor`), whose rows stay provisional until E62.7 measures them.
 */
export const TEST_DECISION_THRESHOLDS: DecisionThresholdsLookup = (backend, modelVersion) =>
  backend === 'openai' && modelVersion === 'gpt-6-luna' ? { d1: 0.91, d3: 0.91, judge: 0.91, provisional: false, source: 'test only' } : null;
