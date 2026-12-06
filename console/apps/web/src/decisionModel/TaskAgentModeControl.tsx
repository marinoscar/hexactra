import { Chip, Link, Paper, Stack, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useId, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';

import { getTaskAgentMode, MODE_LABELS, type EffectiveAgentMode, type TaskAgentMode } from './api';
import { useDecisionModelStatus } from './DecisionModelStatusProvider';
import { TaskCompareControl } from './TaskCompareControl';

/** Where the effective mode comes from, in words: "Decision model, from the Balanced policy". */
export function effectiveLine(t: { effective: EffectiveAgentMode }, policyName?: string): string {
  const mode = MODE_LABELS[t.effective.mode];
  if (t.effective.source === 'user') return `${mode}, from your settings`;
  if (t.effective.source === 'policy') return policyName ? `${mode}, from the ${policyName} policy` : `${mode}, from its policy`;
  return t.effective.reason === 'no_key' ? `${mode}: the decision model has no key yet` : `${mode}: the decision model is off`;
}

/** The policy editor's address (a built-in's reference is encoded as the policies page does). */
const policyPath = (id: string) => `/settings/agent-policies/${encodeURIComponent(id)}`;

/**
 * A task's "Agent" section (E62.8, #1403; E62.16, #1452): what the next run takes and where that comes from ("Decision model, from the
 * Balanced policy"). The task has no agent mode of its own: the mode is set on the policy (its page's Agent control), so this links there.
 * Under it, Compare now with Safe to run twice (E62.12, `TaskCompareControl`), saved through `PUT /api/tasks/{id}/decision-model`. Shown
 * only while the administrator's switch AND the owner's own are on; otherwise it renders nothing.
 */
export function TaskAgentModeControl({ taskId, mt, mb }: { taskId: string; /** Space above it, when it renders. */ mt?: number; /** Space below it. */ mb?: number }) {
  const { api, viewer } = usePlatformHost();
  const { status } = useDecisionModelStatus();
  const uid = useId();
  const on = status?.adminEnabled === true && status.enabled === true;
  const canRead = viewer.hasPermission('tasks:read');
  const canWrite = viewer.hasPermission('tasks:write');
  const canRun = viewer.hasPermission('runs:write');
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
  return (
    <Paper variant="outlined" component="section" aria-labelledby={`${uid}-title`} sx={{ p: 2, minWidth: 0, mt, mb }} data-testid="task-agent-mode">
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5, mb: 0.5 }}>
        <Typography id={`${uid}-title`} variant="h6" component="h2">
          Agent
        </Typography>
        <Chip size="small" color={mode.effective.mode === 'standard' ? 'default' : 'primary'} variant={mode.effective.mode === 'standard' ? 'outlined' : 'filled'} label={MODE_LABELS[mode.effective.mode]} data-testid="task-agent-mode-chip" />
        <Chip size="small" variant="outlined" label="Experimental" />
      </Stack>
      <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }} data-testid="task-agent-mode-effective">
        Next run: {effectiveLine(mode, mode.policy.name)}
      </Typography>
      {mode.effective.source !== 'forced_standard' && viewer.hasPermission('agent_policies:read') && (
        <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
          <Link component={RouterLink} to={policyPath(mode.policy.id)} data-testid="task-agent-mode-policy">
            Set the decision model on the {mode.policy.name} policy
          </Link>
        </Typography>
      )}
      {/* Compare now (E62.12): only while the decision model is available (both switches on and a key). */}
      {mode.effective.source !== 'forced_standard' && <TaskCompareControl taskId={taskId} mode={mode} onMode={setMode} canWrite={canWrite} canRun={canRun} />}
    </Paper>
  );
}
