import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward';
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import DragHandleIcon from '@mui/icons-material/DragHandle';
import GraphicEqIcon from '@mui/icons-material/GraphicEq';
import { Box, Chip, Link, Paper, Stack, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useEffect, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';

import { MODE_LABELS, MODE_MEASURE_LABELS, VERDICT_LABELS, comparisonPath, comparisonStatusText, durationText, getComparisons, getTaskModes, type Comparison, type ModeSide, type ModeVerdict, type TaskModes as TaskModesView } from './api';
import { CardSkeleton, EmptyState, ErrorBanner, ResponsiveList, formatCost, formatDateTime, type Column } from '../ui';

/** A reading as a chip, as the benchmark's compare page shows it: within noise is labelled and never coloured as a win or a loss. */
const VERDICT_CHIP: Record<Exclude<ModeVerdict, null>, { color: 'success' | 'error' | 'default'; Icon: typeof ArrowUpwardIcon; variant: 'filled' | 'outlined' }> = {
  better: { color: 'success', Icon: ArrowUpwardIcon, variant: 'filled' },
  worse: { color: 'error', Icon: ArrowDownwardIcon, variant: 'filled' },
  within_noise: { color: 'default', Icon: GraphicEqIcon, variant: 'outlined' },
  same: { color: 'default', Icon: DragHandleIcon, variant: 'outlined' },
};

export function VerdictChip({ verdict }: { verdict: ModeVerdict }) {
  if (!verdict) return <Chip size="small" variant="outlined" label="Not enough runs" data-verdict="none" />;
  const { color, Icon, variant } = VERDICT_CHIP[verdict];
  return <Chip size="small" color={color} variant={variant} icon={<Icon aria-hidden />} label={VERDICT_LABELS[verdict]} data-verdict={verdict} />;
}

/** A measure's value as a person reads it. */
export function measureValue(measure: string, v: number | null): string {
  if (v === null) return '-';
  if (measure === 'successRate') return `${Math.round(v * 100)}%`;
  if (measure === 'workingMs' || measure === 'modelMs') return durationText(v);
  if (measure === 'costUsd') return formatCost(v) ?? '-';
  if (measure === 'decisionModelCostUsd') return v === 0 ? '$0.00' : `~$${v.toFixed(v < 0.01 ? 5 : 2)}`;
  return v.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

/** The spread behind a median (its middle half of the runs), or the 95% interval of a rate. */
function spreadText(measure: string, side: ModeSide): string {
  if (measure === 'successRate') {
    const r = side.successRate;
    return r.low === null || r.high === null ? `${r.k} of ${r.n}` : `${r.k} of ${r.n}, 95%: ${Math.round(r.low * 100)}–${Math.round(r.high * 100)}%`;
  }
  const s = side.measures[measure];
  if (!s || s.low === null || s.high === null) return s && s.n ? `${s.n} run${s.n === 1 ? '' : 's'}` : 'no runs';
  return `${measureValue(measure, s.low)} – ${measureValue(measure, s.high)}`;
}

type Row = TaskModesView['deltas'][number];

/**
 * The task's Modes tab (E62.13, #1408): each measure per mode over its newest finished runs, read by the benchmark's rule (better, worse,
 * no change or within noise; nothing is called a win on one pair), and its comparisons, each linking to its Compare page.
 */
export function TaskModes({ taskId }: { taskId: string }) {
  const { api } = usePlatformHost();
  const [modes, setModes] = useState<TaskModesView | null>(null);
  const [comparisons, setComparisons] = useState<Comparison[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setError(null);
    getTaskModes(api, taskId).then(
      (m) => live && setModes(m),
      (e) => live && setError(e instanceof Error && e.message ? e.message : 'Could not load the modes'),
    );
    getComparisons(api, taskId).then(
      (p) => live && setComparisons(p.items),
      () => live && setComparisons([]),
    );
    return () => {
      live = false;
    };
  }, [api, taskId]);

  if (error) return <ErrorBanner error={error} />;
  if (!modes) return <CardSkeleton />;

  const columns: Column<Row>[] = [
    { key: 'measure', header: 'Measure', render: (d) => MODE_MEASURE_LABELS[d.measure] ?? d.measure, width: 200 },
    {
      key: 'standard',
      header: 'Standard',
      grow: true,
      render: (d) => (
        <Box sx={{ fontVariantNumeric: 'tabular-nums' }}>
          {measureValue(d.measure, d.standard)}
          <Typography variant="caption" color="text.secondary" component="div">
            {spreadText(d.measure, modes.standard)}
          </Typography>
        </Box>
      ),
    },
    {
      key: 'decisionModel',
      header: 'Decision model',
      grow: true,
      render: (d) => (
        <Box sx={{ fontVariantNumeric: 'tabular-nums' }}>
          {measureValue(d.measure, d.decisionModel)}
          <Typography variant="caption" color="text.secondary" component="div">
            {spreadText(d.measure, modes.decisionModel)}
          </Typography>
        </Box>
      ),
    },
    { key: 'verdict', header: 'Reading', render: (d) => <VerdictChip verdict={d.verdict} /> },
  ];
  const none = modes.standard.runs + modes.decisionModel.runs === 0;

  return (
    <Stack spacing={2} data-testid="task-modes">
      <Paper variant="outlined" component="section" aria-label="Each measure per mode" sx={{ p: { xs: 1.5, sm: 2 }, minWidth: 0 }}>
        <Typography variant="h6" component="h2">
          Standard and the decision model
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
          Over the newest {modes.last} finished runs: {modes.standard.runs} Standard, {modes.decisionModel.runs} with the decision model. Medians, with the middle half of the runs under each. A change is better or worse only when the two ranges do not overlap; otherwise it is within noise. The decision model&apos;s cost is an estimate.
        </Typography>
        {none ? (
          <EmptyState title="No finished runs yet" body="Run the task in each mode (or Compare now) to see them side by side." />
        ) : (
          <ResponsiveList
            aria-label="Measures per mode"
            items={modes.deltas}
            columns={columns}
            getKey={(d) => d.measure}
            renderCard={(d) => (
              <Box sx={{ py: 0.5 }} data-measure={d.measure}>
                <Stack direction="row" spacing={1} sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {MODE_MEASURE_LABELS[d.measure] ?? d.measure}
                  </Typography>
                  <VerdictChip verdict={d.verdict} />
                </Stack>
                <Typography variant="body2" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                  Standard {measureValue(d.measure, d.standard)} · Decision model {measureValue(d.measure, d.decisionModel)}
                </Typography>
              </Box>
            )}
          />
        )}
        {modes.decisionModel.runs > 0 && (
          <Typography variant="body2" sx={{ mt: 1 }} data-testid="task-modes-deciders">
            Steps of the decision-model runs: LLM {modes.decisionModel.deciders.llm} · Decision model {modes.decisionModel.deciders.decision_model} · Procedure {modes.decisionModel.deciders.procedure}
          </Typography>
        )}
      </Paper>
      <Paper variant="outlined" component="section" aria-label="Comparisons" sx={{ p: { xs: 1.5, sm: 2 }, minWidth: 0 }}>
        <Typography variant="h6" component="h2" sx={{ mb: 1 }}>
          Comparisons
        </Typography>
        {comparisons === null ? (
          <CardSkeleton />
        ) : comparisons.length === 0 ? (
          <Typography variant="body2" color="text.secondary">
            None yet. Compare now in the Agent section, or set the task to Compare.
          </Typography>
        ) : (
          <Box component="ul" sx={{ m: 0, p: 0, listStyle: 'none' }}>
            {comparisons.map((c) => (
              <Box component="li" key={c.id} sx={{ py: 0.75, borderTop: 1, borderColor: 'divider' }}>
                <Link component={RouterLink} to={comparisonPath(c.id)} sx={{ minHeight: 44, display: 'inline-flex', alignItems: 'center' }}>
                  {c.kind === 'paired' ? 'Compare now' : 'Alternate'}: {MODE_LABELS[c.first.mode]} first, {formatDateTime(c.createdAt)}
                </Link>
                <Typography variant="body2" color="text.secondary">
                  {comparisonStatusText(c)}
                </Typography>
              </Box>
            ))}
          </Box>
        )}
      </Paper>
    </Stack>
  );
}
