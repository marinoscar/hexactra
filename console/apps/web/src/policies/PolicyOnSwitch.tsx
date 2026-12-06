import { FormControlLabel, Switch, Tooltip } from '@mui/material';

import type { AgentPolicy } from './types';
import { isPolicyOn } from './format';

export interface PolicyOnSwitchProps {
  policy: Pick<AgentPolicy, 'name' | 'isDefault' | 'enabled'>;
  /** False hides the policy from the pickers. */
  onChange: (enabled: boolean) => void;
  disabled?: boolean;
}

/** Why the default's switch cannot be turned off. */
export const DEFAULT_ALWAYS_ON = 'Your default policy is always on: choose another default first.';

/**
 * The switch on a row of Agent policies (#1453): off hides the policy from the
 * chat, the task form, New run and the schedule editor. Nothing else changes:
 * a task, schedule or chat that already uses it keeps it. The default's switch
 * is disabled and says why.
 */
export function PolicyOnSwitch({ policy, onChange, disabled }: PolicyOnSwitchProps) {
  const on = isPolicyOn(policy) || policy.isDefault;
  const control = (
    <FormControlLabel
      sx={{ mr: 0 }}
      label={policy.isDefault ? 'Always on: your default' : on ? 'On' : 'Off'}
      control={
        <Switch
          checked={on}
          disabled={disabled || policy.isDefault}
          onChange={(e) => onChange(e.target.checked)}
          slotProps={{ input: { 'aria-label': `Offer ${policy.name} in chat and tasks` } }}
        />
      }
    />
  );
  // A disabled control fires no pointer events: the tooltip wraps a span.
  return policy.isDefault ? (
    <Tooltip title={DEFAULT_ALWAYS_ON}>
      <span>{control}</span>
    </Tooltip>
  ) : (
    control
  );
}
