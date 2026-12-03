import type { ModelOwnershipDef, UserOwnedModelDef } from '@marinoscar/platform-api/core';

/** Tasks and runs belong to the user who created them (RunStep follows its Run). */
export const TASKS_USER_OWNED_MODELS: readonly UserOwnedModelDef<'Task' | 'Run' | 'TaskSchedule' | 'RunBatch' | 'RunReview'>[] = [
  {
    model: 'TaskSchedule',
    ownerField: 'userId',
    purge: 'delete',
    export: 'include',
    rationale: "The user's task schedules: deleted with the user, part of the export.",
  },
  {
    model: 'Task',
    ownerField: 'userId',
    purge: 'delete',
    export: 'include',
    rationale: "The user's browser tasks: deleted with the user, part of the user's data export.",
  },
  {
    model: 'Run',
    ownerField: 'userId',
    purge: 'delete',
    export: 'include',
    rationale: "The user's runs and their steps (redacted): deleted with the user, part of the export.",
  },
  {
    model: 'RunBatch',
    ownerField: 'userId',
    purge: 'delete',
    export: 'include',
    rationale: "The user's batches of runs (E51.1) and their rows (never a sensitive value): deleted with the user, part of the export.",
  },
  {
    model: 'RunReview',
    ownerField: 'userId',
    purge: 'delete',
    export: 'include',
    rationale: "The user's weekly run reviews (E59.7): counts, codes and run ids computed from their runs; deleted with the user, part of the export.",
  },
];

export const TASKS_MODEL_OWNERSHIP: readonly ModelOwnershipDef<'Task' | 'Run' | 'RunStep' | 'RunStepNotified' | 'TaskHealth' | 'TaskSchedule' | 'SchedulePreflight' | 'ActionToken' | 'TaskConnection' | 'RunBatch' | 'RunBatchItem' | 'RunReview'>[] = [
  { model: 'TaskConnection', kind: 'user', rationale: 'Deprecated (E50.17): the old per-task connection list, no longer read or written; reached only through its task, deleted with it and with the connection.' },
  { model: 'TaskSchedule', kind: 'user', rationale: 'A schedule belongs to the user who set it.' },
  { model: 'SchedulePreflight', kind: 'user', rationale: "What a schedule's pre-flight found (E59.3, codes and plain lines only): belongs to its schedule, reached only through it, deleted with it." },
  { model: 'Task', kind: 'user', rationale: 'A task is the goal one user set; single organization deployment.' },
  { model: 'Run', kind: 'user', rationale: 'A run belongs to the user who started it.' },
  { model: 'RunStep', kind: 'user', rationale: 'A step belongs to its run, reached only through it.' },
  { model: 'RunStepNotified', kind: 'user', rationale: "What a handoff step's notification did (E58.26, codes only): belongs to its step, reached only through it, deleted with it." },
  { model: 'TaskHealth', kind: 'user', rationale: "A task's health check (E59.2): the owner's switch and its last verdict in plain words; belongs to its task, reached only through it, deleted with it." },
  { model: 'RunBatch', kind: 'user', rationale: 'A batch of runs belongs to the user who started it.' },
  { model: 'RunReview', kind: 'user', rationale: 'A weekly run review belongs to the user whose runs it reviews.' },
  { model: 'RunBatchItem', kind: 'user', rationale: 'A row belongs to its batch, reached only through it.' },
  { model: 'ActionToken', kind: 'system', rationale: 'The sha256 of single-use notification and webhook answer tokens: deployment-wide, no owner column, purged after expiry.' },
];
