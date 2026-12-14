import type { ModelOwnershipDef, UserOwnedModelDef } from '@marinoscar/platform-api/core';

/**
 * A run's calls (E64.6, #1509) belong to the user whose run it is, and go with the run (cascade) and with the user. The call row and its
 * turns are masked (the number is only its last 4 digits and an HMAC; the turn text is masked before the write), so the call is part of
 * the export like the run's steps. The call audio is NOT masked: deleted with the user and never in an export (hard rule 7, epic #1503).
 */
export const CALLS_USER_OWNED_MODELS: readonly UserOwnedModelDef<'RunCall' | 'RunCallRecording'>[] = [
  {
    model: 'RunCall',
    ownerField: 'userId',
    purge: 'delete',
    export: 'include',
    rationale: "A call a run placed and its masked call transcript (no full number, no unmasked turn): deleted with the user and the run, part of the export like the run's steps.",
  },
  {
    model: 'RunCallRecording',
    ownerField: 'userId',
    purge: 'delete',
    export: 'exclude',
    rationale: "The audio of a call the owner chose to record: unmasked, so deleted with the user and never in an export. Its objects go with the user's call-recordings/ prefix.",
  },
];

export const CALLS_MODEL_OWNERSHIP: readonly ModelOwnershipDef<'RunCall' | 'RunCallTurn' | 'RunCallRecording'>[] = [
  { model: 'RunCall', kind: 'user', rationale: 'A call belongs to the user who owns its run.' },
  { model: 'RunCallTurn', kind: 'user', rationale: 'A call transcript turn belongs to its call, reached only through it, deleted with it.' },
  { model: 'RunCallRecording', kind: 'user', rationale: 'A call recording belongs to the user who owns its call.' },
];
