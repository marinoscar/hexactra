// A node agent's version against what this console needs (E59.5, #1296; docs/nodes.md "Automatic updates"). The fabric reports each
// host's agent level, its automatic update state and the levels it needs (`node` on `GET /v1/hosts`); this module turns that into what
// Fleet and the Doctor show, and into the run's choice: run, run with a note, or wait while the node updates itself.
import type { FabricHost } from '../fabric/fabric.client';

export type AutoUpdateState = 'on' | 'paused' | 'unavailable';
export type AutoUpdateResult = 'current' | 'waiting' | 'installed' | 'failed';

/** The fabric's `node` on a host (#1296); absent from fabrics older than it. */
export interface FabricNodeAgent {
  level?: number | null;
  build?: string | null;
  required_level: number;
  latest_level: number;
  auto_update: AutoUpdateState;
  last_result?: AutoUpdateResult | null;
  last_at?: string | null;
  updating?: boolean;
}

/**
 * `current`: at the newest level; `update_available`: older than the newest but at least what the console needs (harmless);
 * `outdated`: older than the console needs (or an agent too old to say).
 */
export type NodeVersionStatus = 'current' | 'update_available' | 'outdated';

/** A host's agent version as Fleet, the CLI and the Doctor show it. */
export interface FleetNodeVersion {
  /** null: an agent older than #1296 (it cannot update itself). */
  level: number | null;
  build: string | null;
  requiredLevel: number;
  latestLevel: number;
  autoUpdate: AutoUpdateState;
  lastResult: AutoUpdateResult | null;
  lastAt: string | null;
  updating: boolean;
  status: NodeVersionStatus;
}

const STATES: AutoUpdateState[] = ['on', 'paused', 'unavailable'];
const RESULTS: AutoUpdateResult[] = ['current', 'waiting', 'installed', 'failed'];

/** The host's version, or null when the fabric is older than #1296 (it does not say). */
export function toNodeVersion(h: Pick<FabricHost, 'node'>): FleetNodeVersion | null {
  const n = h.node;
  if (!n || typeof n.required_level !== 'number' || typeof n.latest_level !== 'number') return null;
  const level = typeof n.level === 'number' ? n.level : null;
  const status: NodeVersionStatus = level === null || level < n.required_level ? 'outdated' : level < n.latest_level ? 'update_available' : 'current';
  return {
    level,
    build: typeof n.build === 'string' && /^[0-9a-f]{7,40}$/.test(n.build) ? n.build : null,
    requiredLevel: n.required_level,
    latestLevel: n.latest_level,
    autoUpdate: STATES.includes(n.auto_update) ? n.auto_update : 'unavailable',
    lastResult: n.last_result && RESULTS.includes(n.last_result) ? n.last_result : null,
    lastAt: typeof n.last_at === 'string' ? n.last_at : null,
    updating: n.updating === true,
    status,
  };
}

/** The words for a host's version (Fleet's tooltip, the CLI's doctor). */
export function describeNodeVersion(v: FleetNodeVersion): string {
  const level = v.level === null ? 'an agent older than automatic updates' : `level ${v.level}`;
  const head =
    v.status === 'current'
      ? `Agent ${level}: current`
      : v.status === 'update_available'
        ? `Agent ${level}: a newer one (level ${v.latestLevel}) is out`
        : `Agent ${level}: older than this console needs (level ${v.requiredLevel})`;
  const au =
    v.updating
      ? 'updating now'
      : v.autoUpdate === 'on'
        ? 'updates itself between runs'
        : v.autoUpdate === 'paused'
          ? 'automatic updates paused on the node (`hexactra agent auto-update on` resumes them)'
          : 'cannot update itself: run `hexactra agent update` on the node once';
  const last = v.lastResult ? `; last check ${v.lastResult}${v.lastAt ? ` at ${v.lastAt}` : ''}` : '';
  return `${head}; ${au}${last}.`;
}

/**
 * What a run does with this host (#1296):
 * - `ok`: run;
 * - `wait`: the node is installing an update, or is older than this console needs and updates itself: wait, then run;
 * - `note`: older than this console needs and it cannot update itself (or it is paused): run, with a note naming the fix.
 * A newer level only being out is harmless: the node installs it between runs, and the run goes on with no note.
 */
export type NodeGate = { kind: 'ok' } | { kind: 'wait'; why: string } | { kind: 'note'; note: string };

export function nodeGate(h: Pick<FabricHost, 'node' | 'name'>): NodeGate {
  const v = toNodeVersion(h);
  if (!v) return { kind: 'ok' };
  if (v.updating) return { kind: 'wait', why: `${h.name} is installing an agent update` };
  if (v.status !== 'outdated') return { kind: 'ok' };
  if (v.autoUpdate === 'on') return { kind: 'wait', why: `${h.name}'s agent is older than this console needs; it is updating itself` };
  const fix = v.autoUpdate === 'paused' ? 'its automatic updates are paused: run `hexactra agent update` on it' : 'run `hexactra agent update` on it once (later updates are automatic)';
  return { kind: 'note', note: `${h.name}'s agent is older than this console needs; ${fix}.` };
}
