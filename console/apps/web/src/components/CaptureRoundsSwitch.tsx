import { FormControlLabel, FormHelperText, Switch } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import type { PlatformApiClient } from '@marinoscar/platform-web/core';
import { useEffect, useState } from 'react';

export const CAPTURE_ROUNDS_LABEL = 'Help improve the agent: keep a masked record of what the agent saw';
export const CAPTURE_ROUNDS_HELP =
  'For each step of your runs, keeps the list of buttons and links the agent was shown, the page address without its query and the plan step it was on, masked like a run trace. Never a screenshot, what you or the agent typed, a secret or what a field holds. Deleted with the run. Off by default.';

type Doc = { decisionModel?: { captureRounds?: boolean } | null };

/** Whether the owner keeps the masked round record (`decisionModel.captureRounds` of the user settings, off by default; E62.3). */
export async function getCaptureRounds(api: PlatformApiClient): Promise<boolean> {
  const doc = await api.get<Doc>('/user-settings');
  return doc.decisionModel?.captureRounds === true;
}

/** Turns the round record on or off. The patch names only this key: the namespace's merge keeps its other keys. */
export async function setCaptureRounds(api: PlatformApiClient, captureRounds: boolean): Promise<boolean> {
  const doc = await api.patch<Doc>('/user-settings', { decisionModel: { captureRounds } });
  return doc.decisionModel?.captureRounds === true;
}

/** "Help improve the agent" (E62.3, #1398): saved as soon as it is switched. */
export function CaptureRoundsSwitch({ disabled }: { disabled?: boolean }) {
  const { api } = usePlatformHost();
  const [on, setOn] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getCaptureRounds(api)
      .then((v) => live && setOn(v))
      .catch(() => live && setOn(false));
    return () => {
      live = false;
    };
  }, [api]);

  const toggle = async (next: boolean) => {
    const before = on;
    setOn(next);
    setError(null);
    try {
      setOn(await setCaptureRounds(api, next));
    } catch {
      setOn(before);
      setError('Could not save this setting. Try again.');
    }
  };

  return (
    <>
      <FormControlLabel
        sx={{ alignItems: 'flex-start', mr: 0, '& .MuiSwitch-root': { mt: -0.5 } }}
        control={<Switch checked={on ?? false} disabled={disabled || on === null} onChange={(e) => void toggle(e.target.checked)} slotProps={{ input: { 'aria-describedby': 'capture-rounds-help' } }} />}
        label={CAPTURE_ROUNDS_LABEL}
      />
      <FormHelperText id="capture-rounds-help" error={error !== null} sx={{ mt: 0.5 }}>
        {error ?? CAPTURE_ROUNDS_HELP}
      </FormHelperText>
    </>
  );
}
