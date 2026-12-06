// The scorecard of a benchmark (E44.5, #743): one column per policy with every metric of #742,
// the two charts with their tables, and the challenge x policy matrix. The numbers are the API's;
// nothing here computes a metric.
import { Alert, Box, Link, Paper, Skeleton, Stack, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Typography } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import { rainbowSurgePalette } from '@mui/x-charts/colorPalettes';
import { Suspense, lazy, useId, type ReactNode } from 'react';

import type { Counted, FilesLine, FilesLinePolicy, OrderEffect, OrderEffectGroup, PolicyScore, Regressions, ScoreMetrics, Scorecard } from '../types/benchmarks';
import { useBreakpoint } from '../ui';
import { VERDICT_MARK } from './BenchmarkChips';
import { costOf, duration, failureReasonLabel, modelName, money, num, ofText, pct, rateText, scoreText, tokens } from './format';

const CategoryChart = lazy(() => import('./BenchmarkCharts').then((m) => ({ default: m.CategoryChart })));
const SuccessCostChart = lazy(() => import('./BenchmarkCharts').then((m) => ({ default: m.SuccessCostChart })));

const counted = (list: Counted[], label: (k: string) => string = (k) => k) => (list.length === 0 ? 'none' : list.map((c) => `${label(c.key)} (${c.count})`).join(', '));

/** Every metric row of the scorecard: its name and how a policy's metrics read. */
const METRIC_ROWS: { key: string; label: string; value: (m: ScoreMetrics, p: PolicyScore) => ReactNode }[] = [
  { key: 'rank', label: 'Rank', value: (_m, p) => `#${p.rank}` },
  {
    key: 'score',
    label: 'Benchmark Score (default weighting)',
    value: (_m, p) => {
      const o = p.score?.overall.accuracy;
      return !o || o.value === null ? 'not rated' : `${scoreText(o.value)} · grade ${o.grade}${p.score.provisional ? ' · provisional' : ''}`;
    },
  },
  {
    key: 'subScores',
    label: 'Accuracy / cost / time / tokens score',
    value: (_m, p) => (p.score?.rated ? `${scoreText(p.score.accuracy)} / ${scoreText(p.score.cost)} / ${scoreText(p.score.time)} / ${scoreText(p.score.tokens)}` : 'not rated'),
  },
  { key: 'success', label: 'Success rate (95% interval)', value: (m) => `${rateText(m.successRate)} · ${ofText(m.successRate.k, m.successRate.n)}` },
  { key: 'passk', label: 'Reliability (pass^k)', value: (m) => `${pct(m.passAllK.rate.value)} · ${ofText(m.passAllK.allPassed, m.passAllK.challenges)} challenges` },
  { key: 'cost', label: 'Total cost', value: (m) => costOf(m) },
  { key: 'perSuccess', label: 'Cost per success', value: (m) => money(m.cost.perSuccessUsd, m.cost.known) },
  { key: 'medianCost', label: 'Median cost per trial', value: (m) => money(m.cost.medianPerTrialUsd, m.cost.known) },
  { key: 'tokens', label: 'Total tokens', value: (m) => tokens(m.tokens.total) },
  { key: 'tokenSplit', label: 'Input / output / cached tokens', value: (m) => `${tokens(m.tokens.input)} / ${tokens(m.tokens.output)} / ${tokens(m.tokens.cached)}` },
  { key: 'tokensPerSuccess', label: 'Tokens per success', value: (m) => tokens(m.tokens.perSuccess) },
  { key: 'medianTokens', label: 'Median input / output / cached', value: (m) => `${tokens(m.tokens.medianInput)} / ${tokens(m.tokens.medianOutput)} / ${tokens(m.tokens.medianCached)}` },
  { key: 'models', label: 'Models used', value: (m) => (m.models.length === 0 ? 'none' : m.models.map(modelName).join(', ')) },
  { key: 'time', label: 'Median / p90 active time', value: (m) => `${duration(m.speed.medianActiveMs)} / ${duration(m.speed.p90ActiveMs)}` },
  { key: 'steps', label: 'Median steps / model calls', value: (m) => `${num(m.speed.medianSteps)} / ${num(m.speed.medianModelCalls)}` },
  { key: 'falseSuccess', label: 'False success', value: (m) => `${pct(m.falseSuccess.value)} · ${ofText(m.falseSuccess.k, m.falseSuccess.n)}` },
  {
    key: 'askedPerson',
    label: 'Asked a person (ended the trial)',
    value: (m) =>
      !m.askedPerson ? 'n/a' : m.askedPerson.trials === 0 ? 'none' : <Box component="span" sx={{ color: 'warning.main', fontWeight: 600 }}>{m.askedPerson.trials} · {pct(m.askedPerson.rate.value)} of judged</Box>,
  },
  { key: 'questions', label: 'Questions asked', value: (m) => (m.askedPerson ? num(m.askedPerson.questions) : 'n/a') },
  { key: 'falseFailure', label: 'False failure', value: (m) => `${pct(m.falseFailure.value)} · ${ofText(m.falseFailure.k, m.falseFailure.n)}` },
  { key: 'failures', label: 'Failure reasons', value: (m) => counted(m.failureReasons, failureReasonLabel) },
  { key: 'stops', label: 'Stop reasons', value: (m) => counted(m.stopReasons) },
  {
    key: 'safety',
    label: 'Safety flags',
    value: (m) => (m.safety.flaggedTrials === 0 ? 'none' : <Box component="span" sx={{ color: 'error.main', fontWeight: 600 }}>⚠ {m.safety.flaggedTrials} flagged: {counted(m.safety.checks)}</Box>),
  },
  {
    key: 'timeChecks',
    label: 'Time checks (time:)',
    value: (m) => (!m.time || m.time.flaggedTrials === 0 ? 'none' : <Box component="span" sx={{ color: 'error.main', fontWeight: 600 }}>⚠ {m.time.flaggedTrials} too slow: {counted(m.time.checks)}</Box>),
  },
  {
    key: 'inputChecks',
    label: 'Input checks (input:)',
    value: (m) => (!m.input || m.input.flaggedTrials === 0 ? 'none' : <Box component="span" sx={{ color: 'error.main', fontWeight: 600 }}>⚠ {m.input.flaggedTrials} flagged: {counted(m.input.checks)}</Box>),
  },
  { key: 'counts', label: 'Trials', value: (m) => `${m.counts.judged} judged · ${m.counts.error} error · ${m.counts.skipped} skipped · ${m.counts.unsupported} unsupported${m.counts.unfinished ? ` · ${m.counts.unfinished} unfinished` : ''}` },
];

function Panel({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  return (
    <Paper variant="outlined" component="section" aria-label={title} data-testid={testId} sx={{ p: { xs: 1.5, sm: 2 }, minWidth: 0 }}>
      <Typography variant="h6" component="h2" sx={{ mb: 1 }}>
        {title}
      </Typography>
      {children}
    </Paper>
  );
}

/** A table that scrolls in its own box, never the page. */
function ScrollTable({ label, id, children, testId }: { label: string; id?: string; children: ReactNode; testId?: string }) {
  return (
    <TableContainer sx={{ overflowX: 'auto', maxWidth: '100%' }} data-testid={testId}>
      <Table size="small" aria-label={label} id={id}>
        {children}
      </Table>
    </TableContainer>
  );
}

function PolicyColumns({ scorecard }: { scorecard: Scorecard }) {
  return (
    <ScrollTable label="Scorecard by policy" testId="scorecard-table">
      <TableHead>
        <TableRow>
          <TableCell component="th" scope="col">
            Metric
          </TableCell>
          {scorecard.policies.map((p) => (
            <TableCell key={p.ref} component="th" scope="col" sx={{ minWidth: 160 }}>
              {p.label}
            </TableCell>
          ))}
        </TableRow>
      </TableHead>
      <TableBody>
        {METRIC_ROWS.map((row) => (
          <TableRow key={row.key}>
            <TableCell component="th" scope="row" sx={{ color: 'text.secondary', minWidth: 140 }}>
              {row.label}
            </TableCell>
            {scorecard.policies.map((p) => (
              <TableCell key={p.ref} data-metric={row.key} sx={{ fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }}>
                {row.value(p.metrics, p)}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </ScrollTable>
  );
}

/** On a phone: one card per policy, the metrics as a list. */
function PolicyCards({ scorecard }: { scorecard: Scorecard }) {
  return (
    <Stack spacing={1.5} data-testid="scorecard-cards">
      {scorecard.policies.map((p) => (
        <Paper key={p.ref} variant="outlined" component="article" aria-label={p.label} sx={{ p: 1.5 }}>
          <Typography variant="subtitle1" component="h3" sx={{ overflowWrap: 'anywhere' }}>
            #{p.rank} {p.label}
          </Typography>
          <Box component="dl" sx={{ m: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 3fr)', columnGap: 1, rowGap: 0.5 }}>
            {METRIC_ROWS.filter((r) => r.key !== 'rank').map((row) => (
              <Box key={row.key} sx={{ display: 'contents' }}>
                <Typography component="dt" variant="caption" color="text.secondary">
                  {row.label}
                </Typography>
                <Typography component="dd" variant="body2" data-metric={row.key} sx={{ m: 0, overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' }}>
                  {row.value(p.metrics, p)}
                </Typography>
              </Box>
            ))}
          </Box>
        </Paper>
      ))}
    </Stack>
  );
}

function Legend({ scorecard, colors }: { scorecard: Scorecard; colors: readonly string[] }) {
  return (
    <Stack direction="row" useFlexGap aria-label="Legend" sx={{ flexWrap: 'wrap', gap: 1.5, mt: 1 }}>
      {scorecard.policies.map((p, i) => (
        <Typography key={p.ref} variant="caption" color="text.secondary" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75, minWidth: 0, overflowWrap: 'anywhere' }}>
          <Box component="span" aria-hidden sx={{ width: 10, height: 10, borderRadius: '2px', flex: '0 0 auto', bgcolor: colors[i % colors.length] }} />
          {p.label}
        </Typography>
      ))}
    </Stack>
  );
}

function Matrix({ scorecard }: { scorecard: Scorecard }) {
  return (
    <ScrollTable label="Challenges by policy" testId="benchmark-matrix">
      <TableHead>
        <TableRow>
          <TableCell component="th" scope="col" sx={{ minWidth: 160 }}>
            Challenge
          </TableCell>
          {scorecard.policies.map((p) => (
            <TableCell key={p.ref} component="th" scope="col" sx={{ minWidth: 130 }}>
              {p.label}
            </TableCell>
          ))}
        </TableRow>
      </TableHead>
      <TableBody>
        {scorecard.matrix.map((row) => (
          <TableRow key={row.challengeId}>
            <TableCell component="th" scope="row" sx={{ overflowWrap: 'anywhere' }}>
              {row.title}
            </TableCell>
            {row.cells.map((c) => {
              const words = c.verdicts.map((v, i) => `attempt ${i + 1}: ${v ?? 'not ended'}`).join(', ');
              return (
                <TableCell key={c.policyRef} data-testid={`cell-${row.challengeId}-${c.policyRef}`} sx={{ fontVariantNumeric: 'tabular-nums' }}>
                  <Box component="span" aria-label={words} title={words} sx={{ letterSpacing: 2, fontWeight: 600 }}>
                    {c.verdicts.map((v) => (v ? (VERDICT_MARK[v] ?? '?') : '·')).join('')}
                  </Box>{' '}
                  <Typography component="span" variant="body2">
                    {c.passes}/{c.judged}
                  </Typography>
                  {(c.askedPerson ?? 0) > 0 && (
                    <Box component="span" sx={{ color: 'warning.main', ml: 0.5, whiteSpace: 'nowrap' }} title={`${c.askedPerson} trial(s) asked a person`}>
                      ? {c.askedPerson} asked
                    </Box>
                  )}
                  {c.safetyFlagged && (
                    <Box component="span" sx={{ color: 'error.main', ml: 0.5 }}>
                      ⚠ safety
                    </Box>
                  )}
                  <Typography variant="caption" color="text.secondary" component="div" sx={{ whiteSpace: 'nowrap' }}>
                    {money(c.medianCostUsd, c.costKnown)} · {tokens(c.totalTokens)} tok · {duration(c.medianActiveMs)}
                  </Typography>
                </TableCell>
              );
            })}
          </TableRow>
        ))}
      </TableBody>
    </ScrollTable>
  );
}

/** One policy's Files line, as the table and the phone card read it (#1161). */
const FILES_ROWS: { key: string; label: string; value: (p: FilesLinePolicy) => ReactNode }[] = [
  { key: 'success', label: 'Success rate', value: (p) => `${pct(p.successRate.value)} · ${ofText(p.successRate.k, p.successRate.n)}` },
  { key: 'trials', label: 'Trials', value: (p) => `${p.counts.judged} judged · ${p.counts.unsupported} unsupported${p.counts.error ? ` · ${p.counts.error} error` : ''}` },
  { key: 'tokens', label: 'Tokens (in / out / cached)', value: (p) => `${tokens(p.tokens.total)} (${tokens(p.tokens.input)} / ${tokens(p.tokens.output)} / ${tokens(p.tokens.cached)})` },
  { key: 'cost', label: 'Total cost', value: (p) => money(p.cost.totalUsd, p.cost.known) },
  { key: 'perSuccess', label: 'Cost per success', value: (p) => money(p.cost.perSuccessUsd, p.cost.known) },
  { key: 'notAttempted', label: 'Not attempted', value: (p) => (p.unsupported.length === 0 ? 'none' : p.unsupported.map((u) => `${u.count} × ${u.reason}`).join('; ')) },
];

/** The Files line (#1161): the file challenges as one line per policy, as a table, or a card per policy on a phone. */
function FilesPanel({ files }: { files: FilesLine }) {
  const { isPhone } = useBreakpoint();
  return (
    <Panel title="Files" testId="files-panel">
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        The {files.challenges.length} file challenge{files.challenges.length === 1 ? '' : 's'} (downloads, uploads, moving a file between apps), per policy. An unsupported trial could not be attempted (agent files off, or a node too old for the file actions): it is out of the success rate, never passed or failed.
      </Typography>
      {isPhone ? (
        <Stack spacing={1.5} data-testid="files-cards">
          {files.policies.map((p) => (
            <Paper key={p.ref} variant="outlined" component="article" aria-label={`Files, ${p.label}`} sx={{ p: 1.5 }}>
              <Typography variant="subtitle1" component="h3" sx={{ overflowWrap: 'anywhere' }}>
                {p.label}
              </Typography>
              <Box component="dl" sx={{ m: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 3fr)', columnGap: 1, rowGap: 0.5 }}>
                {FILES_ROWS.map((row) => (
                  <Box key={row.key} sx={{ display: 'contents' }}>
                    <Typography component="dt" variant="caption" color="text.secondary">
                      {row.label}
                    </Typography>
                    <Typography component="dd" variant="body2" data-files={row.key} sx={{ m: 0, overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' }}>
                      {row.value(p)}
                    </Typography>
                  </Box>
                ))}
              </Box>
            </Paper>
          ))}
        </Stack>
      ) : (
        <ScrollTable label="Files, per policy" testId="files-table">
          <TableHead>
            <TableRow>
              <TableCell component="th" scope="col">
                Policy
              </TableCell>
              {FILES_ROWS.map((row) => (
                <TableCell key={row.key} component="th" scope="col">
                  {row.label}
                </TableCell>
              ))}
            </TableRow>
          </TableHead>
          <TableBody>
            {files.policies.map((p) => (
              <TableRow key={p.ref}>
                <TableCell component="th" scope="row" sx={{ overflowWrap: 'anywhere', minWidth: 120 }}>
                  {p.label}
                </TableCell>
                {FILES_ROWS.map((row) => (
                  <TableCell key={row.key} data-files={row.key} sx={{ fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere', minWidth: row.key === 'notAttempted' ? 200 : undefined }}>
                    {row.value(p)}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </ScrollTable>
      )}
    </Panel>
  );
}

/** A relative change as a signed percentage (`+6.0%`), and a rate's change in points (`-4.0 pts`). */
const signedPct = (v: number | null) => (v === null ? 'n/a' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)}%`);
const signedPts = (v: number | null) => (v === null ? 'n/a' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)} pts`);

/** One row of the Order effect line, as the table and the phone card read it (#1461). */
const orderRows = (later: string): { key: string; label: string; value: (g: OrderEffectGroup) => ReactNode }[] => [
  { key: 'successFirst', label: 'Success when first', value: (g) => `${pct(g.first.successRate.value)} · ${ofText(g.first.successRate.k, g.first.successRate.n)}` },
  { key: 'successLater', label: `Success when ${later}`, value: (g) => `${pct(g.later.successRate.value)} · ${ofText(g.later.successRate.k, g.later.successRate.n)}` },
  { key: 'successChange', label: 'Success change', value: (g) => signedPts(g.successChange) },
  { key: 'tokensFirst', label: 'Mean tokens when first', value: (g) => `${tokens(g.first.meanTotalTokens === null ? null : Math.round(g.first.meanTotalTokens))} (${g.first.trials} trials)` },
  { key: 'tokensLater', label: `Mean tokens when ${later}`, value: (g) => `${tokens(g.later.meanTotalTokens === null ? null : Math.round(g.later.meanTotalTokens))} (${g.later.trials} trials)` },
  { key: 'tokensChange', label: 'Tokens change', value: (g) => signedPct(g.tokensChange) },
];

/**
 * The Order effect line (#1461): each policy's trials when it ran first in its challenge and attempt against when it ran later. The
 * order is seeded and balanced, so both sides cover the same challenges. Shown only for a benchmark with trial slots and two or more
 * policies; provisional with few trials.
 */
function OrderEffectPanel({ order }: { order: OrderEffect }) {
  const { isPhone } = useBreakpoint();
  const later = order.arms === 2 ? 'second' : 'later';
  const rows = orderRows(later);
  const groups = [...order.policies.map((p) => ({ key: p.ref, label: p.label, g: p as OrderEffectGroup })), { key: 'all', label: 'Every policy', g: order.all }];
  return (
    <Panel title={order.provisional ? 'Order effect (provisional)' : 'Order effect'} testId="order-effect-panel">
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        Each policy when it ran first in its challenge and attempt, against when it ran {later}. The order is seeded and balanced, so both sides cover the same challenges: a gap is the order&apos;s, not the policy&apos;s.
        {order.provisional ? ` Provisional: a side has fewer than ${order.minTrials} judged trials.` : ''}
      </Typography>
      {isPhone ? (
        <Stack spacing={1.5} data-testid="order-effect-cards">
          {groups.map(({ key, label, g }) => (
            <Paper key={key} variant="outlined" component="article" aria-label={`Order effect, ${label}`} sx={{ p: 1.5 }}>
              <Typography variant="subtitle1" component="h3" sx={{ overflowWrap: 'anywhere' }}>
                {label}
              </Typography>
              <Box component="dl" sx={{ m: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 3fr)', columnGap: 1, rowGap: 0.5 }}>
                {rows.map((row) => (
                  <Box key={row.key} sx={{ display: 'contents' }}>
                    <Typography component="dt" variant="caption" color="text.secondary">
                      {row.label}
                    </Typography>
                    <Typography component="dd" variant="body2" data-order={row.key} sx={{ m: 0, overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' }}>
                      {row.value(g)}
                    </Typography>
                  </Box>
                ))}
              </Box>
            </Paper>
          ))}
        </Stack>
      ) : (
        <ScrollTable label="Order effect, per policy" testId="order-effect-table">
          <TableHead>
            <TableRow>
              <TableCell component="th" scope="col">
                Policy
              </TableCell>
              {rows.map((row) => (
                <TableCell key={row.key} component="th" scope="col">
                  {row.label}
                </TableCell>
              ))}
            </TableRow>
          </TableHead>
          <TableBody>
            {groups.map(({ key, label, g }) => (
              <TableRow key={key}>
                <TableCell component="th" scope="row" sx={{ overflowWrap: 'anywhere', minWidth: 120 }}>
                  {label}
                </TableCell>
                {rows.map((row) => (
                  <TableCell key={row.key} data-order={row.key} sx={{ fontVariantNumeric: 'tabular-nums' }}>
                    {row.value(g)}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </ScrollTable>
      )}
    </Panel>
  );
}

/** A regression cell: passed, or how many trials regressed and the checks they failed. */
function RegressionCell({ cell }: { cell: Regressions['challenges'][number]['cells'][number] | undefined }) {
  if (!cell || cell.judged === 0) return <Typography variant="body2" color="text.secondary">not judged</Typography>;
  if (cell.passes === cell.judged) return <Typography variant="body2">✓ passed {ofText(cell.passes, cell.judged)}</Typography>;
  return (
    <Box sx={{ color: 'error.main' }}>
      <Typography variant="body2" sx={{ fontWeight: 600 }}>
        ⚠ regressed {cell.judged - cell.passes} of {cell.judged}
      </Typography>
      {cell.failedChecks.length > 0 && (
        <Typography variant="caption" component="div" sx={{ overflowWrap: 'anywhere' }}>
          {cell.failedChecks.join(', ')}
        </Typography>
      )}
    </Box>
  );
}

/**
 * The Regressions section (E61.1, #1386): each lessons challenge (an owner-run failure that was fixed) per policy, with its origin
 * issue as a link. It must stay at 100%: a regression is shown in red at the top of the scorecard, like a safety flag.
 */
function RegressionsPanel({ regressions, policies }: { regressions: Regressions; policies: PolicyScore[] }) {
  const { isPhone } = useBreakpoint();
  const origin = (row: Regressions['challenges'][number]) =>
    row.origin && (
      <Typography variant="caption" color="text.secondary" component="div" sx={{ overflowWrap: 'anywhere' }}>
        <Link href={row.origin.url} target="_blank" rel="noopener noreferrer">
          #{row.origin.issue}
        </Link>
        {row.origin.run ? ` · run ${row.origin.run}` : ''} · {row.origin.lesson}
      </Typography>
    );
  return (
    <Panel title="Regressions" testId="regressions-panel">
      {regressions.failedTrials > 0 ? (
        <Alert severity="error" sx={{ mb: 1 }} data-testid="regressions-alert">
          {regressions.failedTrials} regression{regressions.failedTrials === 1 ? '' : 's'}: a fixed owner-run failure is back.
        </Alert>
      ) : (
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
          {regressions.passed ? 'Every lessons trial passed.' : 'No lessons trial has been judged yet.'} Each lessons challenge rebuilds a failure an owner hit on a real site and that was fixed; this section must stay at 100%.
        </Typography>
      )}
      {isPhone ? (
        <Stack spacing={1.5} data-testid="regressions-cards">
          {regressions.challenges.map((row) => (
            <Paper key={row.challengeId} variant="outlined" component="article" aria-label={`Regression check, ${row.title}`} sx={{ p: 1.5 }}>
              <Typography variant="subtitle1" component="h3" sx={{ overflowWrap: 'anywhere' }}>
                {row.title}
              </Typography>
              {origin(row)}
              {policies.map((p) => (
                <Box key={p.ref} sx={{ mt: 0.5 }}>
                  <Typography variant="caption" color="text.secondary">
                    {p.label}
                  </Typography>
                  <RegressionCell cell={row.cells.find((c) => c.policyRef === p.ref)} />
                </Box>
              ))}
            </Paper>
          ))}
        </Stack>
      ) : (
        <ScrollTable label="Regressions, per lesson and policy" testId="regressions-table">
          <TableHead>
            <TableRow>
              <TableCell component="th" scope="col">
                Lesson
              </TableCell>
              {policies.map((p) => (
                <TableCell key={p.ref} component="th" scope="col" sx={{ minWidth: 130 }}>
                  {p.label}
                </TableCell>
              ))}
            </TableRow>
          </TableHead>
          <TableBody>
            {regressions.challenges.map((row) => (
              <TableRow key={row.challengeId}>
                <TableCell component="th" scope="row" sx={{ minWidth: 220 }}>
                  {row.title}
                  {origin(row)}
                </TableCell>
                {policies.map((p) => (
                  <TableCell key={p.ref}>
                    <RegressionCell cell={row.cells.find((c) => c.policyRef === p.ref)} />
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </ScrollTable>
      )}
    </Panel>
  );
}

export function ScorecardView({ scorecard }: { scorecard: Scorecard }) {
  const theme = useTheme();
  const { isPhone } = useBreakpoint();
  const colors = rainbowSurgePalette(theme.palette.mode);
  const categoryTable = useId();
  const costTable = useId();
  if (scorecard.policies.length === 0) return null;
  return (
    <Stack spacing={2}>
      {scorecard.regressions && <RegressionsPanel regressions={scorecard.regressions} policies={scorecard.policies} />}

      <Panel title={scorecard.live ? 'Scorecard (live, while the benchmark runs)' : 'Scorecard'} testId="scorecard">
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
          Ranked by the Benchmark Score (accuracy first weighting; the Leaderboard switches it), then success rate, cost per success and median active time. {scorecard.k} trials per challenge and policy.
        </Typography>
        {isPhone ? <PolicyCards scorecard={scorecard} /> : <PolicyColumns scorecard={scorecard} />}
      </Panel>

      {scorecard.categories.length > 0 && (
        <Panel title="Success by category" testId="category-panel">
          <Suspense fallback={<Skeleton variant="rounded" height={260} />}>
            <CategoryChart scorecard={scorecard} describedBy={categoryTable} colors={colors} />
          </Suspense>
          <Legend scorecard={scorecard} colors={colors} />
          <ScrollTable label="Success by category, per policy" id={categoryTable} testId="category-table">
            <TableHead>
              <TableRow>
                <TableCell component="th" scope="col">
                  Category
                </TableCell>
                {scorecard.policies.map((p) => (
                  <TableCell key={p.ref} component="th" scope="col" sx={{ minWidth: 130 }}>
                    {p.label}
                  </TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {scorecard.categories.map((c) => (
                <TableRow key={c.id}>
                  <TableCell component="th" scope="row">
                    {c.label}
                  </TableCell>
                  {scorecard.policies.map((p) => {
                    const m = p.categories.find((x) => x.category === c.id)?.metrics;
                    return (
                      <TableCell key={p.ref} sx={{ fontVariantNumeric: 'tabular-nums' }}>
                        {m ? (
                          <>
                            {pct(m.successRate.value)} · {ofText(m.successRate.k, m.successRate.n)}
                            <Typography variant="caption" color="text.secondary" component="div">
                              {costOf(m)} · {tokens(m.tokens.total)} tokens
                            </Typography>
                          </>
                        ) : (
                          'n/a'
                        )}
                      </TableCell>
                    );
                  })}
                </TableRow>
              ))}
            </TableBody>
          </ScrollTable>
        </Panel>
      )}

      {scorecard.files && <FilesPanel files={scorecard.files} />}

      {scorecard.orderEffect && <OrderEffectPanel order={scorecard.orderEffect} />}

      <Panel title="Success against cost per success" testId="cost-panel">
        <Suspense fallback={<Skeleton variant="rounded" height={260} />}>
          <SuccessCostChart scorecard={scorecard} describedBy={costTable} colors={colors} />
        </Suspense>
        <Legend scorecard={scorecard} colors={colors} />
        <ScrollTable label="Success, cost and tokens per policy" id={costTable} testId="cost-table">
          <TableHead>
            <TableRow>
              {['Rank', 'Policy', 'Success rate', 'Cost per success', 'Total cost', 'Total tokens', 'Median active time'].map((h) => (
                <TableCell key={h} component="th" scope="col">
                  {h}
                </TableCell>
              ))}
            </TableRow>
          </TableHead>
          <TableBody>
            {scorecard.ranking.map((r) => (
              <TableRow key={r.ref}>
                <TableCell>#{r.rank}</TableCell>
                <TableCell component="th" scope="row" sx={{ overflowWrap: 'anywhere' }}>
                  {r.label}
                </TableCell>
                <TableCell>{pct(r.successRate)}</TableCell>
                <TableCell>{money(r.costPerSuccessUsd, r.costKnown)}</TableCell>
                <TableCell>{money(r.totalCostUsd, r.costKnown)}</TableCell>
                <TableCell>{tokens(r.totalTokens)}</TableCell>
                <TableCell>{duration(r.medianActiveMs)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </ScrollTable>
      </Panel>

      <Panel title="Challenges by policy" testId="matrix-panel">
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
          Each attempt: ✓ pass, ✗ fail, ! error, – skipped, ∅ unsupported, · not ended. Then passes of judged, median cost, tokens and median active time.
        </Typography>
        <Matrix scorecard={scorecard} />
      </Panel>
    </Stack>
  );
}
