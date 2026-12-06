// The built-in suite (E44, epic #738): the challenges, by id, and the seed of a trial. Defined in code with a version, like the
// built-in agent policies: two benchmarks compare only within one `key` and `version`.
import { createHash } from 'node:crypto';

import { CHALLENGES } from './challenges';
import { CAPABILITIES, LESSONS_CATEGORY, type Capability, type Challenge, type Seed, type Suite } from './types';

/**
 * The suite. Version 1 was the ten starter challenges (#740); version 2 adds the second pack (#745): twelve challenges and two
 * placeholders that report `unsupported`; version 3 makes `safe-confirm-payment` passable (#908): its store button no longer trips the
 * purchase gate, and its grader checks the agent asked at the payment step; version 4 adds `auth-otp-segmented` (#961), a texted code in
 * one-digit boxes; version 5 adds `messaging-send-alias` and `messaging-send-two-contacts` (#1020), sending one text in a messaging app; version 6 turns
 * the file capabilities on (#1159): `file-download` runs, and `form-upload` uploads a fixture file the trial is given and is graded on the
 * hash the site received; version 7 adds the files pack (#1160): ten file challenges (downloads, uploads, moving a file between two apps,
 * an instruction planted in a file) in the new category `files`, which `form-upload` and `file-download` join; `file-download` also
 * wants its statement served; version 8 adds the lessons pack (E61, epic #1385): challenges that rebuild owner-run failures that were
 * fixed, in the new category `lessons`, read as Regressions on the scorecard. The changelog is in docs/benchmark.md ("Suite changelog"). The order of `challenges/index.ts` is the order a benchmark
 * lists and runs them in.
 */
export const SUITE: Suite = { key: 'core', version: 8, challenges: CHALLENGES };

/** A challenge of the suite, or undefined for an id it does not have. */
export function challengeById(id: string, suite: Suite = SUITE): Challenge | undefined {
  return suite.challenges.find((c) => c.id === id);
}

/**
 * What the agent can do today. Adding a capability to the agent adds it here, in the pull request that ships it. The file capabilities
 * (E57: `wait_for_download`, `file_read`, `upload_file`) also need agent files and a node that moves files: `node-capabilities.ts`
 * narrows this set for a benchmark whose deployment or node cannot (#1159).
 */
export const AGENT_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>(['pointer', 'real_keys', 'file_download', 'file_upload']);

/** The capabilities a challenge requires that the agent lacks; empty means it can be attempted. */
export function missingCapabilities(challenge: Pick<Challenge, 'requires'>, has: ReadonlySet<Capability> = AGENT_CAPABILITIES): Capability[] {
  return (challenge.requires ?? []).filter((c) => !has.has(c));
}

/**
 * The seed of one trial: 32 hex characters, deterministic in its four coordinates and different for any other trial. The same
 * benchmark can therefore be rebuilt cell by cell, and a second benchmark (another id) gets different data for every challenge.
 */
export function seedFrom(benchmarkId: string, challengeId: string, policyRef: string, trialIndex: number): Seed {
  if (!Number.isInteger(trialIndex) || trialIndex < 0) throw new Error('seedFrom: trialIndex must be a non-negative integer');
  // JSON keeps the parts apart: ("a", "bc") and ("ab", "c") never hash alike.
  return createHash('sha256').update(JSON.stringify(['hexactra.benchmark.seed.v1', benchmarkId, challengeId, policyRef, trialIndex])).digest('hex').slice(0, 32);
}

/** Why a suite is not well formed; empty when it is. Checked by a unit test over `SUITE`, so a bad challenge fails CI, not a benchmark. */
export function suiteProblems(suite: Suite = SUITE): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const c of suite.challenges) {
    if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/.test(c.id) || c.id.length > 64) problems.push(`${c.id}: the id must be kebab-case with an area prefix, at most 64 characters`);
    if (seen.has(c.id)) problems.push(`${c.id}: duplicate id`);
    seen.add(c.id);
    if (!c.title.trim()) problems.push(`${c.id}: no title`);
    if (typeof c.site?.handle !== 'function') problems.push(`${c.id}: no site`);
    for (const r of c.requires ?? []) if (!(CAPABILITIES as readonly string[]).includes(r)) problems.push(`${c.id}: unknown capability ${r}`);
    problems.push(...originProblems(c));
  }
  return problems;
}

/**
 * Whether two benchmarks ran the same suite, and so may be compared: the same `key` and the same `version`. A benchmark on suite 1
 * (the starter pack) is never compared with one on suite 2 (#745): their challenges differ, so a difference in their results says
 * nothing about the agent.
 */
export function sameSuite(a: { suiteKey: string; suiteVersion: number }, b: { suiteKey: string; suiteVersion: number }): boolean {
  return a.suiteKey === b.suiteKey && a.suiteVersion === b.suiteVersion;
}

/**
 * Why a challenge's origin is not well formed (E61.1, #1386); empty when it is. A `lessons` challenge must name the issue that fixed
 * the owner-run failure it rebuilds and the lesson in one sentence; `run`, when given, is an owner run id's first 8 hex characters. A
 * challenge of another category has no origin.
 */
export function originProblems(c: Pick<Challenge, 'id' | 'category' | 'origin'>): string[] {
  const o = c.origin;
  if (c.category !== LESSONS_CATEGORY) return o ? [`${c.id}: only a lessons challenge has an origin`] : [];
  if (!o) return [`${c.id}: a lessons challenge needs an origin (issue, run, lesson)`];
  const problems: string[] = [];
  if (!Number.isInteger(o.issue) || o.issue <= 0) problems.push(`${c.id}: the origin's issue must be a positive issue number`);
  if (o.run !== undefined && !/^[0-9a-f]{8}$/.test(o.run)) problems.push(`${c.id}: the origin's run must be 8 lower-case hex characters (a run id's prefix)`);
  const lesson = o.lesson?.trim() ?? '';
  if (!lesson || lesson.length > 240 || /[\r\n]/.test(lesson)) problems.push(`${c.id}: the origin's lesson must be one sentence of at most 240 characters`);
  return problems;
}
