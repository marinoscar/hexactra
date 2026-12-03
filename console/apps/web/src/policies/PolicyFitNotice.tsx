// E59.6 (#1297): the task form's notice when no tier of the task's policy can drive a browser (no tool calls, no images, or slower than 8 s per
// call in the owner's recent runs), with the offer to set the policy's Frontier tier to a capable model. Best effort: nothing on a failure.
import { Alert, Button } from '@mui/material';
import { useUsableAiModels } from '@marinoscar/platform-web/ai/headless';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useEffect, useState } from 'react';

import { getModelSpeed, updatePolicy } from './api';
import { fitSummary, policyFit, POLICY_CANNOT_DRIVE, withCapableFrontier } from './fit';
import { errorText } from './usePolicyCatalog';
import type { AgentPolicy, EffectiveTiers, ModelSpeeds } from './types';

export interface PolicyFitNoticeProps {
  policy: AgentPolicy;
  effective: EffectiveTiers | null;
  /** Called after the policy was changed, so the caller reloads its policies. */
  onChanged: () => void | Promise<void>;
  disabled?: boolean;
}

export function PolicyFitNotice({ policy, effective, onChanged, disabled }: PolicyFitNoticeProps) {
  const { api, viewer } = usePlatformHost();
  const { models } = useUsableAiModels();
  const [speeds, setSpeeds] = useState<ModelSpeeds | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    getModelSpeed(api)
      .then((s) => live && setSpeeds(s))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [api]);

  const fit = policyFit(policy.spec, effective, models, speeds);
  if (!fit.noneFit) return null;
  const capable = speeds?.capable?.model ?? null;
  // A built-in cannot be edited; an own policy can, by its owner with write access.
  const canFix = !!capable && !policy.builtin && viewer.hasPermission('agent_policies:write');

  const fix = async () => {
    if (!capable) return;
    setBusy(true);
    setError(null);
    try {
      await updatePolicy(api, policy.id, { spec: withCapableFrontier(policy.spec, capable) }, policy.version);
      await onChanged();
    } catch (e) {
      setError(errorText(e, 'Could not change the policy'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Alert
      severity="warning"
      sx={{ mt: 1 }}
      data-testid="policy-cannot-drive"
      action={
        canFix ? (
          <Button color="inherit" size="small" onClick={() => void fix()} disabled={busy || disabled} sx={{ minHeight: 44 }}>
            Set Frontier to {capable}
          </Button>
        ) : undefined
      }
    >
      {POLICY_CANNOT_DRIVE} ({fitSummary(fit)}).{' '}
      {capable
        ? `A run that stalls twice moves to ${capable}, which may cost more, unless the policy switches provider fallback off.`
        : 'Choose a policy whose models take tool calls and images and answer quickly.'}
      {error && ` ${error}`}
    </Alert>
  );
}
