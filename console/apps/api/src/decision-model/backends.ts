// The decision backends this build has (epic E62, #1395; decision record `console/docs/decisions/decision-model.md`, "Backends").
// A typed constant, not a setting: the administrator picks one of these (E62.15, #1412), never a free-text endpoint. OpenAI Decisions
// ships first (its adapter is E62.5, #1400); the Jev-format backends (Cloudflare Clef-Flash, TypeSafe Jev) are appended by E62.6 (#1401).
// A backend's adapter calls it with the pinned model version chosen here; thresholds are stored per version by the adapter's issue.

/** One model of a backend: its pinned id (sent to the backend as is) and the words the administrator reads. */
export interface DecisionBackendModel {
  readonly id: string;
  readonly label: string;
}

/** One decision backend. `keyProvider` is the platform AI service's provider id whose key pays (the organisation's or the deployment's). */
export interface DecisionBackend {
  readonly id: string;
  readonly label: string;
  readonly models: readonly DecisionBackendModel[];
  readonly defaultModel: string;
  readonly keyProvider: string;
}

/** OpenAI Decisions: the administrator's default backend, and the only one until E62.6 ships. */
export const OPENAI_DECISIONS_BACKEND_ID = 'openai';
/** Its decision model, pinned: the default model of the default backend. */
export const OPENAI_DECISIONS_DEFAULT_MODEL = 'gpt-6-luna';

export const DECISION_BACKENDS = [
  {
    id: OPENAI_DECISIONS_BACKEND_ID,
    label: 'OpenAI Decisions',
    models: [{ id: OPENAI_DECISIONS_DEFAULT_MODEL, label: 'GPT-6 Luna (decision model)' }],
    defaultModel: OPENAI_DECISIONS_DEFAULT_MODEL,
    keyProvider: 'openai',
  },
] as const satisfies readonly DecisionBackend[];

/** The backend the administrator's settings start with. */
export const DEFAULT_DECISION_BACKEND: DecisionBackend = DECISION_BACKENDS[0];

/** A backend of this build by id, or null (a stored id a later build removed). */
export function decisionBackendOf(id: string): DecisionBackend | null {
  return (DECISION_BACKENDS as readonly DecisionBackend[]).find((b) => b.id === id) ?? null;
}

/** Whether `model` is one of `backend`'s models. */
export function isBackendModel(backend: DecisionBackend, model: string): boolean {
  return backend.models.some((m) => m.id === model);
}
