import { Chip, Divider, FormControl, FormControlLabel, FormHelperText, FormLabel, Paper, Radio, RadioGroup, Stack, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useId, useState } from 'react';

import { getTaskAgentMode, MODE_LABELS, putTaskAgentMode, type TaskAgentMode, type TaskAgentModeSetting } from './api';
import { useDecisionModelStatus } from './DecisionModelStatusProvider';
import { TaskCompareControl } from './TaskCompareControl';
import { ErrorBanner, toast, useApiAction } from '../ui';

/** The toggle, then "Compare with today's agent" under it (E62.8). */
const TOGGLE: { value: TaskAgentModeSetting; label: string; help: string }[] = [
  { value: 'default', label: 'Use my default', help: 'Runs the way your settings say.' },
  { value: 'decision_model', label: 'On', help: 'The decision model takes routine steps; the AI model plans and decides the rest.' },
  { value: 'standard', label: 'Off', help: "Today's agent: the AI model decides every step." },
];
const COMPARE = { value: 'compare' as const, label: "Compare with today's agent", help: 'Runs take turns: one with the decision model, the next with today\'s agent, so you can compare them.' };

/** Where the effective mode comes from, in words. */
export function effectiveLine(t: Pick<TaskAgentMode, 'effective'>): string {
  const mode = MODE_LABELS[t.effective.mode];
  if (t.effective.source === 'user') return `${mode}, from your settings`;
  if (t.effective.source === 'task') return `${mode}, from this task`;
  return t.effective.reason === 'no_key' ? `${mode}: the decision model has no key yet` : `${mode}: the decision model is off`;
}

/**
 * A task's "Agent" section (E62.8, #1403): the decision model toggle (Use my default · On · Off) and "Compare with today's agent" under
 * it, saved on its own through `PUT /api/tasks/{id}/decision-model` (the task routes are untouched). Shown only while the administrator's
 * switch AND the owner's own are on; otherwise it renders nothing and the stored value is kept. The line under the title says what the
 * next run takes and where that comes from. Under it, Compare now with Safe to run twice (E62.12, `TaskCompareControl`).
 */
export function TaskAgentModeControl({ taskId, mt, mb }: { taskId: string; /** Space above it, when it renders. */ mt?: number; /** Space below it. */ mb?: number }) {
  const { api, viewer } = usePlatformHost();
  const { status } = useDecisionModelStatus();
  const uid = useId();
  const on = status?.adminEnabled === true && status.enabled === true;
  const canRead = viewer.hasPermission('tasks:read');
  const canWrite = viewer.hasPermission('tasks:write');
  const canRun = viewer.hasPermission('runs:write');
  const action = useApiAction('Could not change the agent mode');
  const [mode, setMode] = useState<TaskAgentMode | null>(null);

  const load = useCallback(async () => {
    try {
      setMode(await getTaskAgentMode(api, taskId));
    } catch {
      setMode(null);
    }
  }, [api, taskId]);
  useEffect(() => {
    if (on && canRead) void load();
    else setMode(null);
  }, [on, canRead, load]);

  if (!on || !canRead || mode === null) return null;
  const choose = async (next: TaskAgentModeSetting) => {
    const saved = await action.run('mode', () => putTaskAgentMode(api, taskId, { agentMode: next }));
    if (!saved) return;
    setMode(saved);
    toast('Agent mode saved');
  };
  const busy = !canWrite || action.busy !== null;
  const option = (c: { value: TaskAgentModeSetting; label: string; help: string }) => (
    <Stack key={c.value} sx={{ mb: 0.5 }}>
      <FormControlLabel value={c.value} control={<Radio />} label={c.label} sx={{ minHeight: 44, mr: 0 }} />
      <FormHelperText sx={{ mt: -0.75, ml: 4 }}>{c.help}</FormHelperText>
    </Stack>
  );

  return (
    <Paper variant="outlined" component="section" aria-labelledby={`${uid}-title`} sx={{ p: 2, minWidth: 0, mt, mb }} data-testid="task-agent-mode">
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5, mb: 0.5 }}>
        <Typography id={`${uid}-title`} variant="h6" component="h2">
          Agent
        </Typography>
        <Chip size="small" color={mode.effective.mode === 'standard' ? 'default' : 'primary'} variant={mode.effective.mode === 'standard' ? 'outlined' : 'filled'} label={MODE_LABELS[mode.effective.mode]} data-testid="task-agent-mode-chip" />
        <Chip size="small" variant="outlined" label="Experimental" />
      </Stack>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1, overflowWrap: 'anywhere' }} data-testid="task-agent-mode-effective">
        Next run: {effectiveLine(mode)}
      </Typography>
      <FormControl component="fieldset" disabled={busy} sx={{ minWidth: 0 }}>
        <FormLabel component="legend" sx={{ typography: 'body2' }}>
          Decision model
        </FormLabel>
        <RadioGroup value={mode.agentMode} onChange={(e) => void choose(e.target.value as TaskAgentModeSetting)}>
          {TOGGLE.map(option)}
          <Divider sx={{ my: 0.5 }} />
          {option(COMPARE)}
        </RadioGroup>
      </FormControl>
      {/* Compare now (E62.12): only while the decision model is available (both switches on and a key). */}
      {mode.effective.source !== 'forced_standard' && <TaskCompareControl taskId={taskId} mode={mode} onMode={setMode} canWrite={canWrite} canRun={canRun} />}
      <ErrorBanner error={action.error} onClose={action.clearError} />
    </Paper>
  );
}
