// `hexactra agent auto-update on|off|status` (E59.5, #1296; docs/nodes.md "Automatic updates"): the per-node switch for automatic
// updates (default on). The node agent reads one flag file in its own config directory: present = paused. On an unattended node the
// file is in the node user's private directory, so it is written with sudo; the root update unit honours it too.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { FleetHost } from '../fleet.js';
import { readState, type AgentDeps } from './agent.js';
import { DEFAULT_LAYOUT, NODE_USER, nodePauseFile, readUnattended, runPrivileged, type NodeLayout } from './unattended.js';

export const PAUSE_FILE = 'auto-update-paused';

/** The attended agent's flag (it runs as this user). */
export const attendedPauseFile = (d: Pick<AgentDeps, 'paths'>) => join(d.paths.configDir, PAUSE_FILE);

/** Switches automatic updates on or off on each agent installed here. Returns what it did. */
export function setAutoUpdate(d: AgentDeps, on: boolean, o: { interactive?: boolean; layout?: NodeLayout } = {}): string[] {
  const layout = o.layout ?? DEFAULT_LAYOUT;
  const out: string[] = [];
  const attended = readState(d.paths);
  const unattended = readUnattended(d.paths.agentDir);
  if (!attended && !unattended) throw new Error('No agent is installed here. Run `hexactra agent install`.');
  if (attended) {
    const file = attendedPauseFile(d);
    if (on) rmSync(file, { force: true });
    else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '');
    }
    out.push(`Automatic updates ${on ? 'on' : 'paused'} for this machine's agent`);
  }
  if (unattended) {
    const file = nodePauseFile(layout);
    runPrivileged(
      d,
      [
        on
          ? { what: 'resume automatic updates on the unattended node', argv: ['rm', '-f', file] }
          : { what: 'pause automatic updates on the unattended node', argv: ['install', '-m', '0644', '-o', NODE_USER, '-g', NODE_USER, '/dev/null', file] },
      ],
      o.interactive !== false,
    );
    out.push(`Automatic updates ${on ? 'on' : 'paused'} for the unattended node`);
  }
  out.push(on ? 'The node checks the release every hour and installs a newer one between runs.' : 'Nothing is installed by itself until `hexactra agent auto-update on`; `hexactra agent update` still works.');
  for (const line of out) d.log(line);
  return out;
}

/** The attended agent's switch as this user reads it (the unattended node's is in Fleet: `node.autoUpdate`). */
export function attendedAutoUpdate(d: Pick<AgentDeps, 'paths'>): 'on' | 'paused' {
  return existsSync(attendedPauseFile(d)) ? 'paused' : 'on';
}

type NodeVersion = NonNullable<FleetHost['node']>;

/** The doctor's `node version` check from Fleet (#1296): the agent against what the console needs, and its automatic updates. */
export function nodeVersionCheck(h: FleetHost | null | undefined): { name: string; ok: boolean; warning?: boolean; detail: string } | null {
  const v: NodeVersion | null | undefined = h?.node;
  if (!h || v === undefined) return null;
  if (v === null) return { name: 'node version', ok: true, warning: true, detail: 'the console is older than automatic node updates: update it (`hexactra deploy update`)' };
  const level = v.level === null ? 'an agent older than automatic updates' : `level ${v.level}`;
  const need = `this console needs level ${v.requiredLevel}`;
  const au = v.updating
    ? 'updating now'
    : v.autoUpdate === 'on'
      ? 'auto-update on'
      : v.autoUpdate === 'paused'
        ? 'auto-update paused (`hexactra agent auto-update on`)'
        : 'auto-update not set up: run `hexactra agent update` once';
  const last = v.lastResult ? `; last ${v.lastResult}${v.lastAt ? ` at ${v.lastAt}` : ''}` : '';
  const outdated = v.status === 'outdated';
  return {
    name: 'node version',
    // An older node still runs (with a note, or after it updates itself): a warning, not a failure.
    ok: true,
    warning: outdated || v.autoUpdate !== 'on' || v.lastResult === 'failed',
    detail: `${level} (${need}${v.status === 'update_available' ? `, level ${v.latestLevel} is out` : ''}); ${au}${last}`,
  };
}
