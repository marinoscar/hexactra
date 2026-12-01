// `hexactra agent update`, end to end (#902): the agent is updated, the person's Chrome restarted so it loads the new extension, the
// extension's version checked; the command and the terminal UI run this same routine.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps, AgentState, ExecResult } from './agent.js';
import { EXTENSION_ID } from './googleChrome.js';

const state = vi.hoisted(() => ({ before: null as unknown, after: null as unknown, unattended: null as unknown, calls: [] as string[] }));
vi.mock('./agent.js', () => ({
  readState: vi.fn(() => (state.calls.includes('updateAgent') ? state.after : state.before)),
  updateTargets: vi.fn(() => ({ attended: state.before !== null, unattended: state.unattended !== null })),
  updateAgent: vi.fn(async () => void state.calls.push('updateAgent')),
  fetchAndActivate: vi.fn(async () => void state.calls.push('fetchAndActivate')),
  updateUnattended: vi.fn(() => void state.calls.push('updateUnattended')),
}));
vi.mock('./unattended.js', () => ({ readUnattended: vi.fn(() => state.unattended), UNITS: { agent: 'hexactra-node-agent.service' } }));

const { atLeast, connectedExtensionVersion, expectedExtension, mainChromePids, updateEverything, waitForExtension } = await import('./update.js');

const nodeLine = (at: string, v: string) => `${at} node hexactra-agent[1]: INFO hexactra_agent::browser_bridge: browser extension connected version=Some("${v}")`;

const attended = (commit: string): AgentState => ({ version: '0.2.0', commit, attended: true, browserKind: 'google-chrome', service: true } as unknown as AgentState);

interface Fake {
  d: AgentDeps;
  logs: string[];
  argv: string[][];
  chrome: { running: boolean };
  journal: string[];
  /** The unattended node: its agent's journal (`-o short-iso`), its Fleet row, the restarts asked of Fleet. */
  node: { journal: string[]; online: boolean[]; profiles: { name: string; running: boolean }[]; browserConnected: boolean; restarts: string[]; reconnectWith: string | null; restartState: string };
}

function fake(opts: { chromeRunning?: boolean; reconnectWith?: string | null; extension?: string } = {}): Fake {
  const home = mkdtempSync(join(tmpdir(), 'hx-update-'));
  const current = join(home, 'current');
  mkdirSync(join(current, 'extension'), { recursive: true });
  writeFileSync(join(current, 'extension', 'manifest.json'), JSON.stringify({ version: opts.extension ?? '0.2.0' }));
  const f: Fake = {
    d: null as unknown as AgentDeps,
    logs: [],
    argv: [],
    chrome: { running: opts.chromeRunning ?? true },
    journal: ['INFO hexactra_agent::browser_bridge: browser extension connected version=Some("0.1.0.79")'],
    node: { journal: [nodeLine('2026-11-28T20:16:54-06:00', '0.2.0.131')], online: [true], profiles: [{ name: 'default', running: true }], browserConnected: true, restarts: [], reconnectWith: '0.2.0.138', restartState: 'succeeded' },
  };
  const api = {
    get: async () => [{ id: 'h', name: 'AI-NODE', online: f.node.online.length > 1 ? f.node.online.shift()! : f.node.online[0]!, browserConnected: f.node.browserConnected, profiles: f.node.profiles }],
    post: async (path: string) => {
      f.node.restarts.push(path);
      if (f.node.reconnectWith) f.node.journal.push(nodeLine(new Date(Date.now() + 1000).toISOString(), f.node.reconnectWith));
      return { state: f.node.restartState, error: null };
    },
    delete: async () => undefined,
  };
  let base = Number.MAX_SAFE_INTEGER;
  const exec = (argv: string[]): ExecResult => {
    f.argv.push(argv);
    if (argv[0] === 'ps') return { code: 0, stdout: f.chrome.running ? '  4242 /opt/google/chrome/chrome --restore-last-session\n  4243 /opt/google/chrome/chrome --type=renderer\n  7 /usr/bin/bash\n' : '  7 /usr/bin/bash\n', stderr: '' };
    if (argv[0] === 'kill') {
      f.chrome.running = false;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (argv[0] === 'env' && argv.includes('setsid')) {
      f.chrome.running = true;
      base = f.journal.length;
      if (opts.reconnectWith !== null) f.journal.push(`INFO hexactra_agent::browser_bridge: browser extension connected version=Some("${opts.reconnectWith ?? '0.2.0.81'}")`);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (argv[0] === 'journalctl' && argv.includes('hexactra-node-agent.service')) return { code: 0, stdout: f.node.journal.join('\n'), stderr: '' };
    // `--since` the update started: only what was logged after Chrome restarted (a real journal filters by time).
    if (argv[0] === 'journalctl') return { code: 0, stdout: (argv[argv.indexOf('--since') + 1]!.startsWith('1970') ? f.journal : f.journal.slice(base)).join('\n'), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  f.d = {
    paths: { current, agentDir: home } as unknown as AgentDeps['paths'],
    exec,
    log: (l: string) => void f.logs.push(l),
    sleep: async () => undefined,
    api: () => api,
    env: { DISPLAY: ':1' },
  } as unknown as AgentDeps;
  return f;
}

beforeEach(() => {
  state.calls = [];
  state.unattended = null;
  state.before = attended('aaaaaaa1111');
  state.after = attended('bbbbbbb2222');
});

describe('agent update helpers (#902)', () => {
  it('compares versions by their numeric parts', () => {
    expect(atLeast('0.2.0.81', '0.2.0')).toBe(true);
    expect(atLeast('0.1.0.79', '0.2.0')).toBe(false);
    expect(atLeast('0.10.0', '0.2.0')).toBe(true);
    expect(atLeast('0.2.0', '0.2.0')).toBe(true);
  });

  it('reads the last connected extension version from the agent journal', () => {
    const f = fake();
    f.journal.push('INFO other line', 'INFO hexactra_agent::browser_bridge: browser extension connected version=Some("0.2.0.81")');
    expect(connectedExtensionVersion(f.d, new Date(0))).toBe('0.2.0.81');
    expect(f.argv.at(-1)).toEqual(expect.arrayContaining(['journalctl', '--user', '-u', 'hexactra-agent.service']));
  });

  it("finds Chrome's main processes, not its renderers", () => {
    expect(mainChromePids(fake().d)).toEqual([4242]);
  });

  it('waits for the extension to reconnect as new as the bundle', async () => {
    const f = fake();
    expect(await waitForExtension(f.d, new Date(0), '0.2.0', 10_000)).toBe('0.1.0.79');
    f.journal.push('INFO x: browser extension connected version=Some("0.2.0.81")');
    expect(await waitForExtension(f.d, new Date(0), '0.2.0', 10_000)).toBe('0.2.0.81');
  });
});

describe('agent update, end to end (#902)', () => {
  it('updates the agent, restarts Chrome gracefully with its tabs, and confirms the new extension', async () => {
    const f = fake();
    const lines = await updateEverything(f.d, {});
    expect(state.calls).toEqual(['updateAgent', 'updateUnattended']);
    expect(f.argv.find((a) => a[0] === 'kill')).toEqual(['kill', '-TERM', '4242']);
    expect(f.argv.find((a) => a.includes('setsid'))).toEqual(['env', 'DISPLAY=:1', 'setsid', '-f', expect.stringMatching(/chrome/), '--restore-last-session']);
    expect(lines).toEqual(['Agent 0.2.0 (bbbbbbb)', 'Extension 0.2.0.81 connected']);
    expect(f.logs).toContain('Restarting Google Chrome so it loads the new extension (your tabs are restored)…');
  });

  it('starts Chrome when it was not running', async () => {
    const f = fake({ chromeRunning: false });
    await updateEverything(f.d, {});
    expect(f.argv.some((a) => a[0] === 'kill')).toBe(false);
    expect(f.argv.some((a) => a.includes('setsid'))).toBe(true);
  });

  it('says so, and how to fix it, when Chrome still has the old extension or the extension never connects', async () => {
    await expect(updateEverything(fake({ reconnectWith: '0.1.0.79' }).d, {})).rejects.toThrow(/older than 0\.2\.0.*run `hexactra agent update` again/);
    await expect(updateEverything(fake({ reconnectWith: null }).d, {})).rejects.toThrow(/did not connect.*hexactra agent doctor/);
  });

  it('leaves Chrome alone when the agent and the extension are already current', async () => {
    state.after = state.before;
    const f = fake();
    f.journal = ['INFO x: browser extension connected version=Some("0.2.0.81")'];
    const lines = await updateEverything(f.d, {});
    expect(f.argv.some((a) => a[0] === 'kill' || a.includes('setsid'))).toBe(false);
    expect(lines).toContain('Extension 0.2.0.81 connected (already current)');
  });

  it('updates an unattended-only machine, restarts its running browsers through Fleet and confirms the new extension (#1130)', async () => {
    state.before = null;
    state.after = null;
    state.unattended = { hostId: 'h' };
    const f = fake({ extension: '0.2.0.138' });
    f.node.profiles = [{ name: 'default', running: true }, { name: 'work', running: false }];
    const lines = await updateEverything(f.d, { interactive: false });
    expect(state.calls).toEqual(['fetchAndActivate', 'updateUnattended']);
    expect(f.node.restarts).toEqual(['/fleet/hosts/h/profiles/default/restart']);
    expect(lines).toEqual(['Unattended node updated', 'Node extension 0.2.0.138 connected (restarted: default)']);
  });

  it('restarts an old extension even when the agent was already current, and waits for the node to be online again', async () => {
    state.before = null;
    state.after = null;
    state.unattended = { hostId: 'h' };
    const f = fake({ extension: '0.2.0.138' });
    f.node.online = [false, false, true];
    await updateEverything(f.d, { interactive: false });
    expect(f.node.restarts).toHaveLength(1);
  });

  it('leaves the node alone when its extension is current, unless forced; a stopped browser is not started', async () => {
    state.before = null;
    state.after = null;
    state.unattended = { hostId: 'h' };
    const f = fake({ extension: '0.2.0.138' });
    f.node.journal = [nodeLine('2026-11-29T11:11:28-06:00', '0.2.0.138')];
    expect(await updateEverything(f.d, { interactive: false })).toContain('Node extension 0.2.0.138 connected (already current)');
    expect(f.node.restarts).toEqual([]);
    f.node.profiles = [{ name: 'default', running: false }];
    // #1255: Chrome does not fetch the new extension just because it starts; the command says when the agent installs it.
    const lines = await updateEverything(f.d, { interactive: false, force: true });
    expect(lines.find((l) => l.startsWith('No browser is running on the node'))).toMatch(
      /when the agent next starts a profile's browser it checks the extension against 0\.2\.0\.138, has Chrome fetch the new one and restarts that browser before the run's first action \(up to 60 s\)/,
    );
    expect(f.node.restarts).toEqual([]);
  });

  it('says what to run when a node browser does not restart, stays old or never reconnects', async () => {
    state.before = null;
    state.after = null;
    state.unattended = { hostId: 'h' };
    const failed = fake({ extension: '0.2.0.138' });
    failed.node.restartState = 'failed';
    await expect(updateEverything(failed.d, { interactive: false })).rejects.toThrow(/did not restart.*hexactra fleet profile restart AI-NODE default/);
    const old = fake({ extension: '0.2.0.138' });
    old.node.reconnectWith = '0.2.0.131';
    await expect(updateEverything(old.d, { interactive: false })).rejects.toThrow(/0\.2\.0\.131, older than 0\.2\.0\.138.*run `hexactra agent update` again/);
    const silent = fake({ extension: '0.2.0.138' });
    silent.node.reconnectWith = null;
    silent.node.browserConnected = false;
    await expect(updateEverything(silent.d, { interactive: false })).rejects.toThrow(/did not connect to the node's agent.*hexactra agent doctor/);
    const unreadable = fake({ extension: '0.2.0.138' });
    unreadable.node.reconnectWith = null;
    expect(await updateEverything(unreadable.d, { interactive: false })).toContain('Node browsers restarted (default); the extension connected, its version is in `hexactra agent status`');
  });

  it('expects the released, build-stamped extension when the Chrome policy names one, else the bundle\'s', async () => {
    const f = fake({ extension: '0.2.0' });
    expect(await expectedExtension(f.d)).toBe('0.2.0');
    const dir = mkdtempSync(join(tmpdir(), 'hx-policy-'));
    const policy = join(dir, 'p.json');
    writeFileSync(policy, JSON.stringify({ ExtensionSettings: { [EXTENSION_ID]: { update_url: 'https://x.test/updates.xml' } } }));
    const d = { ...f.d, paths: { ...f.d.paths, chromePolicyFile: policy }, fetch: async () => ({ ok: true, text: async () => "<gupdate><app><updatecheck codebase='x' version='0.2.0.138'/></app></gupdate>" }) } as unknown as AgentDeps;
    expect(await expectedExtension(d)).toBe('0.2.0.138');
  });
});
