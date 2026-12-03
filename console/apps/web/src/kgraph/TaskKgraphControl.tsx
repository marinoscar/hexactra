import { Alert, Button, Chip, FormControl, FormControlLabel, FormHelperText, FormLabel, Link, Paper, Radio, RadioGroup, Stack, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useId, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';

import { getKgStatus, getTaskKgraph, putTaskKgraph, type KgMode, type KgStatus, type TaskKgraph } from './api';
import { MODE_CHOICES, modeChip, offReason } from './labels';
import { ErrorBanner, toast, useApiAction } from '../ui';

/**
 * A task's "Knowledge Graph" control (E46.20): AI only, Learn only, Learn and reuse, each with one line of help. Saved through
 * `PUT /api/tasks/{id}/kgraph` (the task routes are untouched). Disabled with the reason while the deployment's or the owner's switch
 * is off; the stored mode is kept. Renders nothing for a viewer without `kgraph:read`, so a task page without the feature is unchanged.
 * #1031: a task the owner never set is Learn only; the chip next to the title says what the next run does. The pages render it near the top.
 */
export function TaskKgraphControl({ taskId, mt, mb }: { taskId: string; /** Space above it, when it renders. */ mt?: number; /** Space below it. */ mb?: number }) {
  const { api, viewer } = usePlatformHost();
  const uid = useId();
  const canRead = viewer.hasPermission('kgraph:read');
  const canWrite = viewer.hasPermission('kgraph:write');
  const action = useApiAction('Could not change the Knowledge Graph setting');
  const [status, setStatus] = useState<KgStatus | null>(null);
  const [mode, setMode] = useState<KgMode | null>(null);
  const [auto, setAuto] = useState<TaskKgraph['autoReuse']>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const [s, t] = await Promise.all([getKgStatus(api), getTaskKgraph(api, taskId)]);
      setStatus(s);
      setMode(t.mode);
      setAuto(t.autoReuse ?? null);
    } catch {
      setFailed(true);
    }
  }, [api, taskId]);
  useEffect(() => {
    if (canRead) void load();
  }, [canRead, load]);

  if (!canRead || failed || mode === null) return null;
  const reason = offReason(status);
  const chip = modeChip(mode, Boolean(reason));
  const choose = async (next: KgMode, done = 'Knowledge Graph setting saved') => {
    const saved = await action.run('mode', () => putTaskKgraph(api, taskId, next));
    if (!saved) return;
    setMode(saved.mode);
    setAuto(saved.autoReuse ?? null);
    toast(done);
  };
  const busy = Boolean(reason) || !canWrite || action.busy !== null;

  return (
    <Paper variant="outlined" component="section" aria-labelledby={`${uid}-title`} sx={{ p: 2, minWidth: 0, mt, mb, borderColor: reason || mode === 'off' ? undefined : 'primary.main' }} data-testid="task-kgraph">
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5, mb: 0.5 }}>
        <Typography id={`${uid}-title`} variant="h6" component="h2">
          Knowledge Graph
        </Typography>
        <Chip size="small" color={chip.color} variant={chip.color === 'default' ? 'outlined' : 'filled'} label={chip.label} data-testid="task-kgraph-chip" />
      </Stack>
      <FormControl component="fieldset" disabled={busy} sx={{ minWidth: 0 }}>
        <FormLabel component="legend" sx={{ typography: 'body2' }}>
          How this task&apos;s runs use what was learned
        </FormLabel>
        <RadioGroup value={mode} onChange={(e) => void choose(e.target.value as KgMode)}>
          {MODE_CHOICES.map((c) => (
            <Stack key={c.value} sx={{ mb: 0.5 }}>
              <FormControlLabel value={c.value} control={<Radio />} label={c.label} sx={{ minHeight: 44, mr: 0 }} />
              <FormHelperText sx={{ mt: -0.75, ml: 4 }}>{c.help}</FormHelperText>
            </Stack>
          ))}
        </RadioGroup>
      </FormControl>
      {!reason && auto?.state === 'switched' && mode === 'reuse' && (
        <Alert
          severity="success"
          sx={{ mt: 1 }}
          data-testid="task-kgraph-auto-switched"
          action={
            <Button color="inherit" size="small" disabled={busy} onClick={() => void choose('learn', 'Back to Learn only')} sx={{ minHeight: 44 }}>
              Undo
            </Button>
          }
        >
          Now replays its learned steps (version {auto.versionNumber}): its last two runs did the same steps cleanly, and none sends, pays or uploads. Its next run checks them first.
        </Alert>
      )}
      {!reason && auto?.state === 'ready' && mode === 'learn' && (
        <Alert severity="info" sx={{ mt: 1 }} data-testid="task-kgraph-auto-ready">
          <Typography variant="subtitle2" component="p">
            Ready to reuse: review and switch
          </Typography>
          <Typography variant="body2">
            Version {auto.versionNumber} did the same steps on its last two runs. It has {auto.reasons.join(', ') || 'a step that commits something'}, so it does not switch by itself.
          </Typography>
          <Stack direction="row" spacing={1} sx={{ mt: 1, flexWrap: 'wrap', rowGap: 1 }}>
            <Button component={RouterLink} to="/kgraph" size="small" variant="outlined" sx={{ minHeight: 44 }}>
              Review steps
            </Button>
            <Button size="small" variant="contained" disabled={busy} onClick={() => void choose('reuse', 'Switched to Learn and reuse')} sx={{ minHeight: 44 }}>
              Switch to Learn and reuse
            </Button>
          </Stack>
        </Alert>
      )}
      {reason && (
        <Alert severity="info" sx={{ mt: 1 }}>
          {reason}
        </Alert>
      )}
      {!reason && mode !== 'off' && (
        <Typography variant="body2" sx={{ mt: 1 }}>
          <Link component={RouterLink} to="/kgraph">
            See what was learned
          </Link>
        </Typography>
      )}
      <ErrorBanner error={action.error} onClose={action.clearError} />
    </Paper>
  );
}
