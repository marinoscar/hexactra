import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { DECISION_POINTS, type DecisionPoint } from '@marinoscar/hexactra-agent';

import { PrismaService } from '../prisma/prisma.service';
import { alternateNext, armMode, comparisonArmOf, type ComparisonArm, type ComparisonKind, type ConcreteMode } from './comparisons';
import { resolveLivePoints } from './live-points';
import { PolicyAgentModeService } from './policy-agent-mode.service';
import { AGENT_MODE_SOURCES, AGENT_MODES, AgentModeService, type AgentMode, type AgentModeReason, type AgentModeSource, type ResolvedAgentMode } from './resolve-agent-mode';

/**
 * What a run's policy snapshot keeps of its agent mode (E62.8, #1403): written only when the mode is NOT Standard, so a Standard run's
 * snapshot is byte-identical to one taken before epic E62. The runner reads only this (E62.9 adds the gate that acts on it).
 *
 * `mode` is the CONCRETE mode the run runs (E62.12, #1407): `compare` is turned into one arm before the snapshot is written, so it never
 * reaches the runner (`readSnapshotDecisionModel` reads a stray `compare` as Standard). A run of a comparison carries its `comparisonId`
 * and `arm` (`first` or `second`); the Standard arm of a comparison has NO `decisionModel` at all (its arm is in `dm_runs` and
 * `dm_comparisons` only), so its snapshot is byte-identical to any Standard run's.
 */
export interface SnapshotDecisionModel {
  mode: Exclude<AgentMode, 'standard'>;
  source: AgentModeSource;
  /**
   * The decision points that act in this run (E62.9): absent or empty, every point runs in shadow (asked and recorded, the LLM decides).
   * Resolved at the run's first advance (E62.10, `resolveLivePoints`): the mode `decision_model`, the point in `LIVE_POINTS` and the
   * backend version's thresholds calibrated for it. Never written from a page, a model or the owner's text.
   */
  live?: DecisionPoint[];
  comparisonId?: string;
  arm?: ComparisonArm;
}

/** A resolved mode with the run's live points (E62.10), as the run's first advance gives it. */
export type RunStartAgentMode = RunModeResolution;

const SOURCES: readonly AgentModeSource[] = AGENT_MODE_SOURCES;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A snapshot's `decisionModel`, read defensively: null when absent, malformed or Standard. `live` keeps only known points, once each.
 * `compare` is never a mode the runner runs (E62.12): a snapshot that holds it reads as Standard (null).
 */
export function readSnapshotDecisionModel(snapshot: { decisionModel?: unknown } | null | undefined): SnapshotDecisionModel | null {
  const v = snapshot?.decisionModel as Partial<SnapshotDecisionModel> | null | undefined;
  if (!v || typeof v !== 'object') return null;
  if (v.mode !== 'decision_model') return null;
  if (!SOURCES.includes(v.source as AgentModeSource)) return null;
  const live = Array.isArray(v.live) ? DECISION_POINTS.filter((p) => (v.live as unknown[]).includes(p)) : [];
  const comparison = typeof v.comparisonId === 'string' && UUID.test(v.comparisonId) && (v.arm === 'first' || v.arm === 'second') ? { comparisonId: v.comparisonId, arm: v.arm } : {};
  return { mode: v.mode, source: v.source as AgentModeSource, ...(live.length ? { live } : {}), ...comparison };
}

/**
 * A run's mode as the run start resolved it (E62.12): always a concrete mode, the comparison it is an arm of, if any, and the run's live
 * points (E62.10), only for `decision_model`.
 */
export interface RunModeResolution extends ResolvedAgentMode {
  mode: ConcreteMode;
  comparison?: { id: string; kind: ComparisonKind; arm: ComparisonArm };
  live?: DecisionPoint[];
}

/**
 * The snapshot field for a resolved mode: absent (undefined) for Standard, a Standard arm of a comparison included. `live` only when the
 * run has a live point (E62.10); `comparisonId` and `arm` only for an arm of a comparison (E62.12).
 */
export function snapshotDecisionModelOf(resolved: ResolvedAgentMode & { comparison?: RunModeResolution['comparison']; live?: DecisionPoint[] }): SnapshotDecisionModel | undefined {
  if (resolved.mode !== 'decision_model') return undefined;
  const live = Array.isArray(resolved.live) ? DECISION_POINTS.filter((p) => resolved.live!.includes(p)) : [];
  return {
    mode: resolved.mode,
    source: resolved.source,
    ...(live.length ? { live } : {}),
    ...(resolved.comparison ? { comparisonId: resolved.comparison.id, arm: resolved.comparison.arm } : {}),
  };
}

/** The run facts the resolution reads. */
export interface AgentModeRun {
  id: string;
  userId: string;
  taskId: string | null;
}

/**
 * A run's agent mode (E62.8, #1403): the override a start may send (`agentMode`), checked and recorded when the run is created, and the
 * one resolution at the run's first advance (`resolveAgentMode`, through {@link AgentModeService}) that the policy snapshot keeps.
 * `dm_runs` holds one row per run: the mode, its source and reason. Nothing here changes a run's sites, confirmation, budgets or tiers.
 */
@Injectable()
export class RunAgentModeService {
  private readonly log = new Logger(RunAgentModeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly modes: AgentModeService,
    private readonly policyModes: PolicyAgentModeService,
  ) {}

  /**
   * A start's `agentMode`, checked before anything is written: absent is null (the policy's setting, then the default); present, it is
   * refused with `400 AGENT_MODE_UNAVAILABLE` while the administrator's switch or the user's own is off, or the backend has no key.
   */
  async checkOverride(userId: string, orgId: string | null, agentMode: AgentMode | null | undefined): Promise<ResolvedAgentMode | null> {
    if (agentMode === undefined || agentMode === null) return null;
    if (!(AGENT_MODES as readonly string[]).includes(agentMode)) throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'agentMode: unknown mode' });
    const resolved = await this.modes.resolveFor({ userId, orgId, policy: null, run: agentMode });
    if (resolved.source !== 'run') {
      throw new BadRequestException({ code: 'AGENT_MODE_UNAVAILABLE', message: resolved.reason === 'user_off' ? 'Turn on the decision model in your settings first' : resolved.reason === 'no_key' ? 'The decision model has no key: ask your administrator' : 'The decision model is turned off by your administrator' });
    }
    return resolved;
  }

  /** The `dm_runs` row a checked override writes with the run (nested in its create, so it exists before the run's job). */
  static overrideRow(userId: string, resolved: ResolvedAgentMode | null): { dm: { create: { userId: string; agentMode: AgentMode; source: AgentModeSource; reason: AgentModeReason | null } } } | Record<string, never> {
    return resolved ? { dm: { create: { userId, agentMode: resolved.mode, source: resolved.source, reason: resolved.reason ?? null } } } : {};
  }

  /**
   * The run's mode, resolved once at its first advance (the policy snapshot): the run's own override (recorded at its start), else the
   * user's setting of the policy the run resolved to (`policyRef`, the snapshot's `ref`; E62.16), else the user's default; Standard while a switch is off. Recorded in `dm_runs` unless the administrator's switch is
   * off (then nothing is written: the feature is off for the deployment). Never throws: an error is Standard.
   *
   * `compare` (E62.12) is turned into a concrete mode here, before anything reads it: a run of a paired comparison was given its arm when
   * it was created (`dm_runs`, source `run`); any other run of a task whose mode resolves to Compare alternates ({@link alternate}). A run with no task
   * has nothing to alternate with and runs Standard.
   */
  async forRunStart(run: AgentModeRun, orgId: string | null, policyRef: string | null = null): Promise<RunModeResolution> {
    try {
      const db = this.prisma.forUser({ userId: run.userId });
      const recorded = await db.dmRun.findFirst({ where: { runId: run.id }, select: { agentMode: true, source: true, comparisonId: true } });
      const override = recorded?.source === 'run' && (AGENT_MODES as readonly string[]).includes(recorded.agentMode) ? (recorded.agentMode as AgentMode) : null;
      const policy = override === null ? await this.policyModes.policyMode(run.userId, policyRef) : null;
      const resolved = await this.modes.resolveFor({ userId: run.userId, orgId, policy, run: override });
      let out: RunModeResolution;
      if (resolved.mode === 'compare') {
        out = run.taskId ? { ...resolved, ...(await this.alternate(run as AgentModeRun & { taskId: string }, resolved.source)) } : { ...resolved, mode: 'standard' };
      } else {
        const comparison = recorded?.comparisonId ? await this.comparisonOf(run.userId, recorded.comparisonId, run.id) : null;
        out = { ...resolved, mode: resolved.mode, ...(comparison ? { comparison } : {}) };
      }
      if (recorded || resolved.reason !== 'admin_off') {
        const row = { agentMode: out.mode, source: out.source, reason: out.reason ?? null };
        await db.dmRun.upsert({ where: { runId: run.id }, create: { runId: run.id, userId: run.userId, ...row }, update: row });
      }
      if (out.mode !== 'decision_model') return out;
      // E62.10: the points that act in this run, from the server's list and the backend version's calibrated thresholds.
      const admin = await this.modes.adminSettings();
      const live = resolveLivePoints({ mode: out.mode, backend: admin.backend, model: admin.model });
      return live.length ? { ...out, live } : out;
    } catch (err) {
      this.log.warn(`run ${run.id}: agent mode not resolved, running Standard: ${err instanceof Error ? err.name : 'error'}`);
      return { mode: 'standard', source: 'forced_standard' };
    }
  }

  /**
   * A benchmark trial's mode (E62.17, #1460), at its first advance: the arm's mode frozen in the benchmark's config (the trial's context,
   * `benchmarkAgentMode`), never the owner's settings now. Only the administrator's switch and the backend's key are read again: off, the
   * trial runs Standard (`forced_standard`, `admin_off` or `no_key`), and the benchmark goes on. The trial's own `dm_runs` row is written
   * either way (deleted with its run). Live points resolve as for any run (`resolveLivePoints`). Never throws: an error is Standard.
   */
  async forBenchmarkTrial(run: AgentModeRun, orgId: string | null, arm: { mode: 'decision_model'; source: 'policy' | 'user' }): Promise<RunModeResolution> {
    try {
      const admin = await this.modes.adminSettings();
      const ready = admin.enabled && (await this.modes.isDecisionModelLive({ orgId }));
      const out: RunModeResolution = ready ? { mode: arm.mode, source: arm.source } : { mode: 'standard', source: 'forced_standard', reason: admin.enabled ? 'no_key' : 'admin_off' };
      const row = { agentMode: out.mode, source: out.source, reason: out.reason ?? null };
      await this.prisma.forUser({ userId: run.userId }).dmRun.upsert({ where: { runId: run.id }, create: { runId: run.id, userId: run.userId, ...row }, update: row });
      if (out.mode !== 'decision_model') return out;
      const live = resolveLivePoints({ mode: out.mode, backend: admin.backend, model: admin.model });
      return live.length ? { ...out, live } : out;
    } catch (err) {
      this.log.warn(`run ${run.id}: benchmark arm mode not resolved, running Standard: ${err instanceof Error ? err.name : 'error'}`);
      return { mode: 'standard', source: 'forced_standard' };
    }
  }

  /** The comparison a run is an arm of, from `dm_comparisons` (server state only). */
  private async comparisonOf(userId: string, comparisonId: string, runId: string): Promise<RunModeResolution['comparison'] | null> {
    const c = await this.prisma.forUser({ userId }).dmComparison.findFirst({ where: { id: comparisonId }, select: { id: true, kind: true, firstRunId: true, secondRunId: true } });
    const arm = c ? comparisonArmOf(c, runId) : null;
    return c && arm ? { id: c.id, kind: c.kind as ComparisonKind, arm } : null;
  }

  /**
   * Alternate (E62.12, the default of Compare): each run of a task under Compare takes the other mode from the task's last alternate run, A, B, A, B,
   * scheduled runs included. Two consecutive runs make one `alternate` comparison. Decided under a lock on the task, so two runs starting
   * at once never take the same turn, and once per run: a retried start finds the run's own comparison and keeps its arm.
   */
  private async alternate(run: AgentModeRun & { taskId: string }, source: AgentModeSource): Promise<{ mode: ConcreteMode; comparison: NonNullable<RunModeResolution['comparison']> }> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dm-alternate:${run.taskId}`}, 0))`;
      const mine = await tx.dmComparison.findFirst({ where: { userId: run.userId, kind: 'alternate', OR: [{ firstRunId: run.id }, { secondRunId: run.id }] } });
      if (mine) {
        const arm = comparisonArmOf(mine, run.id)!;
        const recorded = await tx.dmRun.findFirst({ where: { runId: run.id }, select: { agentMode: true } });
        const mode: ConcreteMode = recorded?.agentMode === 'decision_model' ? 'decision_model' : recorded?.agentMode === 'standard' ? 'standard' : armMode(mine.order, arm);
        return { mode, comparison: { id: mine.id, kind: 'alternate' as const, arm } };
      }
      const last = await tx.dmComparison.findFirst({ where: { userId: run.userId, taskId: run.taskId, kind: 'alternate' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
      const next = alternateNext(last);
      let comparisonId: string;
      if (next.arm === 'second' && last) {
        await tx.dmComparison.update({ where: { id: last.id }, data: { secondRunId: run.id, status: 'done' } });
        comparisonId = last.id;
      } else {
        const created = await tx.dmComparison.create({ data: { userId: run.userId, taskId: run.taskId, kind: 'alternate', order: next.order, status: 'open', firstRunId: run.id } });
        comparisonId = created.id;
      }
      await tx.dmRun.upsert({ where: { runId: run.id }, create: { runId: run.id, userId: run.userId, agentMode: next.mode, source, comparisonId }, update: { comparisonId } });
      return { mode: next.mode, comparison: { id: comparisonId, kind: 'alternate' as const, arm: next.arm } };
    });
  }

  /**
   * Whether this run is the SECOND run of a paired comparison (E62.12): then every commit-class step asks the owner and no saved approval
   * covers it. Read only from `dm_comparisons` (its run ids are fixed when the comparison is created, before either run exists), never
   * from the model, a page or the run's own text. An error reads as true: asking the owner is the safe side.
   */
  async asksEveryCommit(userId: string, runId: string): Promise<boolean> {
    try {
      return (await this.prisma.forUser({ userId }).dmComparison.count({ where: { secondRunId: runId, kind: 'paired' } })) > 0;
    } catch (err) {
      this.log.warn(`run ${runId}: comparison not read, asking before every commit: ${err instanceof Error ? err.name : 'error'}`);
      return true;
    }
  }

  /** A run's recorded mode, or null (a run from before epic E62, a benchmark trial, or the feature off). */
  async recorded(userId: string, runId: string): Promise<{ mode: AgentMode; source: AgentModeSource; reason: AgentModeReason | null } | null> {
    const row = await this.prisma.forUser({ userId }).dmRun.findFirst({ where: { runId }, select: { agentMode: true, source: true, reason: true } });
    return row ? { mode: row.agentMode as AgentMode, source: row.source as AgentModeSource, reason: (row.reason as AgentModeReason | null) ?? null } : null;
  }
}
