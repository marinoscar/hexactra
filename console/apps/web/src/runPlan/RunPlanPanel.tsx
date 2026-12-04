// The run plan on the run page (E60.3, #1335): the checklist the agent keeps (E60.1), with each item's status, live while the run works.
// - Progress in the heading ("4 of 9 done · Reading Experience"); collapsible, open by default.
// - Each item: its mark (pending, doing, done, blocked), its text, a blocked item's reason, and the steps it covered: a link that scrolls
//   the timeline to the item's first step.
// - Once the run ended, items left open are flagged "Not done".
// - The plan's history: its `plan` steps ("Plan changed at step 12: …"), folded.
// - Live (#1355): the stream brings each plan change; the item in progress spins, the bar shows done and in progress, and a Live mark
//   says the panel updates on its own. Animations stop for reduced motion.
// The plan is data the agent wrote, masked by the server; nothing here acts on it. No plan, no panel: the page is as before.
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import PlayCircleOutlineIcon from '@mui/icons-material/PlayCircleOutlined';
import RadioButtonUncheckedIcon from '@mui/icons-material/RadioButtonUnchecked';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import { Box, Button, Chip, CircularProgress, Collapse, IconButton, LinearProgress, List, ListItem, ListItemIcon, ListItemText, Paper, Stack, Typography } from '@mui/material';
import { useId, useState } from 'react';

import { LiveMark } from '../components/RunTimeBreakdown';
import type { RunPlan, RunPlanItem, RunPlanStatus } from '../types/runs';

const STATUS_TEXT: Record<RunPlanStatus, string> = { pending: 'To do', doing: 'In progress', done: 'Done', blocked: 'Blocked' };

function Mark({ status, live }: { status: RunPlanStatus; live: boolean }) {
  if (status === 'done') return <CheckCircleIcon fontSize="small" color="success" />;
  if (status === 'blocked') return <WarningAmberIcon fontSize="small" color="warning" />;
  if (status === 'doing' && live) return <CircularProgress size={18} thickness={5} data-testid="plan-doing-spinner" aria-hidden sx={{ m: '1px', '@media (prefers-reduced-motion: reduce)': { animation: 'none' } }} />;
  if (status === 'doing') return <PlayCircleOutlineIcon fontSize="small" color="action" />;
  return <RadioButtonUncheckedIcon fontSize="small" color="disabled" />;
}

/** "4 of 9 done · Reading Experience": the progress and, while one is in progress, the current item. */
export function planProgressText(plan: RunPlan): string {
  const current = plan.items.find((i) => i.status === 'doing');
  return `${plan.done} of ${plan.total} done${current ? ` · ${current.text}` : ''}`;
}

/** The steps an item covered, as words, or null before it started. */
export function stepsText(item: RunPlanItem): string | null {
  if (item.startSeq === null) return null;
  if (item.endSeq === null || item.endSeq === item.startSeq) return item.endSeq === null ? `from step ${item.startSeq}` : `step ${item.startSeq}`;
  return `steps ${item.startSeq}–${item.endSeq}`;
}

function scrollToStep(seq: number) {
  const el = document.querySelector(`[data-testid="step-${seq}"]`);
  if (el instanceof HTMLElement) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.focus?.({ preventScroll: true });
  }
}

export interface RunPlanPanelProps {
  plan: RunPlan | null | undefined;
  /** The run is still working: the item in progress is highlighted and nothing is flagged as not done. */
  live: boolean;
  /** The run's steps: the `plan` ones are the plan's history. */
  steps?: readonly { seq: number; kind: string; summary: string }[];
}

export function RunPlanPanel({ plan, live, steps = [] }: RunPlanPanelProps) {
  const [open, setOpen] = useState(true);
  const [history, setHistory] = useState(false);
  const uid = useId();
  if (!plan || plan.items.length === 0) return null;
  const changes = steps.filter((s) => s.kind === 'plan');
  const value = plan.total ? Math.round((plan.done / plan.total) * 100) : 0;
  // While live, the buffer shows the item in progress on top of what is done.
  const doing = live ? plan.items.filter((i) => i.status === 'doing').length : 0;
  const buffer = plan.total ? Math.round(((plan.done + doing) / plan.total) * 100) : 0;
  return (
    <Paper variant="outlined" component="section" aria-labelledby={`${uid}-title`} data-testid="run-plan" sx={{ p: 1.5, my: 2 }}>
      <Stack direction="row" sx={{ alignItems: 'center', gap: 1 }}>
        <Box sx={{ flexGrow: 1, minWidth: 0 }}>
          <Stack direction="row" sx={{ alignItems: 'center', gap: 1.5 }}>
            <Typography variant="subtitle2" component="h2" id={`${uid}-title`}>
              Plan
            </Typography>
            {live && <LiveMark />}
          </Stack>
          <Typography variant="body2" color="text.secondary" data-testid="run-plan-progress" sx={{ overflowWrap: 'anywhere' }}>
            {planProgressText(plan)}
          </Typography>
        </Box>
        <IconButton aria-label={open ? 'Hide the plan' : 'Show the plan'} aria-expanded={open} aria-controls={`${uid}-body`} onClick={() => setOpen((o) => !o)} sx={{ width: 44, height: 44 }}>
          {open ? <ExpandLessIcon /> : <ExpandMoreIcon />}
        </IconButton>
      </Stack>
      <LinearProgress
        variant={live && doing ? 'buffer' : 'determinate'}
        value={value}
        {...(live && doing ? { valueBuffer: buffer } : {})}
        aria-label={`${plan.done} of ${plan.total} plan items done`}
        data-testid="run-plan-bar"
        sx={{ mt: 1, height: 6, borderRadius: 1, '& .MuiLinearProgress-dashed': { '@media (prefers-reduced-motion: reduce)': { animation: 'none' } } }}
      />
      <Collapse in={open} id={`${uid}-body`}>
        <List dense disablePadding sx={{ mt: 1 }}>
          {plan.items.map((item) => {
            const steps = stepsText(item);
            const notDone = !live && (item.status === 'pending' || item.status === 'doing');
            const current = live && item.status === 'doing';
            return (
              <ListItem key={item.id} disableGutters data-testid={`plan-item-${item.id}`} data-status={item.status} aria-current={current ? 'step' : undefined} sx={{ alignItems: 'flex-start', px: 1, borderRadius: 1, bgcolor: current ? 'action.selected' : undefined }}>
                <ListItemIcon sx={{ minWidth: 32, mt: 0.5 }} aria-label={STATUS_TEXT[item.status]}>
                  <Mark status={item.status} live={live} />
                </ListItemIcon>
                <ListItemText
                  primary={
                    <Box component="span" sx={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, overflowWrap: 'anywhere' }}>
                      <span>{item.text}</span>
                      {notDone && <Chip size="small" color="warning" variant="outlined" label="Not done" />}
                    </Box>
                  }
                  secondary={
                    (item.note || steps) && (
                      <Box component="span" sx={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
                        {item.note && <span>{item.note}</span>}
                        {steps && item.startSeq !== null && (
                          <Button size="small" variant="text" onClick={() => scrollToStep(item.startSeq!)} sx={{ p: 0, minWidth: 0, minHeight: 0, textTransform: 'none' }}>
                            {steps}
                          </Button>
                        )}
                      </Box>
                    )
                  }
                  slotProps={{ secondary: { component: 'span' } }}
                />
              </ListItem>
            );
          })}
        </List>
        {changes.length > 0 && (
          <Box sx={{ mt: 1 }}>
            <Button size="small" onClick={() => setHistory((h) => !h)} aria-expanded={history} endIcon={history ? <ExpandLessIcon /> : <ExpandMoreIcon />} sx={{ textTransform: 'none' }}>
              Plan history ({changes.length})
            </Button>
            <Collapse in={history} unmountOnExit>
              <List dense disablePadding>
                {changes.map((c) => (
                  <ListItem key={c.seq} disableGutters sx={{ px: 1 }}>
                    <ListItemText primary={`Step ${c.seq}: ${c.summary}`} slotProps={{ primary: { variant: 'body2', sx: { overflowWrap: 'anywhere' } } }} />
                  </ListItem>
                ))}
              </List>
            </Collapse>
          </Box>
        )}
      </Collapse>
    </Paper>
  );
}
