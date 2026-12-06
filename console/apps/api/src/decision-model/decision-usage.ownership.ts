import type { ModelOwnershipDef, UserOwnedModelDef } from '@marinoscar/platform-api/core';

/** Decision model usage (E62.5, #1400): counts per user, day, backend and pinned model version, and per run. */
export const DECISION_USAGE_USER_OWNED_MODELS: readonly UserOwnedModelDef<'DmUsageDaily' | 'DmRunUsage'>[] = [
  {
    model: 'DmUsageDaily',
    ownerField: 'userId',
    purge: 'delete',
    export: 'include',
    rationale: 'How many decision-model calls the console made for the user, per day, backend and model version, their input tokens and estimated cost (counts only: no state, no question, no answer, no key). Deleted with the user, part of the export.',
  },
  {
    model: 'DmRunUsage',
    ownerField: 'userId',
    purge: 'delete',
    export: 'include',
    rationale: "A run's decision-model calls, input tokens and estimated cost, per backend and model version (counts only). Deleted with the run and with the user, part of the export.",
  },
];

export const DECISION_USAGE_MODEL_OWNERSHIP: readonly ModelOwnershipDef<'DmUsageDaily' | 'DmRunUsage'>[] = [
  { model: 'DmUsageDaily', kind: 'user', rationale: "One user's decision-model counts for one day, backend and model version." },
  { model: 'DmRunUsage', kind: 'user', rationale: "One run's decision-model counts, owned by the run's user." },
];
