import type { ModelOwnershipDef, UserOwnedModelDef } from '@marinoscar/platform-api/core';

/** The decision gate's record (E62.9, #1404) belongs to the user whose run it was asked in. */
export const DECISION_GATE_USER_OWNED_MODELS: readonly UserOwnedModelDef<'DmDecision'>[] = [
  {
    model: 'DmDecision',
    ownerField: 'userId',
    purge: 'delete',
    export: 'include',
    rationale:
      "Each question the decision model was asked in the user's own runs (decision point, backend and model version, the answer as an option id, its probability, whether it acted or why it handed back, latency, shadow or live): ids and numbers only, never the page it was asked about. Deleted with its run (and so by run retention) and with the user, and part of the user's data export.",
  },
];

export const DECISION_GATE_MODEL_OWNERSHIP: readonly ModelOwnershipDef<'DmDecision'>[] = [
  { model: 'DmDecision', kind: 'user', rationale: "A run's decision record is as private as the run: never shared between users or organizations." },
];
