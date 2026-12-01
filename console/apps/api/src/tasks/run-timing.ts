// Where a run's time went (E58.27, #1278): the owner watches the node's browser sit still and reads it as "the browser is not responding";
// this says, from facts the server recorded, how much of the run was the model thinking, the browser and the tools acting, the site loading,
// and the run waiting for its owner. Pure: the run page, the export and the policy editor's model speed all read it from here.
import type { Tier } from '../policies/agent-policy.schema';

/** A model is called slow above this average per call (E58.27): the run page names it and the policy editor warns. */
export const SLOW_MODEL_MS = 8_000;

/** Actions whose time is the site's, not the browser's: waiting for an element or a download. */
const SITE_WAIT_ACTIONS = new Set(['wait_for', 'wait_for_download']);

export interface RunTimingParts {
  /** Waiting for the model (the sum of each call's latency); null for a run from before it was measured. */
  modelMs: number | null;
  /** The browser and the tools acting (each action step's own time). */
  toolsMs: number;
  /** Waiting for the site: the run's waits for a page to finish loading, and the agent's waits for an element or a download. */
  siteMs: number;
  /** Waiting for the owner: a question, a takeover or a pause (the time the run was not running). */
  ownerMs: number;
  /** The rest of the running time: starting up, screenshots, saving, the run's own checks. */
  otherMs: number;
}

export interface RunModelTime {
  /** `provider:model`, as the provider served it. */
  model: string;
  /** The policy tiers this model served in the run (from the run's policy snapshot); empty when not known. */
  tiers: Tier[];
  calls: number;
  /** Average milliseconds per call. */
  avgMs: number;
}

export interface RunTiming {
  /** From the start of the run to its end (or now, while it runs); 0 before it started. */
  totalMs: number;
  parts: RunTimingParts;
  /** Per model, slowest first. Empty when the run has no measured calls. */
  models: RunModelTime[];
  /** The slowest model the run used, and the tier it served; null without measured calls. */
  slowest: (RunModelTime & { slow: boolean }) | null;
}

export interface RunTimingRun {
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt?: Date;
  activeMs: number;
  activeSince: Date | null;
  modelMs: number;
  modelCalls: number;
  models?: string[];
  modelTime?: unknown;
}

export interface RunTimingStep {
  kind: string;
  action: string | null;
  durationMs: number | null;
  summary: string | null;
  /** When the step was recorded: the end of the wait it reports. Without it, waits are summed as they are. */
  createdAt?: Date | string | null;
}

/** The total length of the intervals, overlaps counted once (two waits for the same page may be reported side by side). */
function unionMs(intervals: Array<[number, number]>): number {
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of [...intervals].sort((x, y) => x[0] - y[0])) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

/** The seconds of a busy wait, from the run's own words (`busy.ts`): "Waited 4 s for …" or "… still loading after 30 s (…)". */
export function busyWaitMs(summary: string | null): number {
  const m = /^Waited (\d+) s\b/.exec(summary ?? '') ?? /still loading after (\d+) s\b/.exec(summary ?? '');
  return m ? Number(m[1]) * 1000 : 0;
}

/** `{ "provider:model": { calls, ms } }` as stored (`runs.model_time`); anything else reads as empty. */
export function readModelTime(value: unknown): Record<string, { calls: number; ms: number }> {
  const out: Record<string, { calls: number; ms: number }> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const calls = Number((v as { calls?: unknown })?.calls);
    const ms = Number((v as { ms?: unknown })?.ms);
    if (Number.isFinite(calls) && calls > 0 && Number.isFinite(ms) && ms >= 0) out[k.slice(0, 160)] = { calls, ms };
  }
  return out;
}

/** How long the model took per model (E58.27): the stored per-model time, or, for a run that used one model, its totals. */
export function modelTimes(run: Pick<RunTimingRun, 'modelMs' | 'modelCalls' | 'models' | 'modelTime'>, tierOf: (model: string) => Tier[] = () => []): RunModelTime[] {
  const stored = readModelTime(run.modelTime);
  if (!Object.keys(stored).length && run.modelMs > 0 && run.modelCalls > 0 && (run.models ?? []).length === 1) stored[run.models![0]!] = { calls: run.modelCalls, ms: run.modelMs };
  return Object.entries(stored)
    .map(([model, t]) => ({ model, tiers: tierOf(model), calls: t.calls, avgMs: Math.round(t.ms / t.calls) }))
    .sort((a, b) => b.avgMs - a.avgMs || a.model.localeCompare(b.model));
}

/** Where the run's time went, from its row and its steps. `nowMs` closes a run that is still going. */
export function runTiming(run: RunTimingRun, steps: readonly RunTimingStep[], tierOf: (model: string) => Tier[] = () => [], nowMs = Date.now()): RunTiming {
  const start = run.startedAt?.getTime() ?? null;
  const totalMs = start === null ? 0 : Math.max(0, (run.finishedAt?.getTime() ?? nowMs) - start);
  const activeMs = Math.min(totalMs, run.activeMs + (run.activeSince ? Math.max(0, nowMs - run.activeSince.getTime()) : 0));
  let toolsMs = 0;
  const waits: Array<[number, number]> = [];
  let unplaced = 0;
  for (const s of steps) {
    const wait = s.kind === 'note' && s.action === 'busy_wait' ? busyWaitMs(s.summary) : s.kind === 'action' && s.action && SITE_WAIT_ACTIONS.has(s.action) ? Math.max(0, s.durationMs ?? 0) : null;
    if (wait === null) {
      if (s.kind === 'action') toolsMs += Math.max(0, s.durationMs ?? 0);
      continue;
    }
    const end = s.createdAt ? new Date(s.createdAt).getTime() : NaN;
    if (Number.isFinite(end)) waits.push([end - wait, end]);
    else unplaced += wait;
  }
  const modelMs = run.modelMs > 0 ? run.modelMs : run.modelCalls > 0 ? null : 0;
  const ownerMs = Math.max(0, totalMs - activeMs);
  // The site's waits, overlaps once, and never more than the running time the model and the tools left.
  const siteMs = Math.min(unionMs(waits) + unplaced, Math.max(0, activeMs - (modelMs ?? 0) - toolsMs));
  const otherMs = Math.max(0, activeMs - (modelMs ?? 0) - toolsMs - siteMs);
  const models = modelTimes(run, tierOf);
  const top = models[0] ?? null;
  return { totalMs, parts: { modelMs, toolsMs, siteMs, ownerMs, otherMs }, models, slowest: top ? { ...top, slow: top.avgMs > SLOW_MODEL_MS } : null };
}

/** The tiers each model served, from a run's policy snapshot (the resolved tiers, or the legacy map). */
export function tiersByModel(snapshot: { resolvedTiers?: Partial<Record<Tier, { model: string | null } | null>> | null; tiers?: Partial<Record<Tier, { provider: string | null; model: string | null }>> | null } | null): (model: string) => Tier[] {
  const map = new Map<string, Tier[]>();
  for (const tier of ['fast', 'standard', 'frontier'] as const) {
    const resolved = snapshot?.resolvedTiers?.[tier]?.model ?? null;
    const legacy = snapshot?.tiers?.[tier];
    const model = resolved ?? (legacy?.model ? (legacy.provider ? `${legacy.provider}:${legacy.model}` : legacy.model) : null);
    if (model) map.set(model, [...(map.get(model) ?? []), tier]);
  }
  return (model) => map.get(model) ?? map.get(model.slice(model.indexOf(':') + 1)) ?? [];
}
