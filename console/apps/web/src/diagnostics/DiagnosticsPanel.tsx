// The diagnostics panel (E50.14, #984): one component for a connection, a provider app and a search provider. A side drawer on wide
// screens and a full-screen sheet under 768 px; a labelled dialog that traps focus and gives it back. While the one request runs, the
// expected stages appear in order with a spinner on the current one; the report then fills them in, the first failing stage open and
// scrolled into view, with one sentence at the top. Run again, History (the last five) and Copy report. Everything is plain text.
import CloseIcon from '@mui/icons-material/Close';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutlined';
import { Alert, Box, Button, Checkbox, Collapse, Dialog, DialogContent, DialogTitle, FormControlLabel, IconButton, List, ListItem, ListItemButton, ListItemText, Stack, Typography } from '@mui/material';
import useMediaQuery from '@mui/material/useMediaQuery';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { forwardRef, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link as RouterLink } from 'react-router-dom';

import { RelativeTime, toast } from '../ui';
import { diagnose, historyOf, type DiagnosticReport, type DiagnosticTarget } from './api';
import { hasHost, reportText } from './report';
import { PendingStageItem, StageItem, type StageActions } from './StageItem';
import { OVERALL_WORDS, expectedStages, firstProblem, providerConsoleUrl, reportProblem, summarySentence, type ReportProblem } from './words';

export interface DiagnosticsPanelProps {
  /** What to check; null closes the panel. */
  target: DiagnosticTarget | null;
  onClose: () => void;
  /** Run a report when the panel opens (Test). Off: show the last report, with Run again. */
  runOnOpen?: boolean;
  /** A sentence under the title (a search test makes one real search that counts against the limit). */
  note?: string;
  actions?: StageActions;
  /** Called with each new report (the page refreshes its health chips). */
  onReport?: (r: DiagnosticReport) => void;
}

/** The panel's sheet is full-screen under 768 px, a drawer on the right from there up. */
const SHEET = '(max-width:767.95px)';
/** How fast the spinner moves down the expected stages while the one request runs. */
const STEP_MS = 600;

export function DiagnosticsPanel({ target, onClose, runOnOpen = true, note, actions = {}, onReport }: DiagnosticsPanelProps) {
  const { api } = usePlatformHost();
  const sheet = useMediaQuery(SHEET);
  const titleId = useId();
  const [report, setReport] = useState<DiagnosticReport | null>(null);
  const [running, setRunning] = useState(false);
  const [current, setCurrent] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<DiagnosticReport[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [includeHost, setIncludeHost] = useState(false);
  const [announce, setAnnounce] = useState('');
  const problemRef = useRef<HTMLLIElement | null>(null);
  const seq = useRef(0);

  const loadHistory = useCallback(
    async (t: DiagnosticTarget) => {
      try {
        setHistory(await historyOf(api, t));
      } catch {
        setHistory([]);
      }
    },
    [api],
  );

  const show = (r: DiagnosticReport) => {
    setReport(r);
    const p = firstProblem(r);
    // E58.17: checks that all failed for one reason are one line, its rows collapsed below it; otherwise the first problem is open.
    const grouped = target ? reportProblem(r, target, Boolean(actions.canAdmin))?.sameCause === true : false;
    setExpanded(new Set(p && !grouped ? [p.id] : []));
  };

  const run = useCallback(
    async (t: DiagnosticTarget) => {
      const mine = ++seq.current;
      setRunning(true);
      setError(null);
      setReport(null);
      setCurrent(0);
      setAnnounce('');
      try {
        const r = await diagnose(api, t);
        if (mine !== seq.current) return;
        show(r);
        const hp = reportProblem(r, t, Boolean(actions.canAdmin));
        setAnnounce(`Finished: ${OVERALL_WORDS[r.overall]}. ${hp ? hp.text : summarySentence(r)}`);
        onReport?.(r);
        void loadHistory(t);
      } catch (e) {
        if (mine !== seq.current) return;
        const message = e instanceof Error && e.message ? e.message : 'The check could not run';
        setError(message);
        setAnnounce(message);
      } finally {
        if (mine === seq.current) setRunning(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- actions.canAdmin is fixed for the page
    [api, loadHistory, onReport],
  );

  // A new target: start fresh (and run, for Test).
  const key = target ? `${target.kind}:${'id' in target ? target.id : target.kind === 'voice' ? `${target.scope}:${target.provider ? `${target.provider.kind}_${target.provider.id}` : 'chain'}` : target.provider}` : null;
  useEffect(() => {
    if (!target) {
      seq.current += 1;
      setReport(null);
      setRunning(false);
      setShowHistory(false);
      setIncludeHost(false);
      setError(null);
      return;
    }
    void loadHistory(target);
    if (runOnOpen) void run(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per target
  }, [key]);

  // The last report, when the panel opens without running.
  useEffect(() => {
    if (target && !runOnOpen && !report && !running && history[0]) show(history[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- when the history arrives
  }, [history]);

  const expected = target ? expectedStages(target) : [];
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setCurrent((c) => Math.min(c + 1, Math.max(0, expected.length - 1))), STEP_MS);
    return () => clearInterval(timer);
  }, [running, expected.length]);

  // The first failing stage is scrolled into view once it is shown.
  useEffect(() => {
    problemRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [report]);

  const copy = async () => {
    if (!report || !target) return;
    try {
      await navigator.clipboard.writeText(reportText(report, target, { includeHost }));
      toast('Report copied');
    } catch {
      toast('The report could not be copied', 'warning');
    }
  };

  const toggle = (id: string) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const problem = report ? firstProblem(report) : null;
  const headline = report && target ? reportProblem(report, target, Boolean(actions.canAdmin)) : null;
  const capabilityStages = report ? report.stages.filter((s) => s.id.startsWith('capability:')) : [];
  const grouped = headline?.sameCause === true;
  const stageItem = (s: DiagnosticReport['stages'][number]) => (
    <StageItem key={s.id} ref={!grouped && problem?.id === s.id ? problemRef : undefined} stage={s} expanded={expanded.has(s.id)} onToggle={() => toggle(s.id)} actions={actions} />
  );
  const viewingOld = report !== null && history[0] !== undefined && report.id !== history[0].id && !running;

  return (
    <Dialog
      open={target !== null}
      onClose={onClose}
      fullScreen={sheet}
      aria-labelledby={titleId}
      sx={sheet ? undefined : { '& .MuiDialog-container': { justifyContent: 'flex-end' }, '& .MuiDialog-paper': { m: 0, height: '100%', maxHeight: '100%', width: 480, maxWidth: '100%', borderRadius: 0 } }}
    >
      <DialogTitle id={titleId} sx={{ pr: 7, overflowWrap: 'anywhere' }}>
        Test of {target?.name ?? ''}
        <IconButton aria-label="Close" onClick={onClose} sx={{ position: 'absolute', right: 8, top: 8, minWidth: 44, minHeight: 44 }}>
          <CloseIcon />
        </IconButton>
      </DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2}>
          {note && (
            <Typography variant="body2" color="text.secondary">
              {note}
            </Typography>
          )}
          <Box role="status" aria-live="polite" sx={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {announce}
          </Box>
          {running && <Typography variant="body2">Checking… this takes up to 20 seconds.</Typography>}
          {error && <Alert severity="error">{error}</Alert>}
          {report && !running && (
            <Alert severity={report.overall === 'fail' ? 'error' : report.overall === 'warn' ? 'warning' : report.overall === 'pass' ? 'success' : 'info'} data-testid="diagnostics-summary">
              {headline ? (
                <Stack spacing={1}>
                  <Typography variant="body1" sx={{ fontWeight: 600, overflowWrap: 'anywhere' }} data-testid="diagnostics-headline">
                    {headline.headline}
                  </Typography>
                  <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                    {headline.fix}
                  </Typography>
                  {headline.note && (
                    <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                      {headline.note}
                    </Typography>
                  )}
                  <FixButton problem={headline} target={target!} actions={actions} onTest={() => target && void run(target)} />
                  <Typography variant="caption" color="text.secondary">
                    {OVERALL_WORDS[report.overall]} · <RelativeTime iso={report.finishedAt} prefix="checked " />
                  </Typography>
                </Stack>
              ) : (
                <>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {OVERALL_WORDS[report.overall]} · <RelativeTime iso={report.finishedAt} prefix="checked " />
                  </Typography>
                  <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                    {summarySentence(report)}
                  </Typography>
                </>
              )}
            </Alert>
          )}
          {viewingOld && <Typography variant="body2" color="text.secondary">You are looking at an earlier report.</Typography>}
          {!running && !report && !error && history.length === 0 && target && !runOnOpen && (
            <Typography variant="body2" color="text.secondary">
              Not checked yet. Run a test to see each step.
            </Typography>
          )}
          {(running || report) && (
            <List aria-label="Steps of the test" disablePadding>
              {running
                ? expected.map((id, i) => <PendingStageItem key={id} id={id} current={i === current} />)
                : report!.stages.map((s) =>
                    grouped && s.id.startsWith('capability:') ? (
                      s.id === capabilityStages[0]?.id ? (
                        <GroupedStages key="capabilities" ref={problemRef} count={capabilityStages.length} chip={headline!.chip} open={expanded.has(GROUP_ID)} onToggle={() => toggle(GROUP_ID)}>
                          {capabilityStages.map(stageItem)}
                        </GroupedStages>
                      ) : null
                    ) : (
                      stageItem(s)
                    ),
                  )}
            </List>
          )}

          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
            <Button variant="contained" onClick={() => target && void run(target)} disabled={running || !target} sx={{ minHeight: 44 }}>
              {report || error || history.length > 0 ? 'Run again' : 'Run a test'}
            </Button>
            <Button variant="outlined" onClick={() => setShowHistory((v) => !v)} aria-expanded={showHistory} disabled={history.length === 0} sx={{ minHeight: 44 }}>
              History
            </Button>
            <Button variant="outlined" onClick={() => void copy()} disabled={!report || running} sx={{ minHeight: 44 }}>
              Copy report
            </Button>
          </Stack>
          {target && hasHost(target, report) && (
            <FormControlLabel control={<Checkbox checked={includeHost} onChange={(e) => setIncludeHost(e.target.checked)} />} label="Include the server's address in the copied report" sx={{ minHeight: 44 }} />
          )}
          {showHistory && history.length > 0 && (
            <Box>
              <Typography variant="subtitle2" component="h3">
                Last reports
              </Typography>
              <List aria-label="Last reports" dense>
                {history.map((h) => (
                  <ListItemButton key={h.id} selected={report?.id === h.id} onClick={() => show(h)} sx={{ minHeight: 44 }}>
                    <ListItemText primary={OVERALL_WORDS[h.overall]} secondary={<RelativeTime iso={h.finishedAt} />} />
                  </ListItemButton>
                ))}
              </List>
            </Box>
          )}
        </Stack>
      </DialogContent>
    </Dialog>
  );
}

const GROUP_ID = 'group:capabilities';
const TOUCH = { minHeight: 44 } as const;

/** The one button that fixes the headline's problem (E58.17), where one exists for this viewer. */
function FixButton({ problem, target, actions, onTest }: { problem: ReportProblem; target: DiagnosticTarget; actions: StageActions; onTest: () => void }) {
  const provider = 'provider' in target && typeof target.provider === 'string' ? target.provider : undefined;
  switch (problem.action) {
    case 'reconnect':
      return actions.onReconnect ? (
        <Button variant="contained" color="warning" onClick={actions.onReconnect} sx={{ alignSelf: 'flex-start', ...TOUCH }}>
          Reconnect
        </Button>
      ) : null;
    case 'test':
      return (
        <Button variant="outlined" onClick={onTest} sx={{ alignSelf: 'flex-start', ...TOUCH }}>
          Test again
        </Button>
      );
    case 'provider_console': {
      const url = provider ? providerConsoleUrl(provider, { data: problem.api ? { api: problem.api } : undefined }) : null;
      return url ? (
        <Button variant="contained" href={url} target="_blank" rel="noopener noreferrer" sx={{ alignSelf: 'flex-start', ...TOUCH }}>
          {provider === 'google' ? 'Open Google Cloud' : 'Open Microsoft Entra'}
        </Button>
      ) : null;
    }
    case 'admin_settings':
      return actions.adminHref ? (
        <Button variant="contained" component={RouterLink} to={actions.adminHref} sx={{ alignSelf: 'flex-start', ...TOUCH }}>
          Open admin settings
        </Button>
      ) : null;
    case 'change_capabilities':
      return actions.onCapabilities ? (
        <Button variant="outlined" onClick={actions.onCapabilities} sx={{ alignSelf: 'flex-start', ...TOUCH }}>
          Change what it can do
        </Button>
      ) : null;
    default:
      return null;
  }
}

/** Capability checks that all failed for one reason (E58.17): one line, the rows collapsed below it. */
const GroupedStages = forwardRef<HTMLLIElement, { count: number; chip: string; open: boolean; onToggle: () => void; children: ReactNode }>(function GroupedStages({ count, chip, open, onToggle, children }, ref) {
  const id = useId();
  return (
    <ListItem ref={ref} disablePadding divider sx={{ display: 'block' }} data-testid="stage-group" data-status="fail">
      <Button
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={id}
        color="inherit"
        fullWidth
        sx={{ justifyContent: 'flex-start', textAlign: 'left', textTransform: 'none', py: 1.25, px: 1, minHeight: 44, gap: 1.5 }}
        endIcon={open ? <ExpandLessIcon aria-hidden /> : <ExpandMoreIcon aria-hidden />}
      >
        <ErrorOutlineIcon color="error" aria-hidden />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="body2" component="span" sx={{ display: 'block', fontWeight: 500, overflowWrap: 'anywhere' }}>
            All {count} checks failed for the same reason
          </Typography>
          <Typography variant="caption" component="span" color="error.main">
            {chip} · {open ? 'Hide the checks' : 'Show the checks'}
          </Typography>
        </Box>
      </Button>
      <Collapse in={open} id={id} unmountOnExit>
        <List disablePadding aria-label="The checks" sx={{ pl: 2 }}>
          {children}
        </List>
      </Collapse>
    </ListItem>
  );
});
