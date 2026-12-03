// Whether a policy's models can drive a browser (E59.6, #1297): tool calls, images, and not slower than 8 s per call in the owner's recent
// runs. The policy editor warns per tier; the task form says when no tier of the task's policy can, and offers a capable model for Frontier.
// Unknown facts never make a model unfit.
import type { UsableAiModel } from '@marinoscar/platform-web/ai/headless';

import { hasTools, hasVision, modelKey } from './ModelPicker';
import { tierRank } from './format';
import { TIERS, type AgentPolicySpec, type EffectiveTiers, type ModelSpeeds, type Tier } from './types';

export type FitReason = 'no_tools' | 'no_images' | 'slow';

const REASON_TEXT: Record<FitReason, string> = { no_tools: 'no tool calls', no_images: 'no images', slow: 'slow' };

/** The usable model a pin or a tier's model names (`provider:model`, or a bare id). */
function findModel(model: string, models: readonly UsableAiModel[]): UsableAiModel | undefined {
  return models.find((m) => modelKey(m) === model) ?? models.find((m) => m.modelId === model);
}

/** Whether the owner's recent runs measured `model` above the threshold (a bare id matched on its model part). */
export function isSlowModel(model: string, speeds: ModelSpeeds | null): boolean {
  return !!speeds?.models.some((m) => m.slow && (m.model === model || m.model.endsWith(`:${model}`)));
}

/** Why `model` cannot drive a browser: [] fit, null unknown. `known` are the tier's own flags when the catalogue does not list the model. */
export function modelFitReasons(model: string | null, models: readonly UsableAiModel[], speeds: ModelSpeeds | null, known?: { tools: boolean | null; vision: boolean | null }): FitReason[] | null {
  if (!model) return null;
  const found = findModel(model, models);
  const tools = found ? hasTools(found) : (known?.tools ?? null);
  const vision = found ? hasVision(found) : (known?.vision ?? null);
  const reasons: FitReason[] = [];
  if (tools === false) reasons.push('no_tools');
  if (vision === false) reasons.push('no_images');
  if (isSlowModel(model, speeds)) reasons.push('slow');
  if (reasons.length === 0 && tools === null && vision === null) return null;
  return reasons;
}

/** The model each tier of `spec` uses: its pin, else the tier as resolved for the caller. */
export function tierModel(spec: AgentPolicySpec, effective: EffectiveTiers | null, t: Tier): { model: string | null; tools: boolean | null; vision: boolean | null } {
  const pin = spec.models.pins?.[t];
  if (pin) return { model: pin, tools: null, vision: null };
  const e = effective?.[t];
  return { model: e?.model ?? null, tools: e?.tools ?? null, vision: e?.vision ?? null };
}

export interface PolicyFit {
  /** Per tier the policy may use: why its model cannot drive a browser ([] fit). A tier not listed is unknown. */
  tiers: Partial<Record<Tier, FitReason[]>>;
  /** Every tier the policy may use is known and not fit. */
  noneFit: boolean;
}

/** The fitness of the tiers `spec` may use, from its start tier to its max tier. */
export function policyFit(spec: AgentPolicySpec, effective: EffectiveTiers | null, models: readonly UsableAiModel[], speeds: ModelSpeeds | null): PolicyFit {
  const inRange = TIERS.filter((t) => tierRank(t) >= tierRank(spec.models.startTier) && tierRank(t) <= tierRank(spec.models.maxTier));
  const tiers: Partial<Record<Tier, FitReason[]>> = {};
  for (const t of inRange) {
    const m = tierModel(spec, effective, t);
    const r = modelFitReasons(m.model, models, speeds, m);
    if (r) tiers[t] = r;
  }
  const noneFit = inRange.length > 0 && inRange.every((t) => (tiers[t]?.length ?? 0) > 0);
  return { tiers, noneFit };
}

/** The warning under a tier whose model lacks tool calls or images (the editor's slow warning covers speed). */
export function unfitModelWarning(tierLabel: string, reasons: readonly FitReason[]): string | null {
  const missing = reasons.filter((r) => r !== 'slow');
  if (missing.length === 0) return null;
  const what = missing.map((r) => (r === 'no_tools' ? 'tool calls' : 'images')).join(' or ');
  return `The ${tierLabel} tier's model does not take ${what}: it cannot drive a browser reliably. Choose a model with tool calls and images for this tier.`;
}

/** The task form's notice when no tier of the policy can drive a browser. */
export const POLICY_CANNOT_DRIVE = "This policy can't drive a browser reliably";

/** Why, in a few words: each distinct reason once. */
export function fitSummary(fit: PolicyFit): string {
  const all = new Set(Object.values(fit.tiers).flatMap((r) => r ?? []));
  return [...all].map((r) => REASON_TEXT[r]).join(', ');
}

/** The policy with its Frontier tier set to `model`, and its max tier raised to Frontier so a stuck run can reach it. */
export function withCapableFrontier(spec: AgentPolicySpec, model: string): AgentPolicySpec {
  return { ...spec, models: { ...spec.models, maxTier: 'frontier', pins: { ...spec.models.pins, frontier: model } } };
}
