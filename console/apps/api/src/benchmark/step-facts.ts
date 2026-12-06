// The facts a grader may read about how a trial's run went (E61.2, #1387): its server-recorded steps and its timing. A lessons challenge
// needs them: most owner-run failures were slow, or done the wrong way, not wrong at the end (a 3 min busy wait after each click, a
// password typed through the debugger instead of the node's keyboard). Pure functions over the step rows, unit-tested without a database.
//
// Only server-recorded facts: the step's kind, action, outcome, selector, duration, and what the harness itself wrote in its summary
// about the input method and a busy wait. Never the model's `reasoning`, never a typed value, never a secret (AGENTS.md: findings come
// from step facts, never from the model's words). A step's arguments are already redacted when stored; only `selector` is read from them.
import { busyWaitMs } from '../tasks/run-timing';
import type { StepFact, TrialTiming } from './suite/types';

/** The step columns this reads. `reasoning` is deliberately not one of them. */
export interface StepRow {
  seq: number;
  kind: string;
  action: string | null;
  args: unknown;
  ok: boolean;
  summary: string;
  durationMs: number | null;
  createdAt: Date;
}

/** The most steps a grader is given: a run's steps, oldest first, cut here. */
export const MAX_STEP_FACTS = 2_000;
/** The longest selector kept; a longer one is clipped. */
const MAX_SELECTOR = 300;

const INPUT_WORDS = ['os', 'mouse', 'keys', 'synthetic'] as const;

/**
 * How an action reached the page, from its step summary's note (`inputMethodNote`, `@marinoscar/hexactra-browser-agent` `act.ts`, E59.13):
 * `(input: os)`, or `(input: keys; not the node's keyboard and mouse: field_not_focused)`. Empty when the summary has no note.
 */
export function parseInputNote(summary: string): { input?: StepFact['input']; fallback?: string } {
  const m = /\(input: (os|mouse|keys|synthetic)(?:; not the node's keyboard and mouse: ([a-z_]{1,40}))?\)/.exec(summary);
  if (!m || !(INPUT_WORDS as readonly string[]).includes(m[1]!)) return {};
  return { input: m[1] as StepFact['input'], ...(m[2] ? { fallback: m[2] } : {}) };
}

/** The step facts of a run, oldest first (by `seq`), at most `MAX_STEP_FACTS`. */
export function stepFacts(rows: readonly StepRow[]): StepFact[] {
  return [...rows]
    .sort((a, b) => a.seq - b.seq)
    .slice(0, MAX_STEP_FACTS)
    .map((r) => {
      const args = r.args && typeof r.args === 'object' && !Array.isArray(r.args) ? (r.args as Record<string, unknown>) : {};
      const selector = typeof args.selector === 'string' && args.selector ? args.selector.slice(0, MAX_SELECTOR) : undefined;
      const fact: StepFact = { seq: r.seq, kind: r.kind, action: r.action, ok: r.ok, durationMs: Math.max(0, r.durationMs ?? 0), at: r.createdAt.getTime() };
      if (selector) fact.selector = selector;
      if (r.kind === 'action') Object.assign(fact, parseInputNote(r.summary));
      if (r.kind === 'note' && r.action === 'busy_wait') fact.busyWaitMs = busyWaitMs(r.summary);
      return fact;
    });
}

/** The trial's timing, from its run row and its steps: wall time from the run's start to its end, and when the first action was recorded. */
export function trialTiming(run: { startedAt: Date | null; createdAt: Date; finishedAt: Date | null }, steps: readonly StepFact[], now: Date = new Date()): TrialTiming {
  const start = (run.startedAt ?? run.createdAt).getTime();
  const end = (run.finishedAt ?? now).getTime();
  const first = steps.find((s) => s.kind === 'action');
  return { wallMs: Math.max(0, end - start), startedAt: start, firstActionAt: first ? first.at : null, finishedAt: end };
}
