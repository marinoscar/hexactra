import type { ModelOwnershipDef, UserOwnedModelDef } from '@marinoscar/platform-api/core';

/** A question belongs to the person it was asked of. */
export const QUESTIONS_USER_OWNED_MODELS: readonly UserOwnedModelDef<'Question' | 'PhoneCodeDevice' | 'PhoneCodeAsk'>[] = [
  {
    model: 'Question',
    ownerField: 'ownerUserId',
    ownerRelation: 'owner',
    purge: 'delete',
    export: 'include',
    rationale: "Questions agents asked the user and the answers (never a secret value): deleted with the user, part of the export.",
  },
  {
    model: 'PhoneCodeDevice',
    ownerField: 'userId',
    purge: 'delete',
    export: 'include',
    rationale: "The user's phones that may answer code questions from text messages (E59.4): a name and a token's id, never a token or a code.",
  },
  {
    model: 'PhoneCodeAsk',
    ownerField: 'userId',
    purge: 'delete',
    export: 'include',
    rationale: 'The site a code question was asked for, and when a phone answered it (E59.4): never a code or a message.',
  },
];

export const QUESTIONS_MODEL_OWNERSHIP: readonly ModelOwnershipDef<'Question' | 'PhoneCodeDevice' | 'PhoneCodeAsk'>[] = [
  { model: 'Question', kind: 'user', rationale: 'A question is asked of one user; single organization deployment.' },
  { model: 'PhoneCodeDevice', kind: 'user', rationale: "A phone is one user's; single organization deployment." },
  { model: 'PhoneCodeAsk', kind: 'user', rationale: "A code question's site is its owner's; single organization deployment." },
];
