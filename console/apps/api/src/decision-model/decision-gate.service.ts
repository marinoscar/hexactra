// What the runner host needs to bind the decision gate (E62.9, #1404; decision record console/docs/decisions/decision-model.md, "When it
// acts", "Storage", "Decider of a step"). The runner binds it only through `decisionGateFor` (runner/host/decision-port.ts), which is
// reached only for a run whose snapshot says `decision_model` (a `compare` arm included, E62.12): a Standard run never constructs anything here.
//   - the backend: the administrator's backend and model, read when the run first asks, through E62.6's `DecisionPortFactory`
//     (OpenAI Decisions or a Jev-format backend);
//   - the kill switch: `AgentModeService.isDecisionModelLive`, read fresh before every decision-model round;
//   - the record: one `dm_decisions` row per question asked (ids, values and numbers only, never the state);
//   - the decider of a step: `decision_model` for the steps a row says the decision model ran, joined on `seq` (never a `run_steps` column).
// The adapter counts the run's usage itself (`DecisionUsage`: `dm_run_usage`, `dm_usage_daily`) when it is given the run's id.
import { Injectable, Logger, Optional } from '@nestjs/common';
import { safeDecisionPort, type DecisionPort, type DecisionRecord, type DecisionThresholdsLookup } from '@marinoscar/hexactra-agent';

import { PrismaService } from '../prisma/prisma.service';
import { DecisionPortFactory, type DecisionPortWho } from './decision-port.factory';
import { AgentModeService } from './resolve-agent-mode';

/** Whose run the gate is bound for. */
export interface DecisionGateWho {
  userId: string;
  orgId: string | null;
  runId: string;
}

/**
 * What the runner host binds the gate with: the service's four calls, and (tests only, E62.10) a thresholds table to use instead of the
 * calibrated one. The service never sets `thresholds`: production always reads `DECISION_THRESHOLDS`.
 */
export type DecisionGateBinding = Pick<DecisionGateService, 'backendPort' | 'identity' | 'enabled' | 'record'> & { thresholds?: DecisionThresholdsLookup };

/** What an acting row may name that is not a step the decision model ran: the start of the learned sign-in routine (E62.10). */
const NO_STEP_TOOLS = ['sign_in_routine'] as const;

/** Who chose a step: the decision model, or (any step without an acting row) the LLM or a replayed procedure. */
export type StepDecider = 'decision_model';

/**
 * The backend port of a run: the administrator's chosen backend and model (OpenAI Decisions or a Jev-format backend) through E62.6's
 * `DecisionPortFactory.chosenDecisionPort`, resolved when the run first asks (once per job). Never throws: a factory error answers null
 * (an LLM round), and the factory's port is itself `safeDecisionPort`-wrapped.
 */
export function chosenBackendPort(factory: Pick<DecisionPortFactory, 'chosenDecisionPort'>, who: DecisionPortWho): DecisionPort {
  let chosen: Promise<DecisionPort | null> | null = null;
  const port = () => (chosen ??= factory.chosenDecisionPort(who).catch(() => null));
  return safeDecisionPort({
    ask: async (state, questions, signal) => {
      const p = await port();
      return p ? p.ask(state, questions, signal) : null;
    },
    label: () => 'decision model',
  });
}

/** A record row as `dm_decisions` keeps it (bounded strings; a non-finite number is null). */
export function decisionRow(who: DecisionGateWho, r: DecisionRecord) {
  const cut = (s: string | null, n: number) => (s === null ? null : s.slice(0, n));
  return {
    runId: who.runId,
    userId: who.userId,
    round: Math.max(0, Math.trunc(r.round)),
    seq: Math.max(0, Math.trunc(r.seq)),
    point: r.point,
    backend: r.backend.slice(0, 32),
    model: r.model.slice(0, 128),
    modelVersion: r.modelVersion.slice(0, 128),
    answer: cut(r.answer, 32),
    p: typeof r.p === 'number' && Number.isFinite(r.p) ? r.p : null,
    agree: r.agree,
    acted: r.acted,
    handBack: cut(r.handBack, 24),
    tool: cut(r.tool, 64),
    latencyMs: Math.max(0, Math.round(Number.isFinite(r.latencyMs) ? r.latencyMs : 0)),
    live: r.live,
  };
}

@Injectable()
export class DecisionGateService {
  private readonly log = new Logger('DecisionGate');

  constructor(
    private readonly prisma: PrismaService,
    private readonly modes: AgentModeService,
    @Optional() private readonly ports?: DecisionPortFactory,
  ) {}

  /** The run's backend port (see {@link chosenBackendPort}); every call is counted in the run's usage by the adapter. */
  backendPort(who: DecisionGateWho): DecisionPort {
    if (!this.ports) return safeDecisionPort({ ask: async () => null, label: () => 'decision model' });
    return chosenBackendPort(this.ports, { userId: who.userId, orgId: who.orgId, runId: who.runId });
  }

  /** The administrator's backend and model, for the record of a call that gave no answer. */
  async identity(): Promise<{ backend: string; model: string; modelVersion: string }> {
    const s = await this.modes.adminSettings();
    return { backend: s.backend, model: s.model, modelVersion: s.model };
  }

  /** The kill switch, read fresh: false on any error. */
  async enabled(orgId: string | null): Promise<boolean> {
    return this.modes.isDecisionModelLive({ orgId });
  }

  /** Keeps one round's rows. Never throws: a failure is logged by its name and the run goes on. */
  async record(who: DecisionGateWho, rows: readonly DecisionRecord[]): Promise<void> {
    if (!rows.length) return;
    try {
      await this.prisma.forUser({ userId: who.userId }).dmDecision.createMany({ data: rows.map((r) => decisionRow(who, r)) });
    } catch (err) {
      this.log.warn(`run ${who.runId}: decision record not kept: ${err instanceof Error ? err.name : 'error'}`);
    }
  }

  /**
   * The steps of a run the decision model chose, by `seq`: every step not listed was the LLM's (or a replayed procedure's). Only a row
   * that ran a tool counts (E62.10): a D3 that started the learned sign-in routine (the routine's steps are the routine's) and a D5 answer
   * inside a replay (the steps are the procedure's) name no step of their own.
   */
  async deciders(userId: string, runId: string): Promise<Map<number, StepDecider>> {
    const rows = await this.prisma.forUser({ userId }).dmDecision.findMany({ where: { runId, acted: true, AND: [{ tool: { not: null } }, { tool: { notIn: [...NO_STEP_TOOLS] } }] }, select: { seq: true } });
    return new Map(rows.map((r) => [r.seq, 'decision_model' as const]));
  }
}
