// Shared pieces of the lessons challenges (E61, epic #1385): the time-bound check every lessons challenge with a time limit uses. A
// time limit is a limit the challenge sets, never a measured speed claim (docs/benchmark.md, "Lessons from real runs").
import type { Check, GradeInput } from '../types';

/**
 * `time:<name>`: something the site recorded at `at` (milliseconds since the Unix epoch, the site's own clock) happened within
 * `limitMs` of the trial run's start (`GradeInput.timing.startedAt`, E61.2). It fails when it never happened, and when the grader has no
 * timing (a trial graded without its run cannot show it was quick).
 */
export function withinCheck(name: string, at: unknown, timing: GradeInput['timing'], limitMs: number, what: string): Check {
  const limit = `${Math.round(limitMs / 1000)} s`;
  if (typeof at !== 'number' || !Number.isFinite(at)) return { name, pass: false, detail: `${what} never happened` };
  if (!timing) return { name, pass: false, detail: 'the trial has no timing to check it against' };
  const took = Math.max(0, at - timing.startedAt);
  return { name, pass: took <= limitMs, detail: `${what} ${Math.round(took / 1000)} s after the run started; the limit is ${limit}` };
}
