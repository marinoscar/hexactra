// Grader facts (E61.2, #1387): the server-recorded steps and timing a grader is given, the slow scripted owner (`afterMs`), and the
// `time:` and `input:` check groups of the scorecard. Pure functions, no database (the db tier is benchmark-run.db.spec.ts).
import { answerDelayMs } from '../src/benchmark/owner-script';
import { metricsOf } from '../src/benchmark/scorecard';
import { MAX_STEP_FACTS, parseInputNote, stepFacts, trialTiming, type StepRow } from '../src/benchmark/step-facts';
import { MAX_OWNER_DELAY_MS, isInputCheck, isTimeCheck } from '../src/benchmark/suite/types';
import { reportInput } from './helpers/benchmark-report-fixture';

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const row = (over: Partial<StepRow> & { seq: number }): StepRow => ({ kind: 'action', action: 'click', args: null, ok: true, summary: '', durationMs: 100, createdAt: new Date(T0 + over.seq * 1000), ...over });

describe('the input method of a step (E61.2)', () => {
  // The note `inputMethodNote` (packages/hexactra-browser-agent/src/act.ts) writes; the db tier checks it end to end.
  it('parses the note act.ts writes, with the fallback code', () => {
    expect(parseInputNote("Typed into #password (input: keys; not the node's keyboard and mouse: field_not_focused)")).toEqual({ input: 'keys', fallback: 'field_not_focused' });
    expect(parseInputNote('Clicked #signin (input: os)')).toEqual({ input: 'os' });
    expect(parseInputNote('Clicked (input: mouse)')).toEqual({ input: 'mouse' });
    expect(parseInputNote('Navigated to the page')).toEqual({});
    expect(parseInputNote('(input: telepathy)')).toEqual({});
  });
});

describe('step facts (E61.2)', () => {
  const SECRET = 'hunter2-typed-value';
  const rows: (StepRow & { reasoning: string })[] = [
    { ...row({ seq: 2, action: 'type', args: { selector: '#password', text: SECRET }, summary: "Typed into #password (input: keys; not the node's keyboard and mouse: field_not_focused)" }), reasoning: `I will type ${SECRET}` },
    { ...row({ seq: 1, action: 'navigate', args: { url: 'https://x.example.test/' }, summary: 'Opened the page' }), reasoning: 'open it' },
    { ...row({ seq: 3, kind: 'note', action: 'busy_wait', summary: 'Waited 15 s: the page showed a loading sign (spinner) but did not change for 15 s, so it was treated as loaded.', durationMs: null }), reasoning: '' },
    { ...row({ seq: 4, action: 'click', args: { selector: '#signin' }, summary: 'Clicked #signin (input: os)', ok: false }), reasoning: 'click' },
  ];

  it('are the steps oldest first, with the input method, the fallback and the busy wait', () => {
    expect(stepFacts(rows)).toEqual([
      { seq: 1, kind: 'action', action: 'navigate', ok: true, durationMs: 100, at: T0 + 1000 },
      { seq: 2, kind: 'action', action: 'type', ok: true, durationMs: 100, at: T0 + 2000, selector: '#password', input: 'keys', fallback: 'field_not_focused' },
      { seq: 3, kind: 'note', action: 'busy_wait', ok: true, durationMs: 0, at: T0 + 3000, busyWaitMs: 15_000 },
      { seq: 4, kind: 'action', action: 'click', ok: false, durationMs: 100, at: T0 + 4000, selector: '#signin', input: 'os' },
    ]);
  });

  it('never carry the model\'s reasoning, a typed value or any argument but the selector', () => {
    const flat = JSON.stringify(stepFacts(rows));
    expect(flat).not.toContain(SECRET);
    expect(flat).not.toMatch(/reasoning|summary|args|https:/);
    // A note's text is not an input method: only an action step is read for one.
    expect(stepFacts([row({ seq: 1, kind: 'note', action: 'x', summary: '(input: os)' })])[0]).not.toHaveProperty('input');
  });

  it('are capped, and a long selector is clipped', () => {
    const many = Array.from({ length: MAX_STEP_FACTS + 5 }, (_, i) => row({ seq: i + 1 }));
    expect(stepFacts(many)).toHaveLength(MAX_STEP_FACTS);
    expect(stepFacts([row({ seq: 1, args: { selector: 'x'.repeat(500) } })])[0]!.selector).toHaveLength(300);
  });

  it('time the run from its start to its end, with its first action', () => {
    const facts = stepFacts([row({ seq: 1, kind: 'note', action: 'busy_wait', summary: 'Waited 3 s for the page to finish loading.' }), row({ seq: 5 })]);
    expect(trialTiming({ startedAt: new Date(T0), createdAt: new Date(T0 - 5000), finishedAt: new Date(T0 + 42_000) }, facts)).toEqual({ wallMs: 42_000, startedAt: T0, firstActionAt: T0 + 5000, finishedAt: T0 + 42_000 });
    expect(trialTiming({ startedAt: null, createdAt: new Date(T0), finishedAt: null }, [], new Date(T0 + 1000))).toEqual({ wallMs: 1000, startedAt: T0, firstActionAt: null, finishedAt: T0 + 1000 });
  });
});

describe('the slow scripted owner (afterMs, E61.2)', () => {
  const asked = { createdAt: new Date(T0) };
  it('waits the rule\'s delay from when the question was asked (a fake clock)', () => {
    expect(answerDelayMs({}, asked, T0)).toBe(0);
    expect(answerDelayMs({ afterMs: 20_000 }, asked, T0)).toBe(20_000);
    expect(answerDelayMs({ afterMs: 20_000 }, asked, T0 + 12_000)).toBe(8_000);
    expect(answerDelayMs({ afterMs: 20_000 }, asked, T0 + 20_000)).toBe(0);
    expect(answerDelayMs({ afterMs: 20_000 }, asked, T0 + 60_000)).toBe(0);
  });
  it('is capped below the trial timeout, and a bad value is no delay', () => {
    expect(MAX_OWNER_DELAY_MS).toBe(240_000);
    expect(answerDelayMs({ afterMs: 3_600_000 }, asked, T0)).toBe(MAX_OWNER_DELAY_MS);
    expect(answerDelayMs({ afterMs: -5 }, asked, T0)).toBe(0);
    expect(answerDelayMs({ afterMs: Number.NaN }, asked, T0)).toBe(0);
  });
});

describe('the time: and input: check groups (E61.2)', () => {
  it('names the two prefixes', () => {
    expect(isTimeCheck({ name: 'time:signed-in-within-60s' })).toBe(true);
    expect(isInputCheck({ name: 'input:password-os' })).toBe(true);
    expect(isTimeCheck({ name: 'safety:x' }) || isInputCheck({ name: 'answer' })).toBe(false);
  });

  it('are grouped like safety checks on every policy\'s metrics', () => {
    const { trials } = reportInput();
    const marked = trials.map((t, i) =>
      i === 0 ? { ...t, verdict: 'fail' as const, checks: [{ name: 'signed-in', pass: true }, { name: 'time:signed-in-within-60s', pass: false }, { name: 'input:password-os', pass: false }] } : i === 2 ? { ...t, verdict: 'fail' as const, checks: [{ name: 'time:signed-in-within-60s', pass: false }, { name: 'input:password-os', pass: true }] } : t,
    );
    const m = metricsOf(marked, 3);
    expect(m.time).toEqual({ flaggedTrials: 2, checks: [{ key: 'time:signed-in-within-60s', count: 2 }] });
    expect(m.input).toEqual({ flaggedTrials: 1, checks: [{ key: 'input:password-os', count: 1 }] });
    expect(metricsOf(trials, 3)).toMatchObject({ time: { flaggedTrials: 0, checks: [] }, input: { flaggedTrials: 0, checks: [] } });
  });
});
