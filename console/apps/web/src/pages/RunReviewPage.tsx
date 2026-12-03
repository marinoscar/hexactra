import { Alert, Box, Button, Chip, FormControl, InputLabel, Link, MenuItem, Paper, Select, Skeleton, Stack, Typography } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import AutorenewIcon from '@mui/icons-material/Autorenew';
import DownloadOutlinedIcon from '@mui/icons-material/DownloadOutlined';
import FactCheckOutlinedIcon from '@mui/icons-material/FactCheckOutlined';
import { isPlatformApiError, usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import { Link as RouterLink, useSearchParams } from 'react-router-dom';

import { saveDownload } from '../api';
import { formatDuration } from '../runAnalytics/api';
import { HEALTH_PROBLEM_LABEL, TIME_PARTS, computeReview, exportReview, getReview, listReviews, weekLabel, type RunReview, type RunReviewListItem } from '../runReview/api';
import { EmptyState, ErrorBanner, PageContainer, PageHeader, ResponsiveList, formatDateTime, formatCost, useApiAction, type Column } from '../ui';

const pct = (x: number | null) => (x === null ? '–' : `${Math.round(x * 100)}%`);
const runLink = (id: string, text: ReactNode) => (
  <Link component={RouterLink} to={`/runs/${id}`} sx={{ overflowWrap: 'anywhere' }}>
    {text}
  </Link>
);

function Section({ title, count, children, testId }: { title: string; count: number; children: ReactNode; testId: string }) {
  return (
    <Box component="section" data-testid={testId} sx={{ minWidth: 0 }}>
      <Typography variant="h6" component="h2" sx={{ mb: 1 }}>
        {title}
      </Typography>
      {count === 0 ? (
        <Typography variant="body2" color="text.secondary">
          Nothing this week.
        </Typography>
      ) : (
        children
      )}
    </Box>
  );
}

/** Where the running time went, as one bar (#1278). */
function TimeBar({ time }: { time: RunReview['time'] }) {
  const theme = useTheme();
  const colors = [theme.palette.primary.main, theme.palette.success.main, theme.palette.warning.main, theme.palette.info.main, theme.palette.grey[500]];
  const total = time.totalMs || 1;
  return (
    <Box data-testid="review-time">
      <Box role="img" aria-label={TIME_PARTS.map((p) => `${p.label} ${formatDuration(time[p.key])}`).join(', ')} sx={{ display: 'flex', height: 14, borderRadius: 1, overflow: 'hidden', bgcolor: 'action.hover' }}>
        {TIME_PARTS.map((p, i) => (
          <Box key={p.key} sx={{ width: `${(100 * time[p.key]) / total}%`, bgcolor: colors[i] }} />
        ))}
      </Box>
      <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', columnGap: 2, rowGap: 0.5, mt: 1 }}>
        {TIME_PARTS.map((p, i) => (
          <Typography key={p.key} variant="body2" sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
            <Box component="span" aria-hidden sx={{ width: 10, height: 10, borderRadius: '2px', bgcolor: colors[i], flex: 'none' }} />
            {p.label} {formatDuration(time[p.key])} ({pct(time.totalMs ? time[p.key] / time.totalMs : null)})
          </Typography>
        ))}
      </Stack>
    </Box>
  );
}

/**
 * Runs → Weekly review (E59.7, #1298): what failed, what was slow and what to fix in a week's runs, computed every Monday at 08:00 the
 * owner's time from server-recorded facts. The ranked findings come first, each with its one-line fix; then the facts behind them.
 * "Compute now" computes last week on demand; "Export JSON" downloads the review with the week's run dataset tables.
 */
export function RunReviewPage() {
  const { api } = usePlatformHost();
  const selectId = useId();
  const [params, setParams] = useSearchParams();
  const week = params.get('week') ?? 'latest';
  const [weeks, setWeeks] = useState<RunReviewListItem[] | null>(null);
  const [review, setReview] = useState<RunReview | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const action = useApiAction('Could not do that');

  useEffect(() => {
    const ctrl = new AbortController();
    setError(null);
    setMissing(false);
    Promise.all([listReviews(api, ctrl.signal), getReview(api, week, ctrl.signal).catch((e: unknown) => (isPlatformApiError(e) && e.status === 404 ? null : Promise.reject(e)))])
      .then(([list, r]) => {
        if (ctrl.signal.aborted) return;
        setWeeks(list.reviews);
        setReview(r);
        setMissing(r === null);
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load the review');
      });
    return () => ctrl.abort();
  }, [api, week, attempt]);

  const computeNow = useCallback(() => {
    void action.run('compute', async () => {
      const r = await computeReview(api);
      setParams({ week: r.weekStart });
      setAttempt((n) => n + 1);
    });
  }, [action, api, setParams]);

  const download = useCallback(() => {
    if (!review) return;
    void action.run('export', async () => {
      const data = await exportReview(api, review.weekStart);
      saveDownload({ blob: new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), filename: `hexactra-run-review-${review.weekStart}.json` });
    });
  }, [action, api, review]);

  const loading = !error && weeks === null;
  const r = review;

  const failureColumns: Column<RunReview['failures'][number]>[] = [
    { key: 'task', header: 'Task', grow: true, render: (t) => (t.taskId ? <Link component={RouterLink} to={`/tasks/${t.taskId}`}>{t.task}</Link> : t.task) },
    { key: 'bad', header: 'Not finished', align: 'right', render: (t) => `${t.failed + t.cancelled} of ${t.runs}` },
    { key: 'why', header: 'Stop reasons', render: (t) => t.stopReasons.map((s) => `${s.reason.replace(/_/g, ' ')} ×${s.runs}`).join(', ') },
    { key: 'run', header: 'Example', hideBelow: 'lg', render: (t) => (t.exampleRuns[0] ? runLink(t.exampleRuns[0], 'Open run') : '–') },
  ];
  const signInColumns: Column<RunReview['signIn'][number]>[] = [
    { key: 'site', header: 'Site', grow: true, render: (s) => s.site },
    { key: 'runs', header: 'Runs', align: 'right', render: (s) => s.runs },
    { key: 'asked', header: 'Asked you', align: 'right', render: (s) => s.askedForLogin + s.askedForCode },
    { key: 'none', header: 'No saved login', align: 'right', render: (s) => s.noSavedLogin },
    { key: 'rejected', header: 'Login rejected', align: 'right', render: (s) => s.savedLoginRejected },
    { key: 'code', header: 'Code problems', align: 'right', hideBelow: 'lg', render: (s) => s.codeByText + s.codeFailed },
    { key: 'slow', header: 'Slow after sign-in', align: 'right', hideBelow: 'lg', render: (s) => s.slowAfterSignIn },
  ];
  const slowColumns: Column<RunReview['slowSteps'][number]>[] = [
    { key: 'ms', header: 'Took', align: 'right', render: (s) => formatDuration(s.ms) },
    { key: 'tool', header: 'Step', render: (s) => runLink(s.runId, `${s.tool === 'page_loading' ? 'Page loading' : s.tool} (step ${s.seq})`) },
    { key: 'task', header: 'Task', render: (s) => s.task },
    { key: 'what', header: 'What it said', grow: true, hideBelow: 'lg', render: (s) => s.summary || '–' },
  ];

  return (
    <PageContainer width="wide">
      <PageHeader
        title="Weekly review"
        subtitle="What failed, what was slow and what to fix in a week of your runs. Computed every Monday at 08:00 your time from what the runs recorded."
        back={{ to: '/runs', label: 'Runs' }}
        primary={{ key: 'compute', label: 'Compute now', Icon: AutorenewIcon, onClick: computeNow, disabled: action.busy !== null }}
        actions={[{ key: 'export', label: 'Export JSON', Icon: DownloadOutlinedIcon, onClick: download, disabled: !r || action.busy !== null }]}
      />
      <ErrorBanner error={action.error} onClose={action.clearError} />
      {error && <ErrorBanner error={`Could not load the review: ${error}`} onRetry={() => setAttempt((n) => n + 1)} />}
      {loading && (
        <Box aria-busy="true" data-testid="review-loading">
          <Skeleton variant="rounded" height={120} />
          <Skeleton variant="rounded" height={240} sx={{ mt: 2 }} />
        </Box>
      )}

      {weeks && weeks.length > 0 && (
        <FormControl size="small" sx={{ width: { xs: '100%', sm: 320 }, maxWidth: '100%', mb: 2 }}>
          <InputLabel id={`${selectId}-week`}>Week</InputLabel>
          <Select labelId={`${selectId}-week`} label="Week" value={r?.weekStart ?? ''} onChange={(e) => setParams({ week: String(e.target.value) })} inputProps={{ 'data-testid': 'review-week' }}>
            {weeks.map((w) => (
              <MenuItem key={w.weekStart} value={w.weekStart}>
                {weekLabel(w.weekStart)} · {w.runs} runs
              </MenuItem>
            ))}
          </Select>
        </FormControl>
      )}

      {missing && !loading && (
        <EmptyState
          Icon={FactCheckOutlinedIcon}
          title="No weekly review yet"
          body="The first one is computed on Monday at 08:00 your time, from the runs of the week before. Compute last week's now if you don't want to wait."
          action={{ key: 'compute', label: 'Compute now', onClick: computeNow, Icon: AutorenewIcon }}
        />
      )}

      {r && (
        <Stack spacing={3}>
          <Typography variant="body2" color="text.secondary" data-testid="review-overall">
            {weekLabel(r.weekStart)} ({r.timeZone}): {r.overall.runs} runs, {r.overall.succeeded} succeeded ({pct(r.overall.successRate)}), {r.overall.failed} failed, {r.overall.cancelled} cancelled, {formatCost(r.overall.costUsd, true) ?? '$0.00'}. Computed {formatDateTime(r.computedAt)}.
          </Typography>

          <Box component="section" data-testid="review-findings">
            <Typography variant="h6" component="h2" sx={{ mb: 1 }}>
              What to fix
            </Typography>
            {r.findings.length === 0 ? (
              <Alert severity="success">Nothing needs your attention this week.</Alert>
            ) : (
              <Stack spacing={1.5}>
                {r.findings.map((f, i) => (
                  <Paper key={`${f.code}-${i}`} variant="outlined" data-testid="review-finding" data-code={f.code} sx={{ p: 1.5, minWidth: 0, borderColor: i < 3 ? 'primary.main' : undefined }}>
                    <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ alignItems: { sm: 'flex-start' }, justifyContent: 'space-between' }}>
                      <Box sx={{ minWidth: 0 }}>
                        <Typography variant="subtitle1" component="p" sx={{ overflowWrap: 'anywhere' }}>
                          {i < 3 && <Chip size="small" color="primary" label={`#${i + 1}`} sx={{ mr: 1, verticalAlign: 'text-bottom' }} />}
                          {f.title}
                        </Typography>
                        <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                          Fix: {f.fix}
                        </Typography>
                        {f.exampleRuns.length > 0 && (
                          <Typography variant="caption" color="text.secondary" component="p" sx={{ mt: 0.5 }}>
                            Runs:{' '}
                            {f.exampleRuns.map((id, j) => (
                              <Box component="span" key={id}>
                                {j > 0 && ', '}
                                {runLink(id, id.slice(0, 8))}
                              </Box>
                            ))}
                          </Typography>
                        )}
                      </Box>
                      {f.link && (
                        <Button component={RouterLink} to={f.link} size="small" variant="outlined" sx={{ flex: 'none', alignSelf: { xs: 'flex-start', sm: 'center' }, minHeight: { xs: 44, md: 'auto' } }}>
                          Fix it
                        </Button>
                      )}
                    </Stack>
                  </Paper>
                ))}
              </Stack>
            )}
            {r.summary && (
              <Typography variant="body2" sx={{ mt: 1.5, overflowWrap: 'anywhere' }} data-testid="review-summary">
                {r.summary}
              </Typography>
            )}
          </Box>

          <Section title="Where the time went" count={r.time.runs} testId="review-time-section">
            <TimeBar time={r.time} />
          </Section>

          <Section title="Failures and stop reasons by task" count={r.failures.length} testId="review-failures">
            <ResponsiveList
              items={r.failures}
              columns={failureColumns}
              getKey={(t) => t.taskId ?? t.task}
              renderCard={(t) => (
                <Box sx={{ minWidth: 0 }}>
                  <Typography variant="subtitle2">{failureColumns[0]!.render(t)}</Typography>
                  <Typography variant="body2" color="text.secondary">
                    {t.failed + t.cancelled} of {t.runs} not finished · {failureColumns[2]!.render(t)}
                  </Typography>
                </Box>
              )}
            />
          </Section>

          <Section title="Sign-in problems by site" count={r.signIn.length} testId="review-signin">
            <ResponsiveList
              items={r.signIn}
              columns={signInColumns}
              getKey={(s) => s.site}
              renderCard={(s) => (
                <Box sx={{ minWidth: 0 }}>
                  <Typography variant="subtitle2">{s.site}</Typography>
                  <Typography variant="body2" color="text.secondary">
                    {s.runs} runs · asked you {s.askedForLogin + s.askedForCode}× · no saved login {s.noSavedLogin} · rejected {s.savedLoginRejected} · code problems {s.codeByText + s.codeFailed} · slow after sign-in {s.slowAfterSignIn}
                  </Typography>
                </Box>
              )}
            />
          </Section>

          <Section title="Slowest steps" count={r.slowSteps.length} testId="review-slow">
            <ResponsiveList
              items={r.slowSteps}
              columns={slowColumns}
              getKey={(s) => `${s.runId}-${s.seq}`}
              renderCard={(s) => (
                <Box sx={{ minWidth: 0 }}>
                  <Typography variant="subtitle2">
                    {formatDuration(s.ms)} · {slowColumns[1]!.render(s)}
                  </Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                    {s.task}
                    {s.summary ? ` · ${s.summary}` : ''}
                  </Typography>
                </Box>
              )}
            />
          </Section>

          <Box sx={{ display: 'grid', gap: 3, gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'repeat(2, minmax(0, 1fr))' } }}>
            <Section title="Health checks that failed" count={r.healthChecks.length} testId="review-health">
              <Stack component="ul" spacing={0.5} sx={{ m: 0, pl: 2.5 }}>
                {r.healthChecks.map((h) => (
                  <Typography component="li" variant="body2" key={h.runId}>
                    {h.task}: {HEALTH_PROBLEM_LABEL[h.problem] ?? h.problem} ({runLink(h.runId, 'run')})
                  </Typography>
                ))}
              </Stack>
            </Section>
            <Section title="Asked you more than once" count={r.repeatedCards.length} testId="review-cards">
              <Stack component="ul" spacing={0.5} sx={{ m: 0, pl: 2.5 }}>
                {r.repeatedCards.map((c) => (
                  <Typography component="li" variant="body2" key={`${c.runId}-${c.kind}`}>
                    {c.task}: {c.cards} {c.kind} cards in one {runLink(c.runId, 'run')}
                  </Typography>
                ))}
              </Stack>
            </Section>
            <Section title="Notifications that did not reach you" count={r.notifications.length} testId="review-notifications">
              <Stack component="ul" spacing={0.5} sx={{ m: 0, pl: 2.5 }}>
                {r.notifications.map((n) => (
                  <Typography component="li" variant="body2" key={`${n.runId}-${n.seq}`}>
                    {n.task}: {Object.entries(n.channels)
                      .map(([k, v]) => `${k} ${v}`)
                      .join(', ')}{' '}
                    ({runLink(n.runId, 'run')})
                  </Typography>
                ))}
              </Stack>
            </Section>
            <Section title="Recordings with gaps" count={r.recordings.length} testId="review-recordings">
              <Stack component="ul" spacing={0.5} sx={{ m: 0, pl: 2.5 }}>
                {r.recordings.map((v) => (
                  <Typography component="li" variant="body2" key={v.runId}>
                    {v.task}: {v.status === 'failed' ? 'failed' : `stood still ${formatDuration(v.longestGapMs)}`} ({runLink(v.runId, 'run')})
                  </Typography>
                ))}
              </Stack>
            </Section>
          </Box>
        </Stack>
      )}
    </PageContainer>
  );
}

export default RunReviewPage;
