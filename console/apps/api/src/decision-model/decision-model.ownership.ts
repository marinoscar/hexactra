import type { ModelOwnershipDef, UserOwnedModelDef } from '@marinoscar/platform-api/core';

const DM_MODELS = ['DmTaskSettings', 'DmRun', 'DmComparison'] as const;
type DmModel = (typeof DM_MODELS)[number];

/** A task's agent mode and a run's resolved mode belong to the task's and the run's owner (E62.8, #1403). */
export const DECISION_MODEL_USER_OWNED_MODELS: readonly UserOwnedModelDef<DmModel>[] = DM_MODELS.map((model) => ({
  model,
  ownerField: 'userId',
  purge: 'delete' as const,
  export: 'include' as const,
  rationale: "The user's choices of agent mode per task (and its Safe to run twice flag) , the mode each of their runs was resolved to and the comparisons of the two modes (E62.12): codes and ids only, deleted with the user and part of the user's data export.",
}));

export const DECISION_MODEL_MODEL_OWNERSHIP: readonly ModelOwnershipDef<DmModel>[] = DM_MODELS.map((model) => ({
  model,
  kind: 'user' as const,
  rationale: "A user's agent modes are private: never shared between users or organizations.",
}));
