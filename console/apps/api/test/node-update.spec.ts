// Nodes update themselves when the console is newer (E59.5, #1296): the node's agent against the level this console needs, as Fleet
// and the Doctor show it, and a run on a node that is updating (or older and updating itself) waits; one that cannot update runs with a note.
import type { DoctorCheckRegistry } from '@marinoscar/platform-api/doctor';

import type { FabricClient, FabricHost } from '../src/fabric/fabric.client';
import { FabricNodeVersionsCheck } from '../src/fabric/fabric.doctor-checks';
import { toHost } from '../src/fleet/fleet.service';
import { describeNodeVersion, nodeGate, toNodeVersion, type FabricNodeAgent } from '../src/fleet/node-version';
import { NODE_UPDATE_WAIT_MS, openFabricSession, runNodeGate } from '../src/runner/host/browser-session';
import type { HostDeps } from '../src/runner/host/deps';
import type { FabricSession } from '../src/runner/fabric-session';

const node = (n: Partial<FabricNodeAgent>): FabricNodeAgent => ({ level: 1, required_level: 1, latest_level: 1, auto_update: 'on', ...n });

function host(id: string, n: FabricNodeAgent | undefined, extra: Partial<FabricHost> = {}): FabricHost {
  return {
    id,
    name: id,
    version: '0.2.0',
    online: true,
    browser_connected: true,
    on_demand: true,
    profiles: ['default'],
    running_profiles: [],
    last_seen: new Date().toISOString(),
    ...(n ? { node: n } : {}),
    ...extra,
  };
}

describe('a node agent against this console (#1296)', () => {
  it('says current, a harmless newer one, or older than needed', () => {
    expect(toNodeVersion(host('a', undefined))).toBeNull();
    expect(toNodeVersion(host('a', node({})))!.status).toBe('current');
    expect(toNodeVersion(host('a', node({ latest_level: 2 })))!.status).toBe('update_available');
    expect(toNodeVersion(host('a', node({ level: null })))!.status).toBe('outdated');
    expect(toNodeVersion(host('a', node({ level: 1, required_level: 2, latest_level: 2 })))!.status).toBe('outdated');
    // Only hex builds and known codes pass through.
    const v = toNodeVersion(host('a', node({ build: 'not a build', auto_update: 'weird' as never, last_result: 'failed', last_at: '2026-12-03T00:00:00Z' })))!;
    expect(v).toMatchObject({ build: null, autoUpdate: 'unavailable', lastResult: 'failed', lastAt: '2026-12-03T00:00:00Z' });
    expect(describeNodeVersion(v)).toMatch(/cannot update itself: run `hexactra agent update`/);
    // Fleet shows it.
    expect(toHost(host('a', node({ build: 'abc1234' }))).node).toMatchObject({ level: 1, build: 'abc1234', status: 'current', autoUpdate: 'on' });
    expect(toHost(host('a', undefined)).node).toBeNull();
  });

  it('a run waits for an updating node, or one older that updates itself; one that cannot runs with a note', () => {
    expect(nodeGate(host('a', node({})))).toEqual({ kind: 'ok' });
    expect(nodeGate(host('a', node({ latest_level: 2 })))).toEqual({ kind: 'ok' });
    expect(nodeGate(host('a', node({ updating: true }))).kind).toBe('wait');
    expect(nodeGate(host('a', node({ level: null, required_level: 1, auto_update: 'on' }))).kind).toBe('wait');
    const note = nodeGate(host('mini', node({ level: null, auto_update: 'unavailable' })));
    expect(note).toEqual({ kind: 'note', note: expect.stringMatching(/^mini's agent is older than this console needs; run `hexactra agent update`/) });
    expect(nodeGate(host('a', node({ level: 0, auto_update: 'paused' })))).toMatchObject({ kind: 'note', note: expect.stringMatching(/paused/) });
    // A fabric older than #1296 says nothing: the run goes on as before.
    expect(nodeGate(host('a', undefined))).toEqual({ kind: 'ok' });
  });

  it('when the fabric chooses, waits only when no candidate node is fine', () => {
    const run = { hostId: null, profile: 'default' };
    expect(runNodeGate([host('a', node({ updating: true })), host('b', node({}))], run)).toEqual({ kind: 'ok' });
    expect(runNodeGate([host('a', node({ updating: true }))], run).kind).toBe('wait');
    expect(runNodeGate([host('a', node({ updating: true }), { online: false })], run)).toEqual({ kind: 'ok' });
    expect(runNodeGate([host('a', node({ updating: true }))], { hostId: 'a', profile: 'default' }).kind).toBe('wait');
    expect(runNodeGate([host('a', node({ updating: true }), { profiles: ['work'] })], run)).toEqual({ kind: 'ok' });
  });
});

/** Deps for opening a session: hosts change over time; the clock moves only when the run sleeps. */
function deps(hostsOverTime: FabricHost[][]) {
  let now = 0;
  let calls = 0;
  const steps: { action: string; summary: string; ok: boolean }[] = [];
  const d = {
    clock: () => now,
    busySleep: async (ms: number) => {
      now += ms;
    },
    fabric: {
      hosts: async () => hostsOverTime[Math.min(calls++, hostsOverTime.length - 1)]!,
    } as unknown as FabricClient,
    prisma: {
      runStep: {
        aggregate: async () => ({ _max: { seq: steps.length } }),
        create: async ({ data }: { data: { action: string; summary: string; ok: boolean } }) => void steps.push(data),
      },
    },
    log: { log: jest.fn(), warn: jest.fn() },
  } as unknown as HostDeps;
  return { d, steps, now: () => now };
}

function fabricSession(created: unknown[]): FabricSession {
  return {
    create: async (req: unknown) => {
      created.push(req);
      return 'session-1';
    },
  } as unknown as FabricSession;
}

const run = { id: 'run-1', profile: 'default', hostId: 'mini', hostFallback: false };

describe('a run on an updating node (#1296)', () => {
  it('waits "Updating the node…", then opens its session once the node is back', async () => {
    const updating = [host('mini', node({ updating: true }))];
    const back = [host('mini', node({}))];
    const { d, steps, now } = deps([updating, updating, updating, back]);
    const created: unknown[] = [];
    const opened = await openFabricSession(d, fabricSession(created), run, { resumed: true });
    expect(opened).toEqual({ kind: 'ok', sessionId: 'session-1', note: null });
    expect(created).toHaveLength(1);
    expect(steps.map((s) => s.action)).toEqual(['node_update', 'node_update']);
    expect(steps[0]!.summary).toMatch(/^Updating the node…/);
    expect(steps[1]!.summary).toMatch(/updated; the run goes on/);
    expect(now()).toBeGreaterThan(0);
  });

  it('gives up after the wait with a clear error, and opens no session', async () => {
    const { d, steps } = deps([[host('mini', node({ updating: true }))]]);
    const created: unknown[] = [];
    const opened = await openFabricSession(d, fabricSession(created), run, { resumed: true });
    expect(opened).toEqual({ kind: 'fail', error: expect.stringMatching(new RegExp(`within ${NODE_UPDATE_WAIT_MS / 60_000} minutes`)) });
    expect(created).toHaveLength(0);
    expect(steps.at(-1)!.ok).toBe(false);
  });

  it('runs at once with a note on an older node that cannot update itself', async () => {
    const { d, steps } = deps([[host('mini', node({ level: null, auto_update: 'unavailable' }))]]);
    const created: unknown[] = [];
    const opened = await openFabricSession(d, fabricSession(created), run, { resumed: true });
    expect(opened).toMatchObject({ kind: 'ok', note: expect.stringMatching(/hexactra agent update/) });
    expect(steps).toHaveLength(0);
  });

  it('a current node, or a fabric older than #1296: no wait, no step, no note', async () => {
    for (const h of [host('mini', node({ latest_level: 2 })), host('mini', undefined)]) {
      const { d, steps, now } = deps([[h]]);
      const opened = await openFabricSession(d, fabricSession([]), run, { resumed: true });
      expect(opened).toEqual({ kind: 'ok', sessionId: 'session-1', note: null });
      expect(steps).toHaveLength(0);
      expect(now()).toBe(0);
    }
  });
});

describe('the Doctor (#1296)', () => {
  const registry = { register: jest.fn() } as unknown as DoctorCheckRegistry;
  const check = (hosts: FabricHost[]) =>
    new FabricNodeVersionsCheck(registry, { configured: async () => true, hosts: async () => hosts } as unknown as FabricClient);

  it("warns about an older node and a failed update, passes when all are current", async () => {
    expect((await check([host('a', node({}))]).probe()).status).toBe('pass');
    const warn = await check([host('a', node({})), host('old', node({ level: null, auto_update: 'unavailable' }))]).probe();
    expect(warn).toMatchObject({ status: 'warn', data: { nodes: 2, outdated: 1, autoUpdateOff: 1 } });
    expect(warn.detail).toMatch(/old: Agent an agent older/);
    expect(warn.remedy).toMatch(/hexactra agent update/);
    expect((await check([host('a', node({ last_result: 'failed' }))]).probe()).status).toBe('warn');
    expect((await check([host('a', undefined)]).probe()).status).toBe('skip');
    expect((await check([]).probe()).status).toBe('skip');
  });
});
