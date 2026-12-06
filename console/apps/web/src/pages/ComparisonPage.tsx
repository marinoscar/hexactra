import { Box, Chip, Link, Paper, Stack, Typography } from '@mui/material';
import { isPlatformApiError, usePlatformHost } from '@marinoscar/platform-web/core';
import { useEffect, useState, type ReactNode } from 'react';
import { Link as RouterLink, useParams } from 'react-router-dom';

import { DECIDER_LABELS, MODE_LABELS, comparisonStatusText, durationText, estimateText, getComparisonReport, handBackLabel, type ComparisonReport, type ReportSide, type ReportStep, type StepDecider } from '../decisionModel/api';
import { CardSkeleton, EmptyState, ErrorBanner, PageContainer, PageHeader, ResponsiveList, StatusChip, formatCost, formatDateTime, type Column } from '../ui';

const int = (n: number) => n.toLocaleString('en-US');

/** A decider as a chip: words as well as a colour, so it reads without colour. */
const DECIDER_CHIP: Record<StepDecider, 'default' | 'primary' | 'secondary'> = { llm: 'default', decision_model: 'primary', procedure: 'secondary' };
function DeciderChip({ decider }: { decider: StepDecider | null }) {
  if (!decider) return null;
  return <Chip size="small" variant={decider === 'llm' ? 'outlined' : 'filled'} color={DECIDER_CHIP[decider]} label={DECIDER_LABELS[decider]} data-decider={decider} sx={{ flexShrink: 0 }} />;
}

function Panel({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  return (
    <Paper variant="outlined" component="section" aria-label={title} sx={{ p: { xs: 1.5, sm: 2 }, minWidth: 0 }} data-testid={testId}>
      <Typography variant="h6" component="h2" sx={{ mb: 1 }}>
        {title}
      </Typography>
      {children}
    </Paper>
  );
}

const armTitle = (s: ReportSide) => `${s.arm === 'first' ? 'First' : 'Second'} run: ${MODE_LABELS[s.mode]}`;

function SideCard({ side }: { side: ReportSide }) {
  return (
    <Paper variant="outlined" sx={{ p: 1.5, minWidth: 0 }} data-testid={`compare-side-${side.arm}`}>
      <Typography variant="caption" color="text.secondary" component="div">
        {side.arm === 'first' ? 'First run' : 'Second run'}
      </Typography>
      <Typography variant="subtitle1" component="div">
        {MODE_LABELS[side.mode]}
      </Typography>
      <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center', gap: 1, mt: 0.5 }}>
        {side.status ? <StatusChip status={side.status} stopReason={side.stopReason} /> : <Chip size="small" variant="outlined" label="Queued" />}
        {side.exists && side.runId && (
          <Link component={RouterLink} to={`/runs/${side.runId}`} variant="body2" sx={{ minHeight: 44, display: 'inline-flex', alignItems: 'center' }}>
            Open run
          </Link>
        )}
      </Stack>
      {side.startedAt && (
        <Typography variant="caption" color="text.secondary" component="div">
          Started {formatDateTime(side.startedAt)}
        </Typography>
      )}
    </Paper>
  );
}

interface MeasureRow {
  key: string;
  label: string;
  first: string;
  second: string;
}

export function measureRows(r: ComparisonReport): MeasureRow[] {
  const row = (key: string, label: string, f: (s: ReportSide) => string): MeasureRow => ({ key, label, first: r.first.exists ? f(r.first) : '-', second: r.second.exists ? f(r.second) : '-' });
  return [
    row('outcome', 'Outcome', (s) => `${s.status ?? '-'}${s.stopReason ? ` (${s.stopReason.replace(/_/g, ' ')})` : ''}`),
    row('workingMs', 'Working time', (s) => durationText(s.workingMs)),
    row('modelMs', 'Model time', (s) => durationText(s.modelMs)),
    row('modelCalls', 'Model calls', (s) => int(s.modelCalls)),
    row('tokens', 'Tokens (in / out / cached)', (s) => `${int(s.inputTokens)} / ${int(s.outputTokens)} / ${int(s.cachedInputTokens)}`),
    row('cost', 'Cost (LLM)', (s) => formatCost(s.costUsd, s.costKnown) ?? '-'),
    row('dmCost', 'Decision model', (s) => (s.decisionModel.calls ? `${int(s.decisionModel.calls)} calls, ${estimateText(s.decisionModel.estimatedCostUsd)}` : '-')),
    row('steps', 'Steps', (s) => int(s.steps)),
    row('deciders', 'Decided by', (s) => `LLM ${s.deciders.llm} · Decision model ${s.deciders.decision_model} · Procedure ${s.deciders.procedure}`),
    row('handBacks', 'Hand-backs to the LLM', (s) => (s.handBacks.length ? s.handBacks.map((h) => `${handBackLabel(h.reason)} ${h.count}`).join(' · ') : 'None')),
    row('stalls', 'Stalls', (s) => int(s.stalls)),
    row('escalations', 'Escalations', (s) => int(s.escalations)),
    row('questions', 'Questions to you', (s) => `${int(s.questions)}${s.takeovers ? ` (${s.takeovers} takeover${s.takeovers === 1 ? '' : 's'})` : ''}`),
    row('findings', 'Findings', (s) => (s.findings.length ? s.findings.map((f) => f.title).join(' · ') : 'None')),
  ];
}

function Timeline({ side }: { side: ReportSide }) {
  return (
    <Paper variant="outlined" component="section" aria-label={`${armTitle(side)} steps`} sx={{ p: { xs: 1.5, sm: 2 }, minWidth: 0 }} data-testid={`compare-timeline-${side.arm}`}>
      <Typography variant="subtitle1" component="h3" sx={{ mb: 1 }}>
        {armTitle(side)}
      </Typography>
      {!side.exists ? (
        <Typography variant="body2" color="text.secondary">
          {side.status === null ? 'Not started yet: it runs when the first run ends.' : 'This run was deleted.'}
        </Typography>
      ) : side.timeline.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          No steps yet.
        </Typography>
      ) : (
        <Box component="ol" sx={{ m: 0, p: 0, listStyle: 'none' }}>
          {side.timeline.map((s: ReportStep) => (
            <Box component="li" key={s.seq} sx={{ display: 'flex', gap: 1, alignItems: 'flex-start', py: 0.75, borderTop: 1, borderColor: 'divider', minWidth: 0 }} data-seq={s.seq}>
              <Typography variant="body2" color="text.secondary" sx={{ width: 32, flexShrink: 0, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                {s.seq}
              </Typography>
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center', gap: 0.75 }}>
                  <Typography variant="body2" sx={{ fontWeight: 500 }}>
                    {s.action ?? s.kind}
                  </Typography>
                  <DeciderChip decider={s.decider} />
                  {!s.ok && <Chip size="small" color="error" variant="outlined" label="Failed" />}
                </Stack>
                <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                  {s.summary}
                </Typography>
              </Box>
            </Box>
          ))}
        </Box>
      )}
      {side.timelineTruncated && (
        <Typography variant="caption" color="text.secondary">
          The first {side.timeline.length} steps; open the run for the rest.
        </Typography>
      )}
    </Paper>
  );
}

/** `/decision-model/comparisons/:id` (E62.13, #1408): the two runs of a comparison side by side, every number from the run rows. */
export function ComparisonPage() {
  const { id = '' } = useParams();
  const { api } = usePlatformHost();
  const [report, setReport] = useState<ComparisonReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    setReport(null);
    setError(null);
    setMissing(false);
    getComparisonReport(api, id).then(setReport, (e) => {
      if (isPlatformApiError(e) && (e.status === 404 || e.status === 400)) setMissing(true);
      else setError(e instanceof Error && e.message ? e.message : 'Could not load the comparison');
    });
  }, [api, id]);

  const r = report;
  const columns: Column<MeasureRow>[] = r
    ? [
        { key: 'label', header: 'Measure', render: (m) => m.label, width: 200 },
        { key: 'first', header: armTitle(r.first), grow: true, render: (m) => <Box sx={{ overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' }}>{m.first}</Box> },
        { key: 'second', header: armTitle(r.second), grow: true, render: (m) => <Box sx={{ overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' }}>{m.second}</Box> },
      ]
    : [];
  const kind = r ? (r.comparison.kind === 'paired' ? 'Compare now, back to back' : 'Alternate runs of the task') : '';
  const different = r?.outputs.keys.filter((k) => k.equal === false).map((k) => k.label) ?? [];

  return (
    <PageContainer width="wide">
      <PageHeader title="Compare the modes" subtitle={r ? `${kind} · ${comparisonStatusText(r.comparison)}` : undefined} back={r ? { to: `/tasks/${r.comparison.taskId}?tab=modes`, label: 'Task' } : { to: '/tasks', label: 'Tasks' }} />
      <Stack spacing={2}>
        <ErrorBanner error={error} />
        {missing && <EmptyState title="Comparison not found" body="It may have been deleted with its task." />}
        {!r && !error && !missing && <CardSkeleton />}
        {r && (
          <>
            <Box sx={{ display: 'grid', gap: 1.5, gridTemplateColumns: { xs: 'minmax(0, 1fr)', sm: 'repeat(2, minmax(0, 1fr))' } }}>
              <SideCard side={r.first} />
              <SideCard side={r.second} />
            </Box>
            <Typography variant="body2" color="text.secondary">
              One comparison is one pair: a difference here is not shown to be real until the task&apos;s Modes tab reads it over many runs. The decision model&apos;s cost is an estimate from its published price.
            </Typography>
            <Panel title="Side by side" testId="compare-measures">
              <ResponsiveList
                aria-label="The two runs side by side"
                items={measureRows(r)}
                columns={columns}
                getKey={(m) => m.key}
                renderCard={(m) => (
                  <Box sx={{ py: 0.5 }} data-measure={m.key}>
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>
                      {m.label}
                    </Typography>
                    <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                      {MODE_LABELS[r.first.mode]}: {m.first}
                    </Typography>
                    <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                      {MODE_LABELS[r.second.mode]}: {m.second}
                    </Typography>
                  </Box>
                )}
              />
            </Panel>
            {r.outputs.declared && (
              <Panel title="Task outputs" testId="compare-outputs">
                <Typography variant="body2" role="status">
                  {r.outputs.equal === null ? 'Not both stored yet.' : r.outputs.equal ? 'Equal: both runs stored the same outputs.' : `Different: ${different.join(', ')}.`}
                </Typography>
              </Panel>
            )}
            <Box component="section" aria-label="The two timelines">
              <Typography variant="h6" component="h2" sx={{ mb: 1 }}>
                Timelines
              </Typography>
              {/* Side by side from `md`, one under the other below it. */}
              <Box sx={{ display: 'grid', gap: 1.5, gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'repeat(2, minmax(0, 1fr))' }, alignItems: 'start' }} data-testid="compare-timelines">
                <Timeline side={r.first} />
                <Timeline side={r.second} />
              </Box>
            </Box>
          </>
        )}
      </Stack>
    </PageContainer>
  );
}
