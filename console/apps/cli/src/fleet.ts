/** Shapes of `/api/fleet` (apps/api/src/fleet/fleet.schemas.ts). */
export interface FleetHost {
  id: string;
  name: string;
  version: string;
  online: boolean;
  browserConnected: boolean;
  onDemand: boolean;
  draining: boolean;
  viewerUrl: string | null;
  mode: 'unattended' | 'attended' | 'container' | null;
  desktop: boolean;
  /** `signin` is absent from consoles older than E48 (#926); the account email is never printed here. */
  profiles: { name: string; running: boolean; signin?: 'signed_in' | 'signed_out' | 'expired' | 'unknown' }[];
  /** The node agent against what the console needs (#1296); absent from consoles older than it, null from an older fabric. */
  node?: {
    level: number | null;
    build: string | null;
    requiredLevel: number;
    latestLevel: number;
    autoUpdate: 'on' | 'paused' | 'unavailable';
    lastResult: 'current' | 'waiting' | 'installed' | 'failed' | null;
    lastAt: string | null;
    updating: boolean;
    status: 'current' | 'update_available' | 'outdated';
  } | null;
  lastSeen: string;
}

export interface FleetEnrollment {
  enrollmentToken: string;
  /** The fabric URL the new host uses. */
  agentUrl: string;
  expiresAt: string | null;
  command: string;
}

export interface FleetCommandResult {
  id: string;
  kind: string;
  profile: string | null;
  state: string;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

/** A browser session (`/api/fleet/sessions`, #1164). */
export interface FleetSession {
  id: string;
  hostId: string;
  hostName: string | null;
  profile: string;
  status: string;
  createdAt: string | null;
  endedAt: string | null;
  runId: string | null;
  runStatus: string | null;
  run: 'own' | 'other' | 'none';
  stale: boolean;
}

/** `3m`, `5h`, `2d`: how long ago. */
export function age(iso: string | null, now = Date.now()): string {
  const t = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(t)) return '?';
  const s = Math.max(0, Math.round((now - t) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86_400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86_400)}d`;
}

/** One line per session: id prefix, host, profile, age, its run and whether a finished run left it (STALE). */
export function sessionLine(s: FleetSession, now = Date.now()): string {
  const run = s.run === 'none' ? 'not a console run' : s.run === 'other' ? `run ${s.runId!.slice(0, 8)} (not yours)` : `run ${s.runId!.slice(0, 8)} ${s.runStatus}`;
  const status = s.status === 'ended' ? '  ended' : s.stale ? '  STALE' : '';
  return `${s.id.slice(0, 8)}  ${s.hostName ?? s.hostId.slice(0, 8)}/${s.profile}  ${age(s.createdAt, now)} old  ${run}${status}`;
}

/** One line per host, for the CLI and the TUI. */
export function hostLine(h: FleetHost): string {
  const flags = [
    h.online ? 'online' : 'offline',
    // A user-level agent reports unattended but has no desktop (#412).
    h.mode === 'unattended' && !h.desktop ? 'browser only' : (h.mode ?? (h.onDemand ? 'launch' : 'attach')),
    ...(h.desktop ? ['desktop'] : []),
    ...(h.draining ? ['disabled'] : []),
  ];
  // A profile that needs a Google sign-in says so (E48, #926); never the account's email.
  const signin = (p: FleetHost['profiles'][number]) => (p.signin === 'signed_out' ? ' (signed out)' : p.signin === 'expired' ? ' (expired)' : '');
  const profiles = h.profiles.map((p) => `${p.running ? `${p.name}*` : p.name}${signin(p)}`).join(', ') || '-';
  return `${h.name}  [${flags.join(', ')}]  profiles: ${profiles}`;
}

/** A host by id, id prefix or exact name. */
export function findHost(hosts: FleetHost[], ref: string): FleetHost {
  const exact = hosts.filter((h) => h.id === ref || h.name === ref);
  const matches = exact.length ? exact : hosts.filter((h) => h.id.startsWith(ref));
  if (matches.length === 1) return matches[0]!;
  if (!matches.length) throw new Error(`No host matches "${ref}". List them with \`hexactra fleet hosts\`.`);
  throw new Error(`"${ref}" matches ${matches.length} hosts: ${matches.map((h) => h.name).join(', ')}. Use the id.`);
}

/** The console page that shows a host's remote desktop. */
export function desktopUrl(consoleUrl: string, hostId: string): string {
  return `${consoleUrl.replace(/\/+$/, '')}/fleet/hosts/${hostId}/desktop`;
}
