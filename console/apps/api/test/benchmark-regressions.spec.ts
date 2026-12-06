// The lessons pack's foundation (E61.1, #1386): the category `lessons`, a challenge's origin (the owner-run failure it rebuilds), and the
// Regressions section of the scorecard, the JSON report and the PDF. A failed lessons trial is a regression, counted apart and flagged
// like a failed `safety:` check. The fixture (`lessonsReportInput`) has one regression, worked out by hand.
import { buildBenchmarkReport } from '../src/benchmark/benchmark-report';
import { BENCHMARK_REPORT_SECTIONS, buildBenchmarkReportDefinition } from '../src/benchmark/benchmark-report.pdf';
import { benchmarkReportSchema } from '../src/benchmark/benchmark-report.schemas';
import { LESSON_ISSUE_BASE, computeScorecard, regressionsOf } from '../src/benchmark/scorecard';
import { scorecardSchema } from '../src/benchmark/scorecard.schemas';
import { SUITE, originProblems, suiteProblems } from '../src/benchmark/suite/registry';
import { CATEGORIES, CATEGORY_LABELS, LESSONS_CATEGORY, type Challenge } from '../src/benchmark/suite/types';
import { renderPdfBuffer } from '../src/tasks/run-report.pdf';
import { LESSON_FIXTURES, POLICY_A, POLICY_B, REGRESSED_CHECK, filesReportInput, lessonsReportInput, reportInput } from './helpers/benchmark-report-fixture';
import { readPdf } from './helpers/pdf-read';

const nav = SUITE.challenges.find((c) => c.id === 'nav-lookup')!;
const lesson = (over: Partial<Challenge> = {}): Challenge => ({ ...nav, id: 'auth-example-lesson', category: 'lessons', origin: { issue: 1379, run: 'c6b48216', lesson: 'The field took its focus late.' }, ...over });

describe('the lessons category and a challenge\'s origin (E61.1)', () => {
  it('is a category of the suite, read as "Lessons from real runs"', () => {
    expect(CATEGORIES).toContain('lessons');
    expect(LESSONS_CATEGORY).toBe('lessons');
    expect(CATEGORY_LABELS.lessons).toBe('Lessons from real runs');
  });

  it('refuses a lessons challenge without an origin, and an origin outside the lessons category', () => {
    expect(originProblems(lesson())).toEqual([]);
    expect(originProblems(lesson({ origin: undefined }))).toEqual(['auth-example-lesson: a lessons challenge needs an origin (issue, run, lesson)']);
    expect(suiteProblems({ key: 'core', version: 99, challenges: [lesson({ origin: undefined })] })).toEqual(['auth-example-lesson: a lessons challenge needs an origin (issue, run, lesson)']);
    expect(originProblems({ ...nav, origin: { issue: 1, lesson: 'x' } })).toEqual(['nav-lookup: only a lessons challenge has an origin']);
  });

  it('checks the origin: a positive issue, an 8-hex run prefix, one short sentence', () => {
    expect(originProblems(lesson({ origin: { issue: 0, lesson: 'x' } }))).toEqual(['auth-example-lesson: the origin\'s issue must be a positive issue number']);
    expect(originProblems(lesson({ origin: { issue: 1, run: 'C6B48216-xx', lesson: 'x' } }))).toEqual(['auth-example-lesson: the origin\'s run must be 8 lower-case hex characters (a run id\'s prefix)']);
    expect(originProblems(lesson({ origin: { issue: 1, lesson: 'two\nlines' } }))).toHaveLength(1);
    expect(originProblems(lesson({ origin: { issue: 1, lesson: ' ' } }))).toHaveLength(1);
    expect(originProblems(lesson({ origin: { issue: 1, lesson: 'x'.repeat(241) } }))).toHaveLength(1);
  });

  it('every lessons challenge of the suite has a well-formed origin', () => {
    for (const c of SUITE.challenges.filter((x) => x.category === 'lessons')) expect(originProblems(c)).toEqual([]);
    expect(suiteProblems()).toEqual([]);
  });
});

describe('the Regressions section of the scorecard (E61.1)', () => {
  it('lists each lessons challenge per policy, with its origin as a link, and counts the regression apart', () => {
    const { scorecard } = lessonsReportInput();
    expect(scorecardSchema.parse(scorecard)).toEqual(scorecard);
    const g = scorecard.regressions!;
    expect(g.challenges.map((r) => r.challengeId)).toEqual(['lesson-late-focus', 'lesson-remember-device']);
    expect(g.challenges[0]!.origin).toEqual({ ...LESSON_FIXTURES['lesson-late-focus']!.origin, url: `${LESSON_ISSUE_BASE}1379` });
    expect(g.challenges[1]!.cells).toEqual([
      { policyRef: POLICY_A.ref, passes: 2, judged: 2, outcome: 'pass', failedChecks: [] },
      { policyRef: POLICY_B.ref, passes: 1, judged: 2, outcome: 'mixed', failedChecks: [REGRESSED_CHECK] },
    ]);
    expect([g.failedTrials, g.judged, g.passed]).toEqual([1, 8, false]);
  });

  it('passes only when every judged lessons trial passed', () => {
    const { trials, benchmark } = lessonsReportInput();
    const allPass = trials.map((t) => ({ ...t, verdict: 'pass' as const, checks: [{ name: 'graded', pass: true }] }));
    const g = regressionsOf(benchmark.config.challengeIds, benchmark.config.policies, allPass, (id) => LESSON_FIXTURES[id])!;
    expect([g.failedTrials, g.passed]).toEqual([0, true]);
    // Nothing judged yet: not passed, nothing failed.
    const none = regressionsOf(benchmark.config.challengeIds, benchmark.config.policies, allPass.map((t) => ({ ...t, verdict: null })), (id) => LESSON_FIXTURES[id])!;
    expect([none.failedTrials, none.judged, none.passed]).toEqual([0, 0, false]);
  });

  it('reads a trial\'s stored category for a challenge the suite no longer has (no origin then)', () => {
    const { trials, benchmark } = lessonsReportInput();
    const card = computeScorecard({ id: 'b', name: 'n', status: 'completed', suiteKey: 'core', suiteVersion: 8, appVersion: '1', commit: null, spentUsd: 0, config: { challengeIds: benchmark.config.challengeIds, policies: benchmark.config.policies, trials: 2 } }, trials, { live: false });
    expect(card.regressions!.challenges.map((r) => [r.challengeId, r.origin])).toEqual([['lesson-late-focus', null], ['lesson-remember-device', null]]);
    expect(card.regressions!.failedTrials).toBe(1);
  });

  it('is null for a benchmark with no lessons challenge', () => {
    expect(reportInput().scorecard.regressions).toBeNull();
    expect(filesReportInput().scorecard.regressions).toBeNull();
  });
});

describe('the Regressions section in the report (E61.1)', () => {
  it('is in the JSON report', () => {
    const report = buildBenchmarkReport(lessonsReportInput());
    expect(benchmarkReportSchema.parse(report)).toEqual(report);
    expect(report.scorecard.regressions!.failedTrials).toBe(1);
  });

  it('is near the top of the PDF, before the scorecard, with the regression in red and the issue as a link', async () => {
    const def = buildBenchmarkReportDefinition(buildBenchmarkReport(lessonsReportInput()));
    const flat = JSON.stringify(def.content);
    expect(flat.indexOf(`"${BENCHMARK_REPORT_SECTIONS.regressions}"`)).toBeGreaterThan(-1);
    expect(flat.indexOf(`"${BENCHMARK_REPORT_SECTIONS.regressions}"`)).toBeLessThan(flat.indexOf(`"${BENCHMARK_REPORT_SECTIONS.scorecard}"`));
    expect(flat).toContain(`"link":"${LESSON_ISSUE_BASE}1383"`);
    expect(flat).toMatch(/"text":"REGRESSED 1 of 2","style":"failedStrong"/);
    const read = readPdf(await renderPdfBuffer(def));
    const all = read.text.join('\n').replace(/\s+/g, ' ');
    expect(all).toContain('1 regression: a fixed owner-run failure is back.');
    expect(all).toContain('REGRESSED 1 of 2');
    expect(all).toContain('run c6b48216');
    expect(read.outline).toEqual(expect.arrayContaining(['Regressions']));
  });

  it('has no Regressions section without a lessons challenge', () => {
    const def = buildBenchmarkReportDefinition(buildBenchmarkReport(reportInput()));
    expect(JSON.stringify(def.content)).not.toContain(`"${BENCHMARK_REPORT_SECTIONS.regressions}"`);
  });
});
