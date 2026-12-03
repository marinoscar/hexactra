// Whether a model can drive a browser (E59.6, #1297): the facts the policy editor and the task form warn on, and the run's move to a capable
// model when its own stalls twice. Pure: no I/O. A model is fit when it takes tool calls and images and did not average more than 8 s per call
// in the owner's recent runs; unknown facts never make a model unfit.
import { TIERS, tierRank, type AgentPolicySpec, type Tier } from './agent-policy.schema';
import type { ResolvedTier, ResolvedTiers, TierEffort } from './model-tiers.schema';

/** Why a model cannot drive a browser reliably. */
export const FIT_REASONS = ['no_tools', 'no_images', 'slow'] as const;
export type FitReason = (typeof FIT_REASONS)[number];

/** A model's measured speed (`ModelSpeedService`), by `provider:model`. */
export interface SpeedFact {
  model: string;
  slow: boolean;
}

/** A capable model of the deployment (or the owner's own tiers) a stalled run on an unfit model moves to. */
export interface CapableModel {
  model: string;
  provider: string;
  modelId: string;
  reasoningEffort: TierEffort | null;
  maxOutputTokens: number | null;
  /** Where it was found: the deployment's model tiers, or the owner's own. */
  source: 'deployment' | 'user';
}

/**
 * What a run keeps of it (`runs.policy_snapshot.browserFit`), written only when a tier the run may use has a model that is not fit. Absent:
 * every model is fit or unknown, and the run is exactly as before.
 */
export interface SnapshotBrowserFit {
  /** Per tier the run may use: why its model is not fit (empty: fit). A tier not listed is unknown. */
  tiers: Partial<Record<Tier, FitReason[]>>;
  capable: CapableModel | null;
}

/** Whether a measured model is slow; a bare id matches on its model part. */
export function isSlow(model: string | null, speeds: readonly SpeedFact[]): boolean {
  if (!model) return false;
  return speeds.some((s) => s.slow && (s.model === model || s.model.endsWith(`:${model}`)));
}

/** Why a resolved tier's model cannot drive a browser; [] when fit, null when nothing is known about it. */
export function fitReasons(t: Pick<ResolvedTier, 'model' | 'tools' | 'vision'>, speeds: readonly SpeedFact[]): FitReason[] | null {
  if (!t.model) return null;
  const reasons: FitReason[] = [];
  if (t.tools === false) reasons.push('no_tools');
  if (t.vision === false) reasons.push('no_images');
  if (isSlow(t.model, speeds)) reasons.push('slow');
  if (reasons.length === 0 && t.tools === null && t.vision === null) return null;
  return reasons;
}

/** The tiers a run of `spec` may use, from its start tier to its max tier. */
export function tiersInRange(spec: Pick<AgentPolicySpec, 'models'>): Tier[] {
  return TIERS.filter((t) => tierRank(t) >= tierRank(spec.models.startTier) && tierRank(t) <= tierRank(spec.models.maxTier));
}

/** The snapshot's fit facts, or null when every tier in range is fit or unknown (the run is then unchanged). */
export function browserFitOf(spec: Pick<AgentPolicySpec, 'models'>, resolved: ResolvedTiers, speeds: readonly SpeedFact[], capable: CapableModel | null): SnapshotBrowserFit | null {
  const tiers: Partial<Record<Tier, FitReason[]>> = {};
  let unfit = false;
  for (const t of tiersInRange(spec)) {
    const r = fitReasons(resolved[t], speeds);
    if (r === null) continue;
    tiers[t] = r;
    if (r.length > 0) unfit = true;
  }
  if (!unfit) return null;
  // The capable model must be another model than those the policy already uses and that are not fit.
  const own = new Set(tiersInRange(spec).flatMap((t) => (tiers[t]?.length ? [resolved[t].model] : [])));
  return { tiers, capable: capable && !own.has(capable.model) ? capable : null };
}

/** A catalogue entry, as `PolicyModelCheck.listUsable` lists them. */
export interface CatalogueModel {
  provider: string;
  modelId: string;
  capabilities: string[];
}

/** A tier definition to try as the capable model: its model string and settings, and where it comes from. */
export interface CapableCandidate {
  model: string | null | undefined;
  reasoningEffort?: TierEffort | null;
  maxOutputTokens?: number | null;
  source: 'deployment' | 'user';
}

/**
 * The first candidate (the deployment's Frontier, Standard, Fast tiers, then the owner's own) that is an enabled model with tool calls and
 * images and is not slow, and not one of `exclude`. Null when none is.
 */
export function pickCapable(candidates: readonly CapableCandidate[], catalogue: readonly CatalogueModel[] | null, speeds: readonly SpeedFact[], exclude: ReadonlySet<string> = new Set()): CapableModel | null {
  if (!catalogue) return null;
  for (const c of candidates) {
    if (!c.model) continue;
    const found = catalogue.find((m) => `${m.provider}:${m.modelId}` === c.model) ?? catalogue.find((m) => m.modelId === c.model);
    if (!found) continue;
    const model = `${found.provider}:${found.modelId}`;
    if (exclude.has(model) || !found.capabilities.includes('tools') || !found.capabilities.includes('vision_input') || isSlow(model, speeds)) continue;
    return {
      model,
      provider: found.provider,
      modelId: found.modelId,
      reasoningEffort: found.capabilities.includes('reasoning') ? (c.reasoningEffort ?? null) : null,
      maxOutputTokens: c.maxOutputTokens ?? null,
      source: c.source,
    };
  }
  return null;
}

/** The snapshot's fit facts, read defensively. */
export function readBrowserFit(raw: unknown): SnapshotBrowserFit | null {
  const v = raw as Partial<SnapshotBrowserFit> | null | undefined;
  if (!v || typeof v !== 'object' || !v.tiers || typeof v.tiers !== 'object') return null;
  const tiers: Partial<Record<Tier, FitReason[]>> = {};
  for (const t of TIERS) {
    const r = (v.tiers as Record<string, unknown>)[t];
    if (Array.isArray(r)) tiers[t] = r.filter((x): x is FitReason => (FIT_REASONS as readonly string[]).includes(x as string));
  }
  const c = v.capable as Partial<CapableModel> | null | undefined;
  const capable =
    c && typeof c.model === 'string' && typeof c.provider === 'string' && typeof c.modelId === 'string'
      ? { model: c.model, provider: c.provider, modelId: c.modelId, reasoningEffort: c.reasoningEffort ?? null, maxOutputTokens: typeof c.maxOutputTokens === 'number' ? c.maxOutputTokens : null, source: c.source === 'user' ? ('user' as const) : ('deployment' as const) }
      : null;
  return { tiers, capable };
}
