import type { ModelOwnershipDef, UserOwnedModelDef } from '@marinoscar/platform-api/core';

/**
 * An agent file (E57.2, #1135) belongs to the user whose agent holds it. Deleted with the user; never part of a data export: a file
 * is a temporary copy that lives 24 hours by default, and its bytes leave only through the owner's own download.
 */
export const AGENT_FILES_USER_OWNED_MODELS: readonly UserOwnedModelDef<'AgentFile'>[] = [
  {
    model: 'AgentFile',
    ownerField: 'userId',
    purge: 'delete',
    export: 'exclude',
    rationale: "A file the owner's agent holds for a day: deleted with the user and never in an export. Its object goes with the user's agent-files/ prefix.",
  },
];

export const AGENT_FILES_MODEL_OWNERSHIP: readonly ModelOwnershipDef<'AgentFile'>[] = [
  { model: 'AgentFile', kind: 'user', rationale: 'An agent file belongs to the user whose run, chat or upload made it.' },
];
