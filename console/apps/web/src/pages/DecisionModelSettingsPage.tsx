import { Alert, Box, FormControl, FormControlLabel, FormLabel, Paper, Radio, RadioGroup, Stack, Switch, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useId, useState } from 'react';

import { getDecisionModelMe, putDecisionModelMe, type DecisionModelMe, type DecisionModelMode } from '../decisionModel/api';
import { useDecisionModelStatus } from '../decisionModel/DecisionModelStatusProvider';
import { CardSkeleton, ErrorBanner, PageContainer, PageHeader, toast, useApiAction } from '../ui';
import { AdminSetupHint } from '../ui/AdminSetupHint';

const MODES: { value: DecisionModelMode; label: string; help: string }[] = [
  { value: 'standard', label: 'Standard', help: "Today's agent decides every step." },
  { value: 'decision_model', label: 'Decision model', help: 'A fast decision model takes routine steps; anything unclear goes to the agent.' },
  { value: 'compare', label: 'Compare', help: 'Runs alternate between the two, so you can compare them.' },
];

/**
 * `/settings/decision-model` (E62.15, #1412): the owner's own switch (off by default) and their default way of running (Standard by
 * default), shown only while the switch is on. The card is hidden while the administrator's switch is off (`decisionModel` feature).
 * `GET|PUT /api/me/decision-model` (`user_settings:read` / `:write`).
 */
export function DecisionModelSettingsPage() {
  const { api, viewer } = usePlatformHost();
  const uid = useId();
  const shell = useDecisionModelStatus();
  const action = useApiAction();
  const canWrite = viewer.hasPermission('user_settings:write');
  const [status, setStatus] = useState<DecisionModelMe | null>(null);
  const { setError } = action;

  const load = useCallback(async () => {
    try {
      setStatus(await getDecisionModelMe(api));
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Could not load the decision model settings');
    }
  }, [api, setError]);
  useEffect(() => {
    void load();
  }, [load]);

  const change = async (patch: Partial<Pick<DecisionModelMe, 'enabled' | 'defaultMode'>>, done: string) => {
    const s = await action.run('save', () => putDecisionModelMe(api, patch), 'Could not change the setting');
    if (!s) return;
    setStatus(s);
    toast(done);
    await shell.refresh();
  };

  return (
    <PageContainer width="narrow">
      <PageHeader title="Decision model" subtitle="A second way to run: a fast decision model takes the routine steps, and the agent's model the rest. Experimental." back={{ to: '/settings', label: 'Settings' }} />
      <ErrorBanner error={action.error} onClose={action.clearError} />
      {!status && !action.error && <CardSkeleton />}
      {status && !status.adminEnabled && (
        <Alert severity="info" data-testid="dm-admin-off">
          Your administrator has not turned on the decision model, so every run is Standard. Your choices are kept.
          <AdminSetupHint permission="system_settings:read" to="/admin/settings/decision-model" page="Decision model for everyone" action="Turn it on" />
        </Alert>
      )}
      {status && status.adminEnabled && (
        <Paper variant="outlined" sx={{ p: { xs: 2, sm: 3 } }}>
          <Stack spacing={2}>
            <Box>
              <FormControlLabel
                control={<Switch checked={status.enabled} disabled={!canWrite || action.busy !== null} onChange={(e) => void change({ enabled: e.target.checked }, e.target.checked ? 'Decision model turned on for your runs' : 'Decision model turned off: your runs are Standard')} />}
                label="Use the decision model"
                sx={{ minHeight: 44 }}
              />
              <Typography variant="body2" color="text.secondary">
                Off by default. Turning it off makes all your runs Standard and keeps your policies&apos; choices.
              </Typography>
            </Box>
            {!status.available && (
              <Alert severity="warning">The decision model is not ready on this console yet (it has no key), so your runs stay Standard.</Alert>
            )}
            {status.enabled && (
              <FormControl component="fieldset">
                <FormLabel component="legend" id={`${uid}-mode`}>
                  Default way of running
                </FormLabel>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                  For every run whose policy says &quot;Use my default&quot;: tasks, one-off runs, and runs started from chat, an AI app or MCP.
                </Typography>
                <RadioGroup aria-labelledby={`${uid}-mode`} value={status.defaultMode} onChange={(e) => void change({ defaultMode: e.target.value as DecisionModelMode }, 'Default way of running saved')}>
                  {MODES.map((m) => (
                    <FormControlLabel
                      key={m.value}
                      value={m.value}
                      disabled={!canWrite || action.busy !== null}
                      control={<Radio />}
                      label={
                        <Box sx={{ py: 0.5 }}>
                          <Typography variant="body1">{m.label}</Typography>
                          <Typography variant="body2" color="text.secondary">
                            {m.help}
                          </Typography>
                        </Box>
                      }
                      sx={{ minHeight: 44, alignItems: 'flex-start', '& .MuiRadio-root': { mt: 0.25 } }}
                    />
                  ))}
                </RadioGroup>
              </FormControl>
            )}
          </Stack>
        </Paper>
      )}
    </PageContainer>
  );
}
