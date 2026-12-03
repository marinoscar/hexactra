// Pre-flight of a scheduled run (E59.3, #1294): ten minutes before a schedule fires, the server checks what the run will need (its
// node, the connections and saved logins its last runs used, the policy's start model, the node's and the console's versions) and
// tells the owner then, not after the run failed. Pure rules here; the reads are in `preflight.service.ts`.
//
// The rules this file carries:
//   * Pre-flight never blocks a run. A failing item is a notification (`tasks.preflight_failed`, once per firing) and a note step of
//     the run (`kind: note`, `action: preflight`); the run still starts at its time.
//   * An item holds codes, a plain-language line and where the fix is: never a token, an address, a username or a page's text.
//   * A check that cannot be made (no fabric configured, no AI) is left out: an unknown is never a problem.
import { registrableDomain } from '../approvals/approval-match';
import { versionBefore } from '../benchmark/node-capabilities';

/** How long before a firing its pre-flight runs. */
export const PREFLIGHT_LEAD_MS = 10 * 60_000;
/** A connection's last diagnostic older than this is refreshed with one live report (never more than once an hour). */
export const CONNECTION_REPORT_MAX_AGE_MS = 60 * 60_000;
/** How long a model's answer to the ping is kept, per owner and model; a failed ping is kept for less. */
export const MODEL_PING_TTL_MS = 60 * 60_000;
export const MODEL_PING_FAIL_TTL_MS = 10 * 60_000;
/** How many of the task's last runs say which connections and sites it uses. */
export const PREFLIGHT_RECENT_RUNS = 5;

export const PREFLIGHT_CHECKS = ['node', 'version', 'connection', 'saved_login', 'model'] as const;
export type PreflightCheck = (typeof PREFLIGHT_CHECKS)[number];

/** Where the owner fixes an item: a page of the console. */
export interface PreflightFix {
  label: string;
  link: string;
}

/** One thing that is wrong for the next run. */
export interface PreflightItem {
  check: PreflightCheck;
  /** A stable code: NODE_OFFLINE, NO_NODE_ONLINE, NODE_MISSING, FABRIC_UNREACHABLE, NODE_OUTDATED, CONSOLE_OUTDATED, a connection problem code, NO_SAVED_LOGIN, SECRETS_PROVIDER, MODEL_UNUSABLE, MODEL_UNREACHABLE. */
  code: string;
  /** The plain-language problem and what to do. */
  text: string;
  fix: PreflightFix | null;
}

export type PreflightStatus = 'ready' | 'attention';

/** What a schedule's pre-flight found for one firing, as stored and as the API returns it. */
export interface PreflightResult {
  /** The firing it was checked for (the schedule's `nextRunAt` then). */
  firingAt: string;
  checkedAt: string;
  status: PreflightStatus;
  /** The checks that were made (a check that could not be made is not listed). */
  checked: PreflightCheck[];
  items: PreflightItem[];
}

export const FIX = {
  fleet: { label: 'Open Fleet', link: '/fleet' },
  connections: { label: 'Open Connections', link: '/settings/connections' },
  secrets: { label: 'Open Saved logins', link: '/secrets' },
  models: { label: 'Open Model tiers', link: '/settings/agent-model-tiers' },
} as const satisfies Record<string, PreflightFix>;

export function preflightStatus(items: readonly PreflightItem[]): PreflightStatus {
  return items.length ? 'attention' : 'ready';
}

// ---------------------------------------------------------------------------------------------------------------------------
// The node and the versions

export interface NodeFacts {
  id: string;
  name: string;
  version: string;
  online: boolean;
  draining?: boolean;
}

export interface NodeInput {
  task: { hostId: string | null; hostFallback: boolean; needsBrowser: string };
  /** The fabric's hosts; `null`: the fabric could not be reached. */
  hosts: NodeFacts[] | null;
  /** The console's fabric version (the control plane the node talks to); null when unknown. */
  fabricVersion: string | null;
}

/** The node the run would use: the task's own when it is online, else (with fallback, or no pinned node) any online one. */
function nodeOf(task: NodeInput['task'], hosts: NodeFacts[]): NodeFacts | null {
  const usable = hosts.filter((h) => h.online && !h.draining);
  const own = task.hostId ? hosts.find((h) => h.id === task.hostId) ?? null : null;
  if (own && own.online && !own.draining) return own;
  if (task.hostId && !task.hostFallback) return null;
  return usable[0] ?? null;
}

/** The node and version checks (pure). A task that never opens a browser needs no node. */
export function nodeItems(input: NodeInput): { checked: PreflightCheck[]; items: PreflightItem[] } {
  if (input.task.needsBrowser === 'never') return { checked: [], items: [] };
  if (input.hosts === null) {
    return { checked: ['node'], items: [{ check: 'node', code: 'FABRIC_UNREACHABLE', text: 'The console cannot reach the fabric, so the run may not find a node. Check the fabric connection.', fix: FIX.fleet }] };
  }
  const items: PreflightItem[] = [];
  const own = input.task.hostId ? input.hosts.find((h) => h.id === input.task.hostId) ?? null : null;
  const node = nodeOf(input.task, input.hosts);
  if (input.task.hostId && !own) {
    items.push({ check: 'node', code: 'NODE_MISSING', text: node ? `The task's node is no longer enrolled; the run will use "${node.name}". Pick a node in the task.` : "The task's node is no longer enrolled and no other node is online. Enroll a node or pick one in the task.", fix: FIX.fleet });
  } else if (own && !own.online && !node) {
    items.push({ check: 'node', code: 'NODE_OFFLINE', text: `The node "${own.name}" is offline. Start it (or its machine) before the run.`, fix: FIX.fleet });
  } else if (!input.task.hostId && !node) {
    items.push({ check: 'node', code: 'NO_NODE_ONLINE', text: 'No node is online. Start a node (or its machine) before the run.', fix: FIX.fleet });
  }
  const checked: PreflightCheck[] = ['node'];
  if (node && input.fabricVersion) {
    checked.push('version');
    if (versionBefore(node.version, input.fabricVersion)) {
      items.push({ check: 'version', code: 'NODE_OUTDATED', text: `The node "${node.name}" runs agent ${node.version}, older than the console's fabric (${input.fabricVersion}). Run "hexactra agent update" on it; the agent then updates the browser extension itself.`, fix: FIX.fleet });
    } else if (versionBefore(input.fabricVersion, node.version)) {
      items.push({ check: 'version', code: 'CONSOLE_OUTDATED', text: `The console's fabric (${input.fabricVersion}) is older than the agent on "${node.name}" (${node.version}). Update the console.`, fix: FIX.fleet });
    }
  }
  return { checked, items };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Connections

/** The connection labels the task's last runs used (`args.connection` of their steps, which the connection tools write). */
export function usedConnectionLabels(steps: readonly { args: unknown }[]): string[] {
  const out = new Set<string>();
  for (const s of steps) {
    const label = s.args && typeof s.args === 'object' ? (s.args as { connection?: unknown }).connection : undefined;
    if (typeof label === 'string' && label.trim()) out.add(label);
  }
  return [...out];
}

// ---------------------------------------------------------------------------------------------------------------------------
// Saved logins

/** The sites (registrable domains) the goal names: its links and bare domains. */
export function goalSites(goal: string): string[] {
  const out = new Set<string>();
  for (const m of goal.matchAll(/https?:\/\/[^\s)\]>"']+/gi)) {
    const d = registrableDomain(m[0]);
    if (d) out.add(d);
  }
  for (const m of goal.matchAll(/(?<![@\w.-])((?:[a-z0-9-]+\.)+[a-z]{2,})\b/gi)) {
    const d = registrableDomain(`https://${m[1]!.toLowerCase()}`);
    if (d) out.add(d);
  }
  return [...out];
}

/** What one recent run says about signing in: the sites it signed into with a saved login, and whether it asked the owner to sign in. */
export interface RunSignIn {
  savedLoginSites: string[];
  askedForLogin: boolean;
}

/**
 * The sites the goal names that the last runs signed into, and whether the latest of those runs used a saved login for each (pure).
 * A run that asked the owner for a sign-in signed into the goal's site when the goal names exactly one site.
 */
export function signedInSites(goal: string, runs: readonly RunSignIn[]): { site: string; savedLoginUsed: boolean }[] {
  const sites = goalSites(goal);
  const out: { site: string; savedLoginUsed: boolean }[] = [];
  for (const site of sites) {
    // Newest first: the latest run that signed into the site says whether a saved login was used.
    for (const r of runs) {
      const saved = r.savedLoginSites.includes(site);
      const asked = r.askedForLogin && sites.length === 1;
      if (saved || asked) {
        out.push({ site, savedLoginUsed: saved });
        break;
      }
    }
  }
  return out;
}

export function noSavedLoginItem(site: string, provider: 'vault' | 'builtin' | null): PreflightItem {
  const where = provider === 'vault' ? 'in Vault (opened to the agent)' : 'on the Saved logins page';
  return { check: 'saved_login', code: 'NO_SAVED_LOGIN', text: `There is no saved login for ${site}, so the run will ask you to sign in. Save one ${where}.`, fix: FIX.secrets };
}

// ---------------------------------------------------------------------------------------------------------------------------
// The run's note

/** The note step a run gets when its pre-flight found something (never more than the first few items). */
export function preflightNote(result: Pick<PreflightResult, 'items'>): string | null {
  if (!result.items.length) return null;
  const text = `Pre-flight before this run: ${result.items.map((i) => i.text).join(' ')}`;
  return text.length > 1_900 ? `${text.slice(0, 1_899)}…` : text;
}

/** The notification's one line: the first problem, and how many more. */
export function preflightHeadline(items: readonly PreflightItem[]): string {
  const first = items[0]?.text ?? '';
  return items.length > 1 ? `${first} (and ${items.length - 1} more)` : first;
}

/** A stored row as the API returns it; `null` for anything unreadable. */
export function readPreflight(row: { firingAt: Date; checkedAt: Date; status: string; checked: unknown; items: unknown } | null | undefined): PreflightResult | null {
  if (!row) return null;
  const items = Array.isArray(row.items) ? (row.items as PreflightItem[]).filter((i) => i && typeof i.text === 'string' && typeof i.code === 'string') : [];
  const checked = Array.isArray(row.checked) ? (row.checked as unknown[]).filter((c): c is PreflightCheck => (PREFLIGHT_CHECKS as readonly unknown[]).includes(c)) : [];
  return { firingAt: row.firingAt.toISOString(), checkedAt: row.checkedAt.toISOString(), status: row.status === 'attention' ? 'attention' : 'ready', checked, items };
}
