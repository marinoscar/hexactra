import { ConflictException, Injectable, Logger } from '@nestjs/common';

import { PoliciesService } from '../policies/policies.service';
import { PrismaService } from '../prisma/prisma.service';
import { AgentModeService, POLICY_AGENT_MODES, type PolicyAgentMode, type ResolvedAgentMode } from './resolve-agent-mode';
import type { PolicyAgentModeView } from './policy-agent-mode.schemas';

/** The audit action of a change to a policy's agent mode. */
export const POLICY_AGENT_MODE_CHANGED_AUDIT_ACTION = 'decision_model.policy_mode_changed';

/** A stored policy mode: a value this build does not know reads as `standard` (fails closed: today's agent). */
export function readPolicyAgentMode(raw: unknown): PolicyAgentMode {
  return (POLICY_AGENT_MODES as readonly string[]).includes(raw as string) ? (raw as PolicyAgentMode) : 'standard';
}

/** A resolved mode as a view's `effective`: a run override never applies to a setting, so `run` cannot occur. */
export function effectiveOf(r: ResolvedAgentMode): PolicyAgentModeView['effective'] {
  const source = r.source === 'forced_standard' || r.source === 'user' ? r.source : 'policy';
  return { mode: r.mode, source, ...(r.reason ? { reason: r.reason } : {}) };
}

/**
 * A policy's agent mode, per user (E62.16, #1452): `dm_policy_settings`, keyed by the policy reference (`builtin:<key>` or an own
 * policy's id), read and written only through `prisma.forUser`. Any policy the user can use has one, built-ins included: it is the user's
 * own setting, not an edit of the policy, so a built-in stays read-only code and a policy's spec, version and export never change.
 * A policy that is not the caller's is a 404 (`POLICY_NOT_FOUND`) like a missing one. Both routes are refused with `409
 * DECISION_MODEL_OFF` while the administrator's switch or the user's own is off: the setting is hidden then, and the stored value is
 * kept (unused) for when they are turned back on. Deleting a policy deletes its rows (`PoliciesService.remove`).
 */
@Injectable()
export class PolicyAgentModeService {
  private readonly log = new Logger(PolicyAgentModeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly modes: AgentModeService,
    private readonly policies: PoliciesService,
  ) {}

  /** The user's stored setting for a policy; null without a row ("Use my default"). Never throws: an error reads as null. */
  async policyMode(userId: string, policyRef: string | null | undefined): Promise<PolicyAgentMode | null> {
    if (!policyRef) return null;
    try {
      const row = await this.prisma.forUser({ userId }).dmPolicySettings.findFirst({ where: { policyRef }, select: { agentMode: true } });
      return row ? readPolicyAgentMode(row.agentMode) : null;
    } catch (err) {
      this.log.warn(`policy agent mode read failed, using the default: ${err instanceof Error ? err.name : 'error'}`);
      return null;
    }
  }

  async get(userId: string, orgId: string | null, ref: string): Promise<PolicyAgentModeView> {
    const policy = await this.policies.require(userId, ref);
    await this.requireOn(userId, orgId);
    return this.view(userId, orgId, policy);
  }

  async put(userId: string, orgId: string | null, ref: string, patch: { agentMode: PolicyAgentMode }): Promise<PolicyAgentModeView> {
    const policy = await this.policies.require(userId, ref);
    await this.requireOn(userId, orgId);
    const db = this.prisma.forUser({ userId });
    const from = (await this.policyMode(userId, policy.id)) ?? 'default';
    const data = { agentMode: patch.agentMode };
    await db.dmPolicySettings.upsert({ where: { userId_policyRef: { userId, policyRef: policy.id } }, create: { userId, policyRef: policy.id, ...data }, update: data });
    if (from !== patch.agentMode) await this.audit(userId, policy.id, { policyId: policy.id, from, to: patch.agentMode });
    return this.view(userId, orgId, policy);
  }

  private async view(userId: string, orgId: string | null, policy: { id: string; name: string }): Promise<PolicyAgentModeView> {
    const agentMode = (await this.policyMode(userId, policy.id)) ?? 'default';
    const r = await this.modes.resolveFor({ userId, orgId, policy: agentMode, run: null });
    return { policyId: policy.id, policyName: policy.name, agentMode, effective: effectiveOf(r) };
  }

  /** `409 DECISION_MODEL_OFF` while the administrator's switch or the user's own is off. */
  private async requireOn(userId: string, orgId: string | null): Promise<void> {
    const s = await this.modes.switches(userId, { orgId });
    if (!s.admin.enabled) throw new ConflictException({ code: 'DECISION_MODEL_OFF', message: 'The decision model is turned off by your administrator' });
    if (!s.user.enabled) throw new ConflictException({ code: 'DECISION_MODEL_OFF', message: 'Turn on the decision model in your settings first' });
  }

  private async audit(userId: string, policyId: string, meta: { policyId: string; from: string; to: string }): Promise<void> {
    try {
      await this.prisma.auditEvent.create({ data: { actorUserId: userId, action: POLICY_AGENT_MODE_CHANGED_AUDIT_ACTION, targetType: 'agent_policy', targetId: policyId, meta } });
    } catch (err) {
      this.log.warn(`${POLICY_AGENT_MODE_CHANGED_AUDIT_ACTION}: the audit record could not be written: ${err instanceof Error ? err.name : 'error'}`);
    }
  }
}
