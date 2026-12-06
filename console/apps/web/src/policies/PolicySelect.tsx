import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import { Box, Link, ListSubheader, MenuItem, TextField, Typography } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';

import { pickerName, pickerPolicies, policyLine } from './format';
import type { PolicyCatalog } from './usePolicyCatalog';

export interface PolicySelectProps {
  catalog: Pick<PolicyCatalog, 'policies' | 'defaultId' | 'byId'>;
  /** The chosen policy id; `null` follows `nullLabel`'s policy. */
  value: string | null;
  onChange: (policyId: string | null) => void;
  label?: string;
  /**
   * What `null` means, e.g. "Default" (the user's default) or "Task's policy".
   * The policy it resolves to is named after it.
   */
  nullLabel?: string;
  /** The policy `null` resolves to; the user's default when omitted. */
  nullPolicyId?: string | null;
  /** Show the "Manage policies" link. */
  manageLink?: boolean;
  disabled?: boolean;
  size?: 'small' | 'medium';
  /** Show the chosen policy's one-line summary under the select (default true); a form with its own summary turns it off. */
  summary?: boolean;
  /** A message that replaces the summary and marks the select as invalid (a policy the server refused). */
  error?: string;
  id?: string;
}

const NULL_VALUE = '__inherit__';

/**
 * The policy picker of the task form and the schedule editor: "Default
 * (<name>)", then the built-ins, then the user's own policies, with a one-line
 * summary of the chosen one under it. Only the policies that are on are
 * offered, plus the chosen one marked "(off)" when it is off (#1453).
 */
export function PolicySelect({ catalog, value, onChange, label = 'Policy', nullLabel = 'Default', nullPolicyId, manageLink, disabled, size, summary = true, error, id }: PolicySelectProps) {
  const inherited = catalog.byId(nullPolicyId === undefined ? catalog.defaultId : nullPolicyId);
  const chosen = value ? catalog.byId(value) : inherited;
  const offered = pickerPolicies(catalog.policies, value);
  const builtins = offered.filter((p) => p.builtin);
  const own = offered.filter((p) => !p.builtin);
  const unknown = value && !catalog.byId(value);

  return (
    <Box>
      <TextField
        select
        fullWidth
        size={size}
        id={id}
        error={Boolean(error)}
        label={label}
        value={value ?? NULL_VALUE}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value === NULL_VALUE ? null : e.target.value)}
        helperText={
          <>
            {error ?? (!summary ? '' : chosen ? policyLine(chosen) : unknown ? 'This policy is no longer available: runs fall back to your default.' : ' ')}
            {manageLink && (
              <>
                {' '}
                <Link component={RouterLink} to="/settings/agent-policies">
                  Manage policies
                </Link>
              </>
            )}
          </>
        }
      >
        <MenuItem value={NULL_VALUE}>
          {nullLabel}
          {inherited ? ` (${inherited.name})` : ''}
        </MenuItem>
        {builtins.length > 0 && <ListSubheader>Built-in</ListSubheader>}
        {builtins.map((p) => (
          <MenuItem key={p.id} value={p.id}>
            <LockOutlinedIcon fontSize="inherit" sx={{ mr: 1, color: 'text.secondary' }} aria-hidden />
            {pickerName(p)}
          </MenuItem>
        ))}
        {own.length > 0 && <ListSubheader>Your policies</ListSubheader>}
        {own.map((p) => (
          <MenuItem key={p.id} value={p.id}>
            {pickerName(p)}
          </MenuItem>
        ))}
        {unknown && (
          <MenuItem value={value}>
            <Typography color="text.secondary">Unavailable policy</Typography>
          </MenuItem>
        )}
      </TextField>
    </Box>
  );
}
