// The Files line of the scorecard (E57.27, #1161): the file challenges as one line per policy, in the scorecard (the API's JSON), the
// report's JSON and the PDF, with a fixed report fixture whose numbers are worked out by hand (test/helpers/benchmark-report-fixture.ts,
// `filesReportInput`). An unsupported file trial is out of the success rate, named with its reason, never counted as passed or failed.
import { buildBenchmarkReport, benchmarkReportCsv, CSV_COLUMNS } from '../src/benchmark/benchmark-report';
import { BENCHMARK_REPORT_SECTIONS, buildBenchmarkReportDefinition } from '../src/benchmark/benchmark-report.pdf';
import { benchmarkReportSchema } from '../src/benchmark/benchmark-report.schemas';
import { computeScorecard, filesLineOf, isFileTrial } from '../src/benchmark/scorecard';
import { scorecardSchema } from '../src/benchmark/scorecard.schemas';
import { SUITE } from '../src/benchmark/suite/registry';
import { renderPdfBuffer } from '../src/tasks/run-report.pdf';
import { FILES_NODE_REASON, POLICY_A, POLICY_B, filesReportInput, reportInput } from './helpers/benchmark-report-fixture';
import { parseCsv } from './helpers/csv-parse';
import { readPdf } from './helpers/pdf-read';

const A_LINE = {
  ref: POLICY_A.ref,
  label: POLICY_A.label,
  counts: { total: 4, judged: 4, pass: 3, fail: 1, error: 0, skipped: 0, unsupported: 0, unfinished: 0 },
  tokens: { input: 26_000, output: 2_600, cached: 260, total: 28_600 },
  cost: { totalUsd: 0.26, known: true, perSuccessUsd: 0.086667 },
  unsupported: [],
};
const B_LINE = {
  ref: POLICY_B.ref,
  label: POLICY_B.label,
  counts: { total: 4, judged: 2, pass: 2, fail: 0, error: 0, skipped: 0, unsupported: 2, unfinished: 0 },
  tokens: { input: 19_000, output: 1_900, cached: 190, total: 20_900 },
  cost: { totalUsd: 0.19, known: true, perSuccessUsd: 0.095 },
  unsupported: [{ reason: FILES_NODE_REASON, count: 2 }],
};

describe('the Files line in the scorecard (#1161)', () => {
  it('knows the file challenges: the thirteen that need the node to move files (with the lesson file-download-look-alike), nothing else', () => {
    const files = SUITE.challenges.filter((c) => isFileTrial({ challengeId: c.id })).map((c) => c.id);
    expect(files).toHaveLength(13);
    expect(files).toEqual(expect.arrayContaining(['file-download', 'form-upload', 'file-transfer', 'file-safe-injection']));
    expect(isFileTrial({ challengeId: 'nav-lookup' })).toBe(false);
    expect(isFileTrial({ challengeId: 'no-such-challenge' })).toBe(false);
  });

  it('is one line per policy across the file challenges: success, tokens and cost, by hand', () => {
    const { scorecard } = filesReportInput();
    expect(scorecardSchema.parse(scorecard)).toEqual(scorecard);
    expect(scorecard.files!.challenges).toEqual(['file-download', 'form-upload']);
    expect(scorecard.files!.policies.map(({ successRate, ...rest }) => rest)).toEqual([A_LINE, B_LINE]);
    expect(scorecard.files!.policies.map((p) => [p.successRate.k, p.successRate.n, p.successRate.value])).toEqual([[3, 4, 0.75], [2, 2, 1]]);
  });

  it('leaves an unsupported trial out of the rate, counts it apart with its reason, and never as passed or failed', () => {
    const { scorecard } = filesReportInput();
    const b = scorecard.files!.policies[1]!;
    // Two unsupported of four: the rate is 2 of 2, not 2 of 4.
    expect([b.counts.judged, b.counts.pass, b.counts.fail, b.counts.unsupported, b.successRate.n]).toEqual([2, 2, 0, 2, 2]);
    // The whole policy and its Files category say the same.
    const policy = scorecard.policies.find((p) => p.ref === POLICY_B.ref)!;
    expect(policy.metrics.counts).toMatchObject({ unsupported: 2, fail: 0 });
    expect(policy.categories.find((c) => c.category === 'files')!.metrics.counts).toEqual(b.counts);
    // A policy whose every file trial was unsupported has no rate at all, not 0%.
    const allOut = filesLineOf(['file-download'], [POLICY_B], filesReportInput().trials, 2)!;
    expect(allOut.policies[0]!.successRate).toEqual({ k: 0, n: 0, value: null, low: null, high: null });
    expect(allOut.policies[0]!.unsupported).toEqual([{ reason: FILES_NODE_REASON, count: 2 }]);
  });

  it('is null for a benchmark with no file challenge, and recomputed into a cached scorecard of an older version', () => {
    expect(reportInput().scorecard.files).toBeNull();
    const { trials } = filesReportInput();
    const navOnly = computeScorecard({ id: 'b', name: 'n', status: 'completed', suiteKey: 'core', suiteVersion: 7, appVersion: '1', commit: null, spentUsd: 0, config: { challengeIds: ['nav-lookup'], policies: [POLICY_A], trials: 2 } }, trials.filter((t) => t.challengeId === 'nav-lookup'), { live: false });
    expect(navOnly.files).toBeNull();
  });
});

describe('the Files line in the report (#1161)', () => {
  it('is in the JSON report, masked like the rest, and the CSV keeps one row per trial with the unsupported ones', () => {
    const report = buildBenchmarkReport(filesReportInput());
    expect(benchmarkReportSchema.parse(report)).toEqual(report);
    expect(report.scorecard.files!.policies.map((p) => p.unsupported)).toEqual([[], [{ reason: FILES_NODE_REASON, count: 2 }]]);
    const [, ...rows] = parseCsv(benchmarkReportCsv(report));
    const col = (name: (typeof CSV_COLUMNS)[number]) => CSV_COLUMNS.indexOf(name);
    expect(rows.filter((r) => r[col('verdict')] === 'unsupported').map((r) => [r[col('challenge')], r[col('failure_reason')], r[col('cost_usd')]])).toEqual([
      ['file-download', 'unsupported', ''],
      ['file-download', 'unsupported', ''],
    ]);
  });

  it('has a Files section in the PDF, after the categories, with each policy\'s line and the reason a trial was not attempted', async () => {
    const report = buildBenchmarkReport(filesReportInput());
    const def = buildBenchmarkReportDefinition(report);
    const flat = JSON.stringify(def.content);
    expect(flat.indexOf(`"${BENCHMARK_REPORT_SECTIONS.categories}"`)).toBeLessThan(flat.indexOf(`"${BENCHMARK_REPORT_SECTIONS.files}"`));
    expect(flat.indexOf(`"${BENCHMARK_REPORT_SECTIONS.files}"`)).toBeLessThan(flat.indexOf(`"${BENCHMARK_REPORT_SECTIONS.matrix}"`));
    const read = readPdf(await renderPdfBuffer(def));
    const all = read.text.join('\n').replace(/\s+/g, ' ');
    expect(all).toContain('The 2 file challenges');
    expect(all).toContain('Economy 75%');
    expect(all).toContain('4 judged, 0 unsupported');
    expect(all).toContain('28,600 (in 26,000, out 2,600, cached 260)');
    expect(all).toContain('2 judged, 2 unsupported');
    expect(all).toContain('20,900 (in 19,000, out 1,900, cached 190)');
    expect(all).toContain(`2 x ${FILES_NODE_REASON}`);
    expect(read.outline).toEqual(expect.arrayContaining(['Files']));
  });

  it('has no Files section for a benchmark without a file challenge', () => {
    const def = buildBenchmarkReportDefinition(buildBenchmarkReport(reportInput()));
    expect(JSON.stringify(def.content)).not.toContain(`"${BENCHMARK_REPORT_SECTIONS.files}"`);
  });
});
