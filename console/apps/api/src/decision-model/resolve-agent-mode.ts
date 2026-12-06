// How a run's agent mode is resolved (E62.15, #1412; decision record `console/docs/decisions/decision-model.md`, "Settings"):
//
//   run override (agentMode) > the setting of the policy the run resolved to > user default > Standard
//
// (E62.16, #1452: the per-item setting is the agent policy's, per user, not the task's.)
//
// with two overrides that force Standard: the administrator's switch off or the backend with no key, and the user's switch off. One pure
// function decides; a small service reads the switches for it. E62.8 resolves once at run start into the policy snapshot and records the
// source in `dm_runs`; the runner reads only the snapshot, except the administrator's kill switch, which E62.9 reads at every round
// through `isDecisionModelLive`.
import { Injectable, Logger, Optional } from '@nestjs/common';
import { SystemSettingsService } from '@marinoscar/platform-api/settings';

import { PrismaService } from '../prisma/prisma.service';
import { backendReady, DecisionKeyStatusService } from './decision-key-status';
import { readDecisionModelSystemSettings, readDecisionModelUserSettings, type DecisionModelSystemSettings, type DecisionModelUserView } from './decision-model.settings';

/** A run's way of running: today's agent, the decision model, or the two compared. */
export type AgentMode = 'standard' | 'decision_model' | 'compare';
/** A policy's setting (per user, E62.16): "Use my default" (`default`, or no setting: `null`), or a mode. */
export type PolicyAgentMode = 'default' | AgentMode;

export const AGENT_MODES = ['standard', 'decision_model', 'compare'] as const satisfies readonly AgentMode[];
export const POLICY_AGENT_MODES = ['default', ...AGENT_MODES] as const satisfies readonly PolicyAgentMode[];

export interface ResolveAgentModeInput {
  admin: { enabled: boolean; keyPresent: boolean };
  user: { enabled: boolean; defaultMode: AgentMode };
  /** The setting of the policy the run resolved to (E62.16). */
  policy: PolicyAgentMode | null;
  run: AgentMode | null;
}

/**
 * Where a mode came from. `policy`: the setting of the run's policy (E62.16). `task` is never written now: it is the source of a run
 * resolved before E62.16 (the per-task setting of E62.8), still read in `dm_runs` and old snapshots.
 */
export type AgentModeSource = 'run' | 'policy' | 'task' | 'user' | 'forced_standard';
/** Every source a stored row or snapshot may hold. */
export const AGENT_MODE_SOURCES = ['run', 'policy', 'task', 'user', 'forced_standard'] as const satisfies readonly AgentModeSource[];
/** Why: `admin_off`, `no_key` and `user_off` force Standard; `default` marks a mode taken from the user's default way of running. */
export type AgentModeReason = 'admin_off' | 'no_key' | 'user_off' | 'default';

export interface ResolvedAgentMode {
  mode: AgentMode;
  source: AgentModeSource;
  reason?: AgentModeReason;
}

/**
 * The one rule. Forced Standard first, in the order the switches are checked (administrator, key, user); then the run's override, the
 * setting of the policy the run resolved to, and the user's default when the policy says "Use my default" or has no setting. Pure and
 * total.
 */
export function resolveAgentMode(input: ResolveAgentModeInput): ResolvedAgentMode {
  if (!input.admin.enabled) return { mode: 'standard', source: 'forced_standard', reason: 'admin_off' };
  if (!input.admin.keyPresent) return { mode: 'standard', source: 'forced_standard', reason: 'no_key' };
  if (!input.user.enabled) return { mode: 'standard', source: 'forced_standard', reason: 'user_off' };
  if (input.run !== null) return { mode: input.run, source: 'run' };
  if (input.policy !== null && input.policy !== 'default') return { mode: input.policy, source: 'policy' };
  return { mode: input.user.defaultMode, source: 'user', reason: 'default' };
}

/** The switches as one user sees them: the administrator's (with the key) and their own. */
export interface DecisionModelSwitches {
  admin: DecisionModelSystemSettings & { keyPresent: boolean };
  user: DecisionModelUserView;
}

/**
 * Reads the switches for {@link resolveAgentMode}. Never throws: an error reading the administrator's settings reads as off, and an error
 * reading the key as no key, so a failure always gives Standard.
 */
@Injectable()
export class AgentModeService {
  private readonly log = new Logger(AgentModeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly keys: DecisionKeyStatusService,
    @Optional() private readonly systemSettings?: SystemSettingsService,
  ) {}

  /** The administrator's settings; an error reads as the defaults (off). */
  async adminSettings(): Promise<DecisionModelSystemSettings> {
    try {
      return readDecisionModelSystemSettings(await this.systemSettings?.getNamespace('decisionModel'));
    } catch (err) {
      this.log.warn(`decision model settings read failed, reading as off: ${err instanceof Error ? err.name : 'error'}`);
      return readDecisionModelSystemSettings(undefined);
    }
  }

  /** A user's own settings (only `user_settings.value.decisionModel`'s `enabled` and `defaultMode`); an error reads as the defaults. */
  async userSettings(userId: string): Promise<DecisionModelUserView> {
    try {
      const row = await this.prisma.userSettings.findUnique({ where: { userId }, select: { value: true } });
      return readDecisionModelUserSettings(row?.value);
    } catch (err) {
      this.log.warn(`decision model user settings read failed, reading as off: ${err instanceof Error ? err.name : 'error'}`);
      return readDecisionModelUserSettings(undefined);
    }
  }

  async switches(userId: string, scope: { orgId?: string | null } = {}): Promise<DecisionModelSwitches> {
    const admin = await this.adminSettings();
    const keyPresent = admin.enabled ? await backendReady(this.keys, admin.backend, admin, scope) : false;
    return { admin: { ...admin, keyPresent }, user: await this.userSettings(userId) };
  }

  /** The mode of a run about to start (E62.8 calls it once and snapshots the answer). */
  async resolveFor(input: { userId: string; orgId?: string | null; policy: PolicyAgentMode | null; run: AgentMode | null }): Promise<ResolvedAgentMode> {
    const s = await this.switches(input.userId, { orgId: input.orgId ?? null });
    return resolveAgentMode({ admin: { enabled: s.admin.enabled, keyPresent: s.admin.keyPresent }, user: { enabled: s.user.enabled, defaultMode: s.user.defaultMode }, policy: input.policy, run: input.run });
  }

  /**
   * The kill switch (E62.9 reads it before every decision-model round): true only while the administrator's switch is on and the chosen
   * backend has a key and the settings it needs (`backendReady`). Read fresh each call, never from a snapshot. Never throws: any error is false, and the round goes to the LLM.
   */
  async isDecisionModelLive(scope: { orgId?: string | null } = {}): Promise<boolean> {
    try {
      const admin = await this.adminSettings();
      if (!admin.enabled) return false;
      return await backendReady(this.keys, admin.backend, admin, scope);
    } catch {
      return false;
    }
  }
}
