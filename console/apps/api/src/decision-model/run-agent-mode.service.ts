import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { DECISION_POINTS, type DecisionPoint } from '@marinoscar/hexactra-agent';

import { PrismaService } from '../prisma/prisma.service';
import { resolveLivePoints } from './live-points';
import { AGENT_MODES, AgentModeService, type AgentMode, type AgentModeReason, type AgentModeSource, type ResolvedAgentMode } from './resolve-agent-mode';
import { TaskAgentModeService } from './task-agent-mode.service';

/**
 * What a run's policy snapshot keeps of its agent mode (E62.8, #1403): written only when the mode is NOT Standard, so a Standard run's
 * snapshot is byte-identical to one taken before epic E62. The runner reads only this (E62.9 adds the gate that acts on it).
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
}

/** A resolved mode with the run's live points (E62.10), as the run's first advance gives it. */
export type RunStartAgentMode = ResolvedAgentMode & { live?: DecisionPoint[] };

const SOURCES: readonly AgentModeSource[] = ['run', 'task', 'user', 'forced_standard'];

/** A snapshot's `decisionModel`, read defensively: null when absent, malformed or Standard. `live` keeps only known points, once each. */
export function readSnapshotDecisionModel(snapshot: { decisionModel?: unknown } | null | undefined): SnapshotDecisionModel | null {
  const v = snapshot?.decisionModel as Partial<SnapshotDecisionModel> | null | undefined;
  if (!v || typeof v !== 'object') return null;
  if (v.mode !== 'decision_model' && v.mode !== 'compare') return null;
  if (!SOURCES.includes(v.source as AgentModeSource)) return null;
  const live = Array.isArray(v.live) ? DECISION_POINTS.filter((p) => (v.live as unknown[]).includes(p)) : [];
  return { mode: v.mode, source: v.source as AgentModeSource, ...(live.length ? { live } : {}) };
}

/** The snapshot field for a resolved mode: absent (undefined) for Standard. `live` only when the run has a live point (E62.10). */
export function snapshotDecisionModelOf(resolved: RunStartAgentMode): SnapshotDecisionModel | undefined {
  if (resolved.mode === 'standard') return undefined;
  const live = Array.isArray(resolved.live) ? DECISION_POINTS.filter((p) => resolved.live!.includes(p)) : [];
  return { mode: resolved.mode, source: resolved.source, ...(live.length ? { live } : {}) };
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
    private readonly tasks: TaskAgentModeService,
  ) {}

  /**
   * A start's `agentMode`, checked before anything is written: absent is null (the task's setting, then the default); present, it is
   * refused with `400 AGENT_MODE_UNAVAILABLE` while the administrator's switch or the user's own is off, or the backend has no key.
   */
  async checkOverride(userId: string, orgId: string | null, agentMode: AgentMode | null | undefined): Promise<ResolvedAgentMode | null> {
    if (agentMode === undefined || agentMode === null) return null;
    if (!(AGENT_MODES as readonly string[]).includes(agentMode)) throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'agentMode: unknown mode' });
    const resolved = await this.modes.resolveFor({ userId, orgId, task: null, run: agentMode });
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
   * task's setting, else the user's default; Standard while a switch is off. Recorded in `dm_runs` unless the administrator's switch is
   * off (then nothing is written: the feature is off for the deployment). Never throws: an error is Standard.
   */
  async forRunStart(run: AgentModeRun, orgId: string | null): Promise<RunStartAgentMode> {
    try {
      const db = this.prisma.forUser({ userId: run.userId });
      const recorded = await db.dmRun.findFirst({ where: { runId: run.id }, select: { agentMode: true, source: true } });
      const override = recorded?.source === 'run' && (AGENT_MODES as readonly string[]).includes(recorded.agentMode) ? (recorded.agentMode as AgentMode) : null;
      const task = run.taskId ? await this.tasks.taskMode(run.userId, run.taskId) : null;
      const resolved = await this.modes.resolveFor({ userId: run.userId, orgId, task, run: override });
      if (recorded || resolved.reason !== 'admin_off') {
        const row = { agentMode: resolved.mode, source: resolved.source, reason: resolved.reason ?? null };
        await db.dmRun.upsert({ where: { runId: run.id }, create: { runId: run.id, userId: run.userId, ...row }, update: row });
      }
      if (resolved.mode !== 'decision_model') return resolved;
      // E62.10: the points that act in this run, from the server's list and the backend version's calibrated thresholds.
      const admin = await this.modes.adminSettings();
      const live = resolveLivePoints({ mode: resolved.mode, backend: admin.backend, model: admin.model });
      return live.length ? { ...resolved, live } : resolved;
    } catch (err) {
      this.log.warn(`run ${run.id}: agent mode not resolved, running Standard: ${err instanceof Error ? err.name : 'error'}`);
      return { mode: 'standard', source: 'forced_standard' };
    }
  }

  /** A run's recorded mode, or null (a run from before epic E62, a benchmark trial, or the feature off). */
  async recorded(userId: string, runId: string): Promise<{ mode: AgentMode; source: AgentModeSource; reason: AgentModeReason | null } | null> {
    const row = await this.prisma.forUser({ userId }).dmRun.findFirst({ where: { runId }, select: { agentMode: true, source: true, reason: true } });
    return row ? { mode: row.agentMode as AgentMode, source: row.source as AgentModeSource, reason: (row.reason as AgentModeReason | null) ?? null } : null;
  }
}
