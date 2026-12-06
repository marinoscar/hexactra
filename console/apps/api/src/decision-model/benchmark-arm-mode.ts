// A benchmark arm's agent mode (E62.17, #1460; decision record console/docs/decisions/decision-model.md, "Benchmarks"). A benchmark compares
// agent policies on the challenge suite; an arm runs in the agent mode its policy's setting names (E62.16), so the suite can measure the
// decision model against today's agent. The mode is read ONCE, when the benchmark is created, and frozen into the benchmark's config next to
// the arm: a trial's run takes its mode from there and never from the owner's settings at run time, so a benchmark is reproducible and its
// trials stay isolated (E56, `benchmarkIsolated`). At a trial's start only the administrator's kill switch and the backend's key are read
// again (`RunAgentModeService.forBenchmarkTrial`): off, the trial runs Standard and says why. Nothing here ever fails a benchmark.
import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';

import { PolicyAgentModeService } from './policy-agent-mode.service';
import { AgentModeService, resolveAgentMode, type AgentModeSource, type DecisionModelSwitches, type PolicyAgentMode } from './resolve-agent-mode';

/**
 * Why an arm whose policy asks for the decision model runs Standard: a switch forced it (`admin_off`, `no_key`, `user_off`), or the
 * policy says Compare (`compare`), which a benchmark arm does not run: one arm is one mode, and a benchmark lists a policy once. To
 * compare the two modes, compare an arm whose policy says Decision model with one whose policy says Standard.
 */
export const BENCHMARK_ARM_MODE_REASONS = ['admin_off', 'no_key', 'user_off', 'compare'] as const;
export type BenchmarkArmModeReason = (typeof BENCHMARK_ARM_MODE_REASONS)[number];

/** Where an arm's mode came from: the policy's setting, the user's default (the policy says "Use my default"), or a switch that forced Standard. */
export const BENCHMARK_ARM_MODE_SOURCES = ['policy', 'user', 'forced_standard'] as const satisfies readonly AgentModeSource[];

/**
 * One arm's mode as the benchmark's stored config keeps it (`agentModes`, next to `policies`). Only an arm whose policy asks for something
 * other than Standard has an entry: a benchmark whose arms are all Standard stores none, and reads exactly as before.
 */
export const benchmarkArmModeSchema = z.object({
  ref: z.string(),
  agentMode: z.enum(['standard', 'decision_model']).describe('The mode the arm runs: `decision_model` (in shadow until a point is calibrated), or `standard` with `reason`.'),
  source: z.enum(BENCHMARK_ARM_MODE_SOURCES),
  reason: z.enum(BENCHMARK_ARM_MODE_REASONS).optional().describe('Why an arm whose policy asks for the decision model runs Standard.'),
});
export type BenchmarkArmMode = z.infer<typeof benchmarkArmModeSchema>;

/**
 * The pure rule: null when the arm's policy asks for Standard (with every switch on, it would resolve to Standard); otherwise what the arm
 * runs with the switches as they are now. The switches are read as `resolveAgentMode` reads them; a run override never applies to a
 * benchmark.
 */
export function benchmarkArmMode(ref: string, switches: Pick<DecisionModelSwitches, 'admin' | 'user'>, policy: PolicyAgentMode | null): BenchmarkArmMode | null {
  const user = { enabled: switches.user.enabled, defaultMode: switches.user.defaultMode };
  const wanted = resolveAgentMode({ admin: { enabled: true, keyPresent: true }, user: { ...user, enabled: true }, policy, run: null });
  if (wanted.mode === 'standard') return null;
  const actual = resolveAgentMode({ admin: { enabled: switches.admin.enabled, keyPresent: switches.admin.keyPresent }, user, policy, run: null });
  if (actual.source === 'forced_standard') return { ref, agentMode: 'standard', source: 'forced_standard', reason: actual.reason as BenchmarkArmModeReason };
  const source = actual.source === 'user' ? 'user' : 'policy';
  if (actual.mode === 'compare') return { ref, agentMode: 'standard', source, reason: 'compare' };
  if (actual.mode === 'decision_model') return { ref, agentMode: 'decision_model', source };
  return null;
}

/** Reads the switches and each arm's policy setting when a benchmark is created. */
@Injectable()
export class BenchmarkArmModeService {
  private readonly log = new Logger(BenchmarkArmModeService.name);

  constructor(
    private readonly modes: AgentModeService,
    private readonly policyModes: PolicyAgentModeService,
  ) {}

  /**
   * The arms' modes, in the arms' order, only for arms that are not plain Standard; empty when every arm is Standard. Never throws: an
   * error reads as Standard for every arm (the benchmark starts as it did before epic E62).
   */
  async forBenchmark(userId: string, orgId: string | null, refs: readonly string[]): Promise<BenchmarkArmMode[]> {
    try {
      const switches = await this.modes.switches(userId, { orgId });
      const out: BenchmarkArmMode[] = [];
      for (const ref of refs) {
        const arm = benchmarkArmMode(ref, switches, await this.policyModes.policyMode(userId, ref));
        if (arm) out.push(arm);
      }
      return out;
    } catch (err) {
      this.log.warn(`benchmark arm modes not read, every arm runs Standard: ${err instanceof Error ? err.name : 'error'}`);
      return [];
    }
  }
}
