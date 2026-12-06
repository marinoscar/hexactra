// `hexactra deploy update --lessons` (E61.8, #1393; epic E61 #1385): right after a deploy, the lessons pack (the owner-run failures that
// were fixed) runs on the owner's node under the default agent policy, and one line says whether every lesson still passes.
//
// `deploy update` is the platform's command (`@marinoscar/platform-cli`): this app cannot add a flag to it, so the entry point
// (`cli.ts`) takes `--lessons` off the command line, lets the deploy run as it always does, and runs the lessons only after the deploy
// succeeded. Without the flag it prints one line offering it. Nothing here ever changes the deploy's exit code: no node online, an old
// node, no login, a refused request or a failed benchmark is a line, never a failed deploy ("Simple by default": one flag, no setting).
import type { ApiClient } from '@marinoscar/platform-cli/api-client';

import { ENDED, int, usd, type BenchmarkView, type ScorecardView, type SuiteView } from './benchmarks.js';
import type { FleetHost } from './fleet.js';
import type { PolicyView } from './policies.js';

/** The flag `deploy update` gets from this app. */
export const LESSONS_FLAG = '--lessons';
/** The suite category of the lessons challenges. */
export const LESSONS_CATEGORY = 'lessons';
/** One attempt per lesson: a quick check after a deploy, not a measurement. */
export const LESSONS_TRIALS = 1;
/** The policy used when the owner has no default of their own. */
export const FALLBACK_POLICY = 'builtin:balanced';

/**
 * `deploy update … --lessons`: the command line without the flag, and whether it was there. Only `deploy update` takes it; on any other
 * command the line is left alone (its own parser reports an unknown flag, as before).
 */
export function takeLessonsFlag(argv: readonly string[]): { argv: string[]; lessons: boolean; deployUpdate: boolean } {
  const deployUpdate = argv[0] === 'deploy' && argv[1] === 'update';
  if (!deployUpdate) return { argv: [...argv], lessons: false, deployUpdate };
  const rest = argv.filter((a) => a !== LESSONS_FLAG);
  return { argv: rest, lessons: rest.length !== argv.length, deployUpdate };
}

/** The line `deploy update` prints without `--lessons`. */
export const LESSONS_OFFER = `Lessons: not run. Check that no fixed owner-run failure came back: hexactra deploy update ${LESSONS_FLAG} next time, or hexactra benchmarks run --category ${LESSONS_CATEGORY} --policy <default> --wait`;

/** The node the lessons run on: an online, undrained node, one that types with its own keyboard first (unattended, on its own desktop). */
export function pickNode(hosts: readonly FleetHost[]): { host: FleetHost } | { skip: string } {
  const online = hosts.filter((h) => h.online && !h.draining);
  if (online.length === 0) return { skip: 'no node online' };
  const current = online.filter((h) => h.node?.status !== 'outdated');
  if (current.length === 0) return { skip: `node update pending (${online.map((h) => h.name).join(', ')}: older than this console needs; hexactra agent update)` };
  const own = current.find((h) => h.mode === 'unattended' && h.desktop);
  return { host: own ?? current[0]! };
}

/** The owner's default agent policy, or the built-in balanced one. */
export function pickPolicy(policies: readonly PolicyView[]): { ref: string; name: string } {
  const d = policies.find((p) => p.isDefault);
  return d ? { ref: d.id, name: d.name } : { ref: FALLBACK_POLICY, name: 'Balanced (built-in)' };
}

/**
 * The one line: `Lessons: 9/9 passed`, or `Lessons: 8/9 — auth-remember-device failed (remember-ticked-at-submit; #1383)`. A lesson
 * passes when every trial judged passed; one never judged (unsupported, an error) is "not judged", and does not count as passed.
 */
export function lessonsLine(s: Pick<ScorecardView, 'regressions'>): string {
  const rows = s.regressions?.challenges ?? [];
  if (rows.length === 0) return 'Lessons: no lessons challenge was judged';
  const failed: string[] = [];
  let passed = 0;
  for (const row of rows) {
    const judged = row.cells.reduce((n, c) => n + c.judged, 0);
    const passes = row.cells.reduce((n, c) => n + c.passes, 0);
    if (judged > 0 && passes === judged) {
      passed += 1;
      continue;
    }
    const checks = judged === 0 ? '' : [...new Set(row.cells.flatMap((c) => c.failedChecks))].join(', ');
    const why = [checks, row.origin ? `#${row.origin.issue}` : ''].filter(Boolean).join('; ');
    failed.push(`${row.challengeId} ${judged === 0 ? 'not judged' : 'failed'}${why ? ` (${why})` : ''}`);
  }
  return failed.length === 0 ? `Lessons: ${passed}/${rows.length} passed` : `Lessons: ${passed}/${rows.length} — ${failed.join('; ')}`;
}

/** The cost line: the scorecard's own estimate, never a price claim. */
export function costLine(s: Pick<ScorecardView, 'totals'>): string {
  const t = s.totals;
  return `  cost: ${usd(t.costUsd, t.costKnown)} estimated from the run's tokens (in ${int(t.inputTokens)} / out ${int(t.outputTokens)} / cached ${int(t.cachedInputTokens)})`;
}

export interface LessonsDeps {
  api: ApiClient;
  /** The console's web address, for the scorecard link; null when unknown. */
  webUrl: string | null;
  pollMs: number;
  log: (line: string) => void;
}

/**
 * Runs the lessons pack after a deploy and prints its line (and the scorecard link and cost). Never throws: whatever goes wrong is a
 * `Lessons: skipped — …` line. Returns what happened, for the tests.
 */
export async function runLessonsAfterDeploy(d: LessonsDeps): Promise<'passed' | 'regressed' | 'skipped'> {
  try {
    const [hosts, policies, suite] = await Promise.all([d.api.get<FleetHost[]>('/fleet/hosts'), d.api.get<PolicyView[]>('/agent-policies'), d.api.get<SuiteView>('/benchmarks/suite')]);
    const challengeIds = suite.challenges.filter((c) => c.category === LESSONS_CATEGORY).map((c) => c.id);
    if (challengeIds.length === 0) {
      d.log('Lessons: skipped — this console has no lessons challenge yet');
      return 'skipped';
    }
    const node = pickNode(hosts);
    if ('skip' in node) {
      d.log(`Lessons: skipped — ${node.skip}`);
      return 'skipped';
    }
    const policy = pickPolicy(policies);
    d.log(`Lessons: running ${challengeIds.length} on ${node.host.name} under ${policy.name}…`);
    const started = await d.api.post<BenchmarkView>('/benchmarks', {
      name: `Lessons after deploy`,
      policies: [{ ref: policy.ref }],
      challengeIds,
      trials: LESSONS_TRIALS,
      hostId: node.host.id,
    });
    let b = started;
    while (!ENDED.has(b.status)) {
      await new Promise((r) => setTimeout(r, d.pollMs));
      b = await d.api.get<BenchmarkView>(`/benchmarks/${encodeURIComponent(started.id)}`);
    }
    const scorecard = await d.api.get<ScorecardView>(`/benchmarks/${encodeURIComponent(b.id)}/scorecard`);
    const line = b.status === 'completed' ? lessonsLine(scorecard) : `Lessons: the benchmark ${b.status} — ${lessonsLine(scorecard).replace(/^Lessons: /, '')}`;
    d.log(line);
    d.log(costLine(scorecard));
    d.log(`  scorecard: ${d.webUrl ? `${d.webUrl}/admin/settings/benchmarks/${b.id}` : `hexactra benchmarks show ${b.id.slice(0, 8)}`}`);
    return b.status === 'completed' && scorecard.regressions?.passed === true && /^Lessons: (\d+)\/\1 passed$/.test(line) ? 'passed' : 'regressed';
  } catch (e) {
    d.log(`Lessons: skipped — ${e instanceof Error ? e.message : String(e)}`);
    return 'skipped';
  }
}
