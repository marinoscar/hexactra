import type { ModelOwnershipDef, UserOwnedModelDef } from '@marinoscar/platform-api/core';

/** The masked round record (E62.3, #1398) belongs to the user whose runs it was taken from. */
export const ROUND_STATES_USER_OWNED_MODELS: readonly UserOwnedModelDef<'DmRoundState'>[] = [
  {
    model: 'DmRoundState',
    ownerField: 'userId',
    purge: 'delete',
    export: 'include',
    rationale:
      "What each model round of the user's own runs showed the agent, kept only while the user's \"Help improve the agent\" switch is on: the masked mark list, the address without its query, the plan item in progress and the tier. Deleted with its run (and so by run retention) and with the user, and part of the user's data export. Masked with the trace's pattern table; never a screenshot, a typed value, a secret or a field's value.",
  },
];

export const ROUND_STATES_MODEL_OWNERSHIP: readonly ModelOwnershipDef<'DmRoundState'>[] = [
  { model: 'DmRoundState', kind: 'user', rationale: "A run's round record is as private as the run: never shared between users or organizations." },
];
