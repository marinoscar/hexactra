// Opening the run's browser session (E38.3; lazily since E39.7): the choice of machine, the allowed sites the browser enforces, and the
// session on the fabric. A run opens it at its start (a browser job), or at the first browser tool call (a run that also has connections:
// a job that needs only mail, a calendar or documents never allocates a node).
import { readAppLimits } from '../../policies/policy-snapshot';
import { fabricAllowedSites } from '@marinoscar/hexactra-browser-agent/policy';
import type { FabricSession } from '../fabric-session';
import type { FabricHost } from '../../fabric/fabric.client';
import { nodeGate, type NodeGate } from '../../fleet/node-version';
import { chooseHost } from '../host-choice';
import { freshStart } from './fresh-start';
import { runLimits } from './run-limits';
import type { HostDeps } from './deps';

/** What opening a session needs of the run row. */
export interface SessionRun {
  id: string;
  profile: string;
  hostId: string | null;
  hostFallback: boolean;
  appLimits?: unknown;
  trigger?: string | null;
  conversationId?: string | null;
  /** `runs.context`: a benchmark trial's limits are read from it (`run-limits.ts`). */
  context?: unknown;
  createdAt?: Date;
  task?: { allowedDomains: string[] } | null;
  conversation?: { allowedDomains: string[] } | null;
}

export type OpenedSession = { kind: 'ok'; sessionId: string; note: string | null } | { kind: 'fail'; error: string };

/** How long a run waits for its node to finish updating its agent (#1296). */
export const NODE_UPDATE_WAIT_MS = 10 * 60_000;
const NODE_UPDATE_POLL_MS = 5_000;

/** The node gate for the run: its chosen host's, else (the fabric chooses) a wait or a note only when no candidate host is fine. */
export function runNodeGate(hosts: FabricHost[], run: Pick<SessionRun, 'hostId' | 'profile'>): NodeGate {
  if (run.hostId) {
    const h = hosts.find((x) => x.id === run.hostId);
    return h && h.online && !h.draining ? nodeGate(h) : { kind: 'ok' };
  }
  const candidates = hosts.filter((h) => h.online && !h.draining && (h.profiles?.length ? h.profiles.includes(run.profile) : run.profile === 'default'));
  const gates = candidates.map(nodeGate);
  if (!gates.length || gates.some((g) => g.kind === 'ok')) return { kind: 'ok' };
  return gates.find((g) => g.kind === 'wait') ?? gates[0]!;
}

/** Records a node-update step of the run (not an action). Never throws. */
async function recordNodeStep(d: HostDeps, runId: string, summary: string, ok: boolean): Promise<void> {
  try {
    const last = await d.prisma.runStep.aggregate({ where: { runId }, _max: { seq: true } });
    await d.prisma.runStep.create({ data: { runId, seq: (last._max.seq ?? 0) + 1, kind: 'browser', action: 'node_update', ok, summary, durationMs: 0 } });
  } catch (e) {
    d.log.warn(`run ${runId}: could not record the node update: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const sleep = (d: HostDeps, ms: number) => (d.busySleep ? d.busySleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));

async function readHosts(d: HostDeps): Promise<FabricHost[]> {
  try {
    return (await d.fabric.hosts()) ?? [];
  } catch {
    return [];
  }
}

/**
 * Before the session (#1296): a node that is installing an agent update, or that is older than this console needs and updates itself,
 * is waited for ("Updating the node…"), at most {@link NODE_UPDATE_WAIT_MS}; an older node that cannot update itself runs with a note.
 */
async function nodeReady(d: HostDeps, run: SessionRun, hosts: FabricHost[]): Promise<{ kind: 'ok'; note: string | null; hosts: FabricHost[] } | { kind: 'fail'; error: string }> {
  let gate = runNodeGate(hosts, run);
  if (gate.kind === 'note') return { kind: 'ok', note: gate.note, hosts };
  if (gate.kind === 'ok') return { kind: 'ok', note: null, hosts };
  await recordNodeStep(d, run.id, `Updating the node… (${gate.why}); the run starts when it is back.`, true);
  d.log.log(`run ${run.id}: waiting for the node: ${gate.why}`);
  const deadline = d.clock() + NODE_UPDATE_WAIT_MS;
  while (d.clock() < deadline) {
    await sleep(d, NODE_UPDATE_POLL_MS);
    hosts = await readHosts(d);
    gate = runNodeGate(hosts, run);
    if (gate.kind !== 'wait') {
      await recordNodeStep(d, run.id, 'The node is updated; the run goes on.', true);
      return { kind: 'ok', note: gate.kind === 'note' ? gate.note : null, hosts };
    }
  }
  const error = `The node did not finish updating its agent within ${NODE_UPDATE_WAIT_MS / 60_000} minutes (${gate.why}). Check it on the Fleet page or run \`hexactra agent doctor\` on it.`;
  await recordNodeStep(d, run.id, error, false);
  return { kind: 'fail', error };
}

/** Creates the run's browser session. A failure is a message the run reports (`error`); nothing is thrown. */
export async function openFabricSession(d: HostDeps, session: FabricSession, run: SessionRun, opts: { ownerId?: string; resumed?: boolean }): Promise<OpenedSession> {
  try {
    let hosts = run.hostId ? await d.fabric.hosts() : await readHosts(d);
    // The node's agent against this console (#1296): wait while it updates itself, or a note when it cannot.
    const ready = await nodeReady(d, run, hosts);
    if (ready.kind === 'fail') return { kind: 'fail', error: ready.error };
    hosts = ready.hosts;
    const choice = chooseHost(hosts, run.hostId, run.hostFallback);
    if (choice.kind === 'fail') return { kind: 'fail', error: choice.error };
    if (choice.note) d.log.log(`run ${run.id}: ${choice.note}`);
    // The browser enforces the run's allowed sites too (#508), so a page cannot leave them on its own.
    const sites = fabricAllowedSites(runLimits(run).allowedDomains, readAppLimits(run.appLimits)?.allowedDomains ?? []);
    const request = { profile: run.profile, hostId: choice.hostId, label: `run ${run.id}`, allowedDomains: sites, ...(opts.ownerId ? { ownerId: opts.ownerId } : {}) };
    let sessionId: string;
    try {
      sessionId = await session.create(request);
    } catch (e) {
      // The node began an update between the check and the session (#1296): wait for it once, then try again.
      if (!/node_updating/.test(e instanceof Error ? e.message : String(e))) throw e;
      const again = await nodeReady(d, run, await readHosts(d));
      if (again.kind === 'fail') return { kind: 'fail', error: again.error };
      sessionId = await session.create(request);
    }
    // A new chat or task starts with a fresh browser (E40.5); a follow-up or a resumed run keeps it.
    const fresh = await freshStart(d, session, run, sessionId, { resumed: opts.resumed ?? false });
    const note = [choice.note, ready.note, fresh].filter(Boolean).join(' ') || null;
    return { kind: 'ok', sessionId, note };
  } catch (e) {
    return { kind: 'fail', error: `No browser available: ${e instanceof Error ? e.message : String(e)}` };
  }
}
