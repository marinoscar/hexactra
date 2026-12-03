// A node's agent against what this console needs, and its automatic updates (E59.5, #1296; docs/nodes.md "Automatic updates").
import { Chip, Tooltip } from '@mui/material';

import { formatDateTime } from '../../ui';
import type { FleetHost, FleetNodeVersion } from '../../types/fleet';

/** The chip's words and colour, and the tooltip that explains them. */
export function nodeVersionView(v: FleetNodeVersion): { label: string; color: 'default' | 'success' | 'warning' | 'info'; hint: string } {
  const au =
    v.autoUpdate === 'on'
      ? 'Updates itself between runs, never during one.'
      : v.autoUpdate === 'paused'
        ? 'Automatic updates are paused on this node (`hexactra agent auto-update on` resumes them).'
        : 'Cannot update itself yet: run `hexactra agent update` on the node once.';
  const last = v.lastResult ? ` Last check: ${v.lastResult}${v.lastAt ? `, ${formatDateTime(v.lastAt)}` : ''}.` : '';
  const build = v.build ? ` Build ${v.build.slice(0, 7)}.` : '';
  if (v.updating) return { label: 'Updating…', color: 'info', hint: `Installing an agent update; new runs wait for it.${build}` };
  if (v.status === 'outdated') {
    return {
      label: 'Agent outdated',
      color: 'warning',
      hint: `This node's agent (${v.level === null ? 'older than automatic updates' : `level ${v.level}`}) is older than this console needs (level ${v.requiredLevel}). ${au}${last}${build}`,
    };
  }
  if (v.lastResult === 'failed') return { label: 'Update failed', color: 'warning', hint: `The last automatic update did not install; nothing changed. ${au}${last}${build}` };
  if (v.status === 'update_available') return { label: 'Update pending', color: 'default', hint: `A newer agent is out. ${au}${last}${build}` };
  return { label: 'Agent current', color: 'success', hint: `${au}${last}${build}` };
}

export function NodeVersionChip({ host }: { host: Pick<FleetHost, 'node' | 'mode'> }) {
  if (!host.node || host.mode === 'container') return null;
  const v = nodeVersionView(host.node);
  return (
    <Tooltip title={v.hint}>
      <Chip size="small" variant="outlined" color={v.color} label={v.label} aria-label={`${v.label}. ${v.hint}`} />
    </Tooltip>
  );
}
