import { Chip, Divider, FormControl, FormControlLabel, FormHelperText, FormLabel, Paper, Radio, RadioGroup, Stack, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useId, useState } from 'react';

import { getPolicyAgentMode, MODE_LABELS, putPolicyAgentMode, type PolicyAgentMode, type PolicyAgentModeSetting } from './api';
import { useDecisionModelStatus } from './DecisionModelStatusProvider';
import { effectiveLine } from './TaskAgentModeControl';
import { ErrorBanner, toast, useApiAction } from '../ui';

/** The toggle, then "Compare with today's agent" under it (E62.8, moved to the policy in E62.16). */
const TOGGLE: { value: PolicyAgentModeSetting; label: string; help: string }[] = [
  { value: 'default', label: 'Use my default', help: 'Runs the way your settings say.' },
  { value: 'decision_model', label: 'On', help: 'The decision model takes routine steps; the AI model plans and decides the rest.' },
  { value: 'standard', label: 'Off', help: "Today's agent: the AI model decides every step." },
];
const COMPARE = { value: 'compare' as const, label: "Compare with today's agent", help: "A task's runs take turns: one with the decision model, the next with today's agent, so you can compare them." };

/**
 * A policy's "Agent" section (E62.16, #1452): the decision model toggle (Use my default · On · Off) and "Compare with today's agent", for
 * every run under this policy: a task's, a chat's or a one-off run's. It is the user's own setting, not an edit of the policy, so a built-in
 * policy shows it too and the policy's version does not change; it saves on its own through `PUT /api/agent-policies/{id}/decision-model`.
 * Shown only while the administrator's switch AND the user's own are on; otherwise it renders nothing and the stored value is kept.
 */
export function PolicyAgentModeControl({ policyId, mt, mb }: { policyId: string; /** Space above it, when it renders. */ mt?: number; /** Space below it. */ mb?: number }) {
  const { api, viewer } = usePlatformHost();
  const { status } = useDecisionModelStatus();
  const uid = useId();
  const on = status?.adminEnabled === true && status.enabled === true;
  const canRead = viewer.hasPermission('agent_policies:read');
  const canWrite = viewer.hasPermission('agent_policies:write');
  const action = useApiAction('Could not change the agent mode');
  const [mode, setMode] = useState<PolicyAgentMode | null>(null);

  const load = useCallback(async () => {
    try {
      setMode(await getPolicyAgentMode(api, policyId));
    } catch {
      setMode(null);
    }
  }, [api, policyId]);
  useEffect(() => {
    if (on && canRead) void load();
    else setMode(null);
  }, [on, canRead, load]);

  if (!on || !canRead || mode === null) return null;
  const choose = async (next: PolicyAgentModeSetting) => {
    const saved = await action.run('mode', () => putPolicyAgentMode(api, policyId, { agentMode: next }));
    if (!saved) return;
    setMode(saved);
    toast('Agent mode saved');
  };
  const busy = !canWrite || action.busy !== null;
  const option = (c: { value: PolicyAgentModeSetting; label: string; help: string }) => (
    <Stack key={c.value} sx={{ mb: 0.5 }}>
      <FormControlLabel value={c.value} control={<Radio />} label={c.label} sx={{ minHeight: 44, mr: 0 }} />
      <FormHelperText sx={{ mt: -0.75, ml: 4 }}>{c.help}</FormHelperText>
    </Stack>
  );

  return (
    <Paper variant="outlined" component="section" aria-labelledby={`${uid}-title`} sx={{ p: 2, minWidth: 0, mt, mb }} data-testid="policy-agent-mode">
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5, mb: 0.5 }}>
        <Typography id={`${uid}-title`} variant="h6" component="h2">
          Agent
        </Typography>
        <Chip size="small" color={mode.effective.mode === 'standard' ? 'default' : 'primary'} variant={mode.effective.mode === 'standard' ? 'outlined' : 'filled'} label={MODE_LABELS[mode.effective.mode]} data-testid="policy-agent-mode-chip" />
        <Chip size="small" variant="outlined" label="Experimental" />
      </Stack>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1, overflowWrap: 'anywhere' }} data-testid="policy-agent-mode-effective">
        Runs with this policy: {effectiveLine(mode, mode.policyName)}. Your own setting: the policy itself does not change.
      </Typography>
      <FormControl component="fieldset" disabled={busy} sx={{ minWidth: 0 }}>
        <FormLabel component="legend" sx={{ typography: 'body2' }}>
          Decision model
        </FormLabel>
        <RadioGroup value={mode.agentMode} onChange={(e) => void choose(e.target.value as PolicyAgentModeSetting)}>
          {TOGGLE.map(option)}
          <Divider sx={{ my: 0.5 }} />
          {option(COMPARE)}
        </RadioGroup>
      </FormControl>
      <ErrorBanner error={action.error} onClose={action.clearError} />
    </Paper>
  );
}
