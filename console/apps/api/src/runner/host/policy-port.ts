// PolicyPort over the run's policy snapshot (#401): the loop reads limits, tiers and models only from here.
import type { RunPolicySnapshot } from '../../policies/policy-snapshot';
import { maskSensitive } from '../../tasks/mask';
import { secretIn } from '../../agent-files/document/document-secrets';
import { PLATFORM_MAX_CALLS_PER_CHUNK } from '@marinoscar/hexactra-browser-agent/context-settings';
import { computeEffectiveBudget, type ModelRoute, type PolicyPort } from '@marinoscar/hexactra-agent';
import { fallbackRequest, sameTierRequest, tierHasVision, tierProblem, tierRequest, type TierRequest } from '../tier-request';
import { readBrowserFit } from '../../policies/browser-fit';
import { platformEffort } from '../../policies/model-tiers.schema';

const routeOf = ({ modelLabel, ...params }: TierRequest): ModelRoute => ({ label: modelLabel, params });

/** `tiersResolved`: the model-tiers service is wired. Without it a tier is never judged unusable and the platform's resolver picks the model. */
export function policyPort(snapshot: RunPolicySnapshot, tiersResolved: boolean): PolicyPort {
  const { spec } = snapshot;
  // E59.6 (#1297): only a run whose snapshot noted an unfit model gets the two extra answers; every other run's port is as before.
  const fit = readBrowserFit(snapshot.browserFit);
  const capable = fit?.capable ?? null;
  const capableRoute: ModelRoute | null = capable
    ? {
        label: capable.model,
        params: {
          provider: capable.provider,
          model: capable.modelId,
          ...(platformEffort(capable.reasoningEffort) ? { reasoning: { effort: platformEffort(capable.reasoningEffort)! } } : {}),
          ...(capable.maxOutputTokens ? { maxOutputTokens: capable.maxOutputTokens } : {}),
        },
      }
    : null;
  return {
    policy: {
      ref: snapshot.ref,
      startTier: spec.models.startTier,
      maxTier: spec.models.maxTier,
      allowProviderFallback: spec.models.allowProviderFallback,
      callsPerChunk: Math.min(spec.context.callsPerChunk, PLATFORM_MAX_CALLS_PER_CHUNK),
      // E54.1: absent (every built-in, every policy written before) keeps one action per reply, and the run is unchanged.
      ...(spec.context.actionsPerReply && spec.context.actionsPerReply > 1 ? { actionsPerReply: spec.context.actionsPerReply } : {}),
      // E54.2: absent or `plain` keeps every result text as before.
      ...(spec.context.actionResults === 'delta' ? { actionResults: 'delta' as const } : {}),
      // E58.27: on unless the policy switches it off; `false` keeps every tool, result text and round as before.
      ...(spec.context.planActions !== false ? { planActions: true as const } : {}),
      // E54.3: absent or `every_round` keeps a picture every round.
      ...(spec.context.screenshotWhen === 'on_change' ? { screenshotWhen: 'on_change' as const } : {}),
      // E55: absent or `basic` keeps the marks, the tools and the instructions as before.
      ...(spec.context.elements === 'inspector' ? { elements: 'inspector' as const } : {}),
      // E60.1/E60.2: the policy's `off` takes the plan tool away (benchmarks); else the task's `always`; absent is on, the agent decides.
      ...(spec.context.planning === 'off' ? { planning: 'off' as const } : snapshot.planning === 'always' ? { planning: 'always' as const } : {}),
      stall: spec.stall,
      effectiveBudget: snapshot.effectiveBudget ?? computeEffectiveBudget(spec.budget, null),
    },
    routing: {
      problem: (tier) => (tiersResolved ? tierProblem(snapshot, tier) : null),
      route: (tier) => routeOf(tierRequest(snapshot, tier)),
      fallback: (tier) => {
        const f = fallbackRequest(snapshot, tier);
        return f ? routeOf(f) : null;
      },
      same: (a, b) => sameTierRequest(snapshot, a, b),
      hasVision: (tier) => tierHasVision(snapshot, tier),
      ...(fit
        ? {
            fit: (tier: Parameters<PolicyPort['routing']['route']>[0]) => {
              const r = fit.tiers[tier];
              return r ? r.length === 0 : null;
            },
            capable: () => capableRoute,
          }
        : {}),
    },
    mask: (text) => maskSensitive(text).text,
    // The run's working notes (E59.16): the check a document the agent writes gets (the masking table's secret patterns, a named secret).
    secretIn: (text) => secretIn(text),
  };
}
