// `hexactra agent update`, end to end (#902): the one routine the command and the terminal UI run. The person types one command and
// does nothing else:
//   1. the new agent bundle is installed and the agent services restart (the attended user service, the unattended node);
//   2. on an attended node, the person's Google Chrome is restarted (gracefully, its tabs restored) so Chrome loads the new extension,
//      which its enterprise policy fetches within seconds of starting;
//   3. the command waits for the extension to connect to the agent again and checks its version;
//   4. it says what is running now.
// On an unattended node (#1130), restarting its agent does not close its browsers, and a run does not restart a browser while another
// session holds the profile: each running profile's browser is restarted through Fleet (as `hexactra fleet profile restart`), and the
// command waits for the extension to connect to the node's agent again with the released version.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { FleetCommandResult, FleetHost } from '../fleet.js';
import { fetchAndActivate, readState, updateAgent, updateTargets, updateUnattended, type AgentDeps } from './agent.js';
import { UNIT_NAME } from './paths.js';
import { readUnattended, UNITS } from './unattended.js';
import { connectedExtension, releasedExtension } from './versions.js';

/** How long the extension has to connect again after Chrome restarts. */
export const EXTENSION_WAIT_MS = 120_000;
/** How long the node's agent has to be online in Fleet again after its restart. */
export const HOST_ONLINE_WAIT_MS = 60_000;
const POLL_MS = 2_000;
const CHROME_EXIT_WAIT_MS = 20_000;
const CHROME_BINARY = '/opt/google/chrome/chrome';

export interface UpdateOptions {
  bundle?: string;
  version?: string;
  force?: boolean;
  /** sudo may ask for a password on the terminal (the command); the TUI asks first and passes false. */
  interactive?: boolean;
}

/** `0.2.0.81` against `0.2.0`: at least as new, by the numeric parts both have. */
export function atLeast(have: string, want: string): boolean {
  const a = have.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const b = want.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < b.length; i++) {
    if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i]!;
  }
  return true;
}

/** The extension version the active bundle carries (`extension/manifest.json`), or null. */
export function bundledExtensionVersion(d: Pick<AgentDeps, 'paths'>): string | null {
  const file = join(d.paths.current, 'extension', 'manifest.json');
  if (!existsSync(file)) return null;
  try {
    return String((JSON.parse(readFileSync(file, 'utf8')) as { version?: string }).version ?? '') || null;
  } catch {
    return null;
  }
}

/**
 * The extension version Chrome should connect with: the released, build-stamped one its policy installs (`0.2.0.138`), else the
 * bundle's. The bundle's own `0.2.0` is met by every `0.2.0.x`, so alone it never notices an old build.
 */
export async function expectedExtension(d: Pick<AgentDeps, 'paths' | 'fetch'>): Promise<string | null> {
  return (await releasedExtension(d.paths.chromePolicyFile, d.fetch)) ?? bundledExtensionVersion(d);
}

/** The last extension version the agent logged as connected (`browser extension connected version=Some("…")`), since `since`. */
export function connectedExtensionVersion(d: Pick<AgentDeps, 'exec'>, since: Date): string | null {
  const r = d.exec(['journalctl', '--user', '-u', UNIT_NAME, '--since', since.toISOString().replace('T', ' ').replace(/\..*$/, ''), '--no-pager', '-o', 'cat']);
  let found: string | null = null;
  for (const line of r.stdout.split('\n')) {
    const m = /browser extension connected.*version=Some\("([^"]+)"\)/.exec(line);
    if (m) found = m[1]!;
  }
  return found;
}

/** The person's running Google Chrome: its main processes (not the renderers, `--type=…`). */
export function mainChromePids(d: Pick<AgentDeps, 'exec'>): number[] {
  const r = d.exec(['ps', '-u', String(process.getuid?.() ?? ''), '-o', 'pid=,args=']);
  return r.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^\d+\s+\S*\/(google-chrome|chrome)(\s|$)/.test(l) && /\/opt\/google\/chrome\/chrome|google-chrome/.test(l) && !/--type=/.test(l))
    .map((l) => Number.parseInt(l, 10));
}

/**
 * Restarts the person's Google Chrome so it loads the new extension: a graceful stop (SIGTERM, Chrome saves the session), then Chrome
 * again with `--restore-last-session`, detached from this command, on the person's display. Starts it when it was not running.
 */
export async function restartPersonChrome(d: AgentDeps): Promise<void> {
  const pids = mainChromePids(d);
  if (pids.length) {
    d.log('Restarting Google Chrome so it loads the new extension (your tabs are restored)…');
    for (const pid of pids) d.exec(['kill', '-TERM', String(pid)]);
    for (let waited = 0; waited < CHROME_EXIT_WAIT_MS && mainChromePids(d).length; waited += 500) await d.sleep(500);
  } else {
    d.log('Starting Google Chrome so the extension connects…');
  }
  const env = d.env ?? process.env;
  const display = env.DISPLAY || ':0';
  const browser = existsSync(CHROME_BINARY) ? CHROME_BINARY : 'google-chrome';
  // setsid -f: Chrome outlives this command and its terminal.
  d.exec(['env', `DISPLAY=${display}`, 'setsid', '-f', browser, '--restore-last-session']);
}

/** Waits for the extension to connect again, as new as `want`. Returns the version it connected with, or null. */
export async function waitForExtension(d: AgentDeps, since: Date, want: string | null, timeoutMs = EXTENSION_WAIT_MS): Promise<string | null> {
  let last: string | null = null;
  for (let waited = 0; waited <= timeoutMs; waited += POLL_MS) {
    last = connectedExtensionVersion(d, since);
    if (last && (!want || atLeast(last, want))) return last;
    await d.sleep(POLL_MS);
  }
  return last;
}

/** This node in Fleet once its agent is online again, or null when it is not online within `timeoutMs`. */
export async function waitForHost(d: AgentDeps, hostId: string, timeoutMs = HOST_ONLINE_WAIT_MS): Promise<FleetHost | null> {
  for (let waited = 0; waited <= timeoutMs; waited += POLL_MS) {
    const host = (await d.api().get<FleetHost[]>('/fleet/hosts')).find((h) => h.id === hostId);
    if (!host) throw new Error('This node is not in Fleet any more (revoked?). Run `hexactra agent install --mode unattended --reenroll`.');
    if (host.online) return host;
    await d.sleep(POLL_MS);
  }
  return null;
}

/** Waits for an extension to connect to the unattended node's agent after `since`, as new as `want`. Returns the last one seen since then. */
export async function waitForNodeExtension(d: AgentDeps, since: Date, want: string | null, timeoutMs = EXTENSION_WAIT_MS): Promise<string | null> {
  let last: string | null = null;
  for (let waited = 0; waited <= timeoutMs; waited += POLL_MS) {
    const c = connectedExtension(d.exec, UNITS.agent, 'system');
    if (c && Date.parse(c.at) >= since.getTime()) {
      last = c.version;
      if (!want || atLeast(last, want)) return last;
    }
    await d.sleep(POLL_MS);
  }
  return last;
}

/**
 * The unattended node's browsers (#1130): when the connected extension is older than `want`, unknown, or `force`, each running profile's
 * browser is restarted through Fleet and the new extension is awaited. A profile whose browser is not running starts with it anyway.
 */
export async function restartNodeBrowsers(d: AgentDeps, hostId: string, want: string | null, o: { force?: boolean } = {}): Promise<string[]> {
  const known = connectedExtension(d.exec, UNITS.agent, 'system');
  if (!o.force && known && want && atLeast(known.version, want)) return [`Node extension ${known.version} connected (already current)`];
  const host = await waitForHost(d, hostId);
  if (!host) throw new Error('The node did not come back online in Fleet after its agent restarted. Run `hexactra agent doctor`.');
  const running = host.profiles.filter((p) => p.running).map((p) => p.name);
  if (!running.length) {
    // Chrome does not fetch the new extension just because it starts (#1255): the node's agent, when it starts a browser, has Chrome
    // fetch it and restarts that browser once before the run's first action (up to 60 s).
    return [
      `No browser is running on the node: when the agent next starts a profile's browser it checks the extension${want ? ` against ${want}` : ''}, has Chrome fetch the new one and restarts that browser before the run's first action (up to 60 s). \`hexactra agent doctor\` shows each profile's extension.`,
    ];
  }
  const since = new Date(Date.now() - 1000);
  for (const name of running) {
    d.log(`Restarting the node's browser for profile ${name} so it loads the new extension…`);
    const r = await d.api().post<FleetCommandResult>(`/fleet/hosts/${encodeURIComponent(hostId)}/profiles/${encodeURIComponent(name)}/restart`, {});
    if (r.state !== 'succeeded') {
      throw new Error(`The node's browser for profile ${name} did not restart (${r.error ?? r.state}). Run \`hexactra fleet profile restart ${host.name} ${name}\`, then \`hexactra agent doctor\`.`);
    }
  }
  const got = await waitForNodeExtension(d, since, want);
  if (got && (!want || atLeast(got, want))) return [`Node extension ${got} connected (restarted: ${running.join(', ')})`];
  if (got) {
    throw new Error(
      `The node's Chrome is running the extension ${got}, older than ${want}. Chrome had not fetched the new one yet: run \`hexactra agent update\` again in a few minutes. ` +
        'If it stays old, `hexactra agent doctor` checks the Chrome policy.',
    );
  }
  // The node's journal needs sudo or the adm group; Fleet still says whether an extension is connected.
  const after = await waitForHost(d, hostId, 0);
  if (after?.browserConnected) return [`Node browsers restarted (${running.join(', ')}); the extension connected, its version is in \`hexactra agent status\``];
  throw new Error("The extension did not connect to the node's agent after its browser restarted. Run `hexactra agent doctor`; it checks Chrome, the policy and the native host.");
}

/** The whole update. Returns the lines that say what runs now (the command prints them; the TUI shows them). */
export async function updateEverything(d: AgentDeps, o: UpdateOptions = {}): Promise<string[]> {
  const targets = updateTargets(d);
  const interactive = o.interactive !== false;
  const out: string[] = [];
  const started = new Date(Date.now() - 1000);
  const before = readState(d.paths);
  if (targets.attended) await updateAgent(d, o);
  else if (targets.unattended) await fetchAndActivate(d, o);
  updateUnattended(d, interactive);

  const state = readState(d.paths);
  const unattended = readUnattended(d.paths.agentDir);
  const usesPolicy = !!unattended || state?.browserKind === 'google-chrome';
  const want = usesPolicy ? await expectedExtension(d) : bundledExtensionVersion(d);
  if (state) out.push(`Agent ${state.version} (${state.commit.slice(0, 7)})`);

  if (targets.attended && state && state.attended && state.browserKind === 'google-chrome') {
    const changed = !before || before.commit !== state.commit;
    const known = connectedExtensionVersion(d, new Date(0));
    if (changed || o.force || !known || (want && !atLeast(known, want))) {
      await restartPersonChrome(d);
      const got = await waitForExtension(d, started, want);
      if (got && (!want || atLeast(got, want))) out.push(`Extension ${got} connected`);
      else if (got) {
        throw new Error(
          `Chrome is running the extension ${got}, older than ${want}. Chrome had not fetched the new one yet: run \`hexactra agent update\` again in a few minutes. ` +
            'If it stays old, `hexactra agent doctor` checks the Chrome policy.',
        );
      } else {
        throw new Error('The extension did not connect to the agent after Chrome restarted. Run `hexactra agent doctor`; it checks Chrome, the policy and the native host.');
      }
    } else {
      out.push(`Extension ${known} connected (already current)`);
    }
  } else if (targets.attended && state) {
    // The agent starts its own browser (Chrome for Testing, a custom browser): the restart closed it, and the next one has the new extension.
    out.push('The browser restarts with the new extension at its next run');
  }
  if (unattended) {
    out.push('Unattended node updated');
    out.push(...(await restartNodeBrowsers(d, unattended.hostId, want, { force: o.force })));
  }
  for (const line of out) d.log(line);
  return out;
}
