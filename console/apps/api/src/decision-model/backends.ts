// The decision backends this build has (epic E62, #1395; decision record `console/docs/decisions/decision-model.md`, "Backends").
// A typed constant, not a setting: the administrator picks one of these (E62.15, #1412), never a free-text endpoint. OpenAI Decisions
// ships first (its adapter is E62.5, #1400); the Jev-format backends (Cloudflare Clef on Workers AI, TypeSafe Jev, a self-hosted open
// model behind a Jev-format service) are E62.6 (#1401), one adapter for the three (`jev-format.adapter.ts`). A backend's adapter calls it
// with the pinned model version chosen here; thresholds are stored per version by the adapter's issue.
//
// THE KEY. OpenAI Decisions is paid with the organisation's OpenAI key from the platform AI service (`keySource: 'ai_provider'`). The
// AI service has no Cloudflare or TypeSafe provider, so a Jev-format backend's key is a SERVICE CREDENTIAL (`decision_model.<keyProvider>`,
// the organisation's or the deployment's tier), stored and resolved as web search stores its providers' keys. A self-hosted service may
// need no key at all (`keyRequired: false`); one set is sent. A key never appears in settings, a log, a span, a response or the Test.
//
// THE SETTINGS a backend needs besides its model (`settings`): Cloudflare's account id, the self-hosted service's address. Not secret.

/** One model of a backend: its pinned id (sent to the backend as is) and the words the administrator reads. */
export interface DecisionBackendModel {
  readonly id: string;
  readonly label: string;
}

/** The wire format a backend speaks: OpenAI Decisions' own, or the Jev format (`POST /v1/systemone`). */
export type DecisionBackendFamily = 'openai' | 'jev';
/** Where a backend's key comes from: the platform AI service's provider key, or a service credential `decision_model.<keyProvider>`. */
export type DecisionKeySourceKind = 'ai_provider' | 'service_credential';
/** A non-secret administrator setting a backend needs (the `decisionModel` system settings field of the same name). */
export type DecisionBackendSetting = 'cloudflareAccountId' | 'selfHostedBaseUrl';

/**
 * One decision backend. `keyProvider` names whose key pays: the platform AI service's provider id (`keySource: 'ai_provider'`), or the
 * service credential's name under the `decision_model` service (`keySource: 'service_credential'`).
 */
export interface DecisionBackend {
  readonly id: string;
  readonly label: string;
  readonly models: readonly DecisionBackendModel[];
  readonly defaultModel: string;
  readonly keyProvider: string;
  readonly family: DecisionBackendFamily;
  readonly keySource: DecisionKeySourceKind;
  /** False only for a self-hosted service, which may take no key. */
  readonly keyRequired: boolean;
  readonly settings: readonly DecisionBackendSetting[];
}

/** OpenAI Decisions: the administrator's default backend. */
export const OPENAI_DECISIONS_BACKEND_ID = 'openai';
/** Its decision model, pinned: the default model of the default backend. */
export const OPENAI_DECISIONS_DEFAULT_MODEL = 'gpt-6-luna';
/** Cloudflare Clef and Clef-Flash on Workers AI (Jev format; Clef-Flash by default). */
export const CLOUDFLARE_CLEF_BACKEND_ID = 'cloudflare-clef';
/** TypeSafe Jev, the format's reference (a pinned version). */
export const TYPESAFE_JEV_BACKEND_ID = 'typesafe-jev';
/** A self-hosted open decision model behind a small Jev-format service (its address from the settings). */
export const JEV_SELF_HOSTED_BACKEND_ID = 'jev-self-hosted';
/** The service of a Jev-format backend's stored key: `{ service: 'decision_model', name: <keyProvider> }`. */
export const DECISION_MODEL_CREDENTIAL_SERVICE = 'decision_model';

export const DECISION_BACKENDS = [
  {
    id: OPENAI_DECISIONS_BACKEND_ID,
    label: 'OpenAI Decisions',
    models: [{ id: OPENAI_DECISIONS_DEFAULT_MODEL, label: 'GPT-6 Luna (decision model)' }],
    defaultModel: OPENAI_DECISIONS_DEFAULT_MODEL,
    keyProvider: 'openai',
    family: 'openai',
    keySource: 'ai_provider',
    keyRequired: true,
    settings: [],
  },
  {
    id: CLOUDFLARE_CLEF_BACKEND_ID,
    label: 'Cloudflare Clef (Workers AI)',
    // Workers AI ids `@cf/cloudflare/clef-flash` and `@cf/cloudflare/clef`; the body's `model` is the short name.
    models: [
      { id: 'clef-flash', label: 'Clef-Flash (9B, decision model)' },
      { id: 'clef', label: 'Clef (27B, decision model)' },
    ],
    defaultModel: 'clef-flash',
    keyProvider: 'cloudflare_clef',
    family: 'jev',
    keySource: 'service_credential',
    keyRequired: true,
    settings: ['cloudflareAccountId'],
  },
  {
    id: TYPESAFE_JEV_BACKEND_ID,
    label: 'TypeSafe Jev',
    // Versioned ids only: `jev-latest` and `jev-preview` are aliases that move between releases (TypeSafe's models page).
    models: [
      { id: 'jev-1.14.0', label: 'Jev 1.14.0 (pinned)' },
      { id: 'jev-1.13.0', label: 'Jev 1.13.0 (pinned)' },
    ],
    defaultModel: 'jev-1.14.0',
    keyProvider: 'typesafe_jev',
    family: 'jev',
    keySource: 'service_credential',
    keyRequired: true,
    settings: [],
  },
  {
    id: JEV_SELF_HOSTED_BACKEND_ID,
    label: 'Self-hosted (Jev format)',
    // The open weights a small Jev-format service serves (Apache-2.0); the model id is sent as the body's `model`.
    models: [
      { id: 'clef-flash', label: 'Clef-Flash (open weights)' },
      { id: 'clef', label: 'Clef (open weights)' },
    ],
    defaultModel: 'clef-flash',
    keyProvider: 'jev_self_hosted',
    family: 'jev',
    keySource: 'service_credential',
    keyRequired: false,
    settings: ['selfHostedBaseUrl'],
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

/** The service credential reference of a backend whose key is one (`decision_model.<keyProvider>`), or null. */
export function decisionCredentialRefOf(backend: DecisionBackend): { service: string; name: string } | null {
  return backend.keySource === 'service_credential' ? { service: DECISION_MODEL_CREDENTIAL_SERVICE, name: backend.keyProvider } : null;
}

/** The backend-specific settings, as the administrator's `decisionModel` namespace holds them. Not secret. */
export interface DecisionBackendSettingValues {
  cloudflareAccountId: string;
  selfHostedBaseUrl: string;
  selfHostedPrivate: boolean;
}

/** A Cloudflare account id: 32 lower-case hex characters. */
export const CLOUDFLARE_ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/;

/**
 * The self-hosted service's address, checked: http(s), no user or password, no query or fragment. `http` only with `allowPrivate` (the
 * administrator said the service is on their private network, as SearXNG's setting does). Null when it is not one.
 */
export function selfHostedBase(raw: string, allowPrivate: boolean): URL | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && allowPrivate)) return null;
    if (u.username || u.password || u.search || u.hash) return null;
    return u;
  } catch {
    return null;
  }
}

/** Whether every setting `backend` needs is set and well formed. */
export function backendConfigured(backend: DecisionBackend, s: Partial<DecisionBackendSettingValues>): boolean {
  for (const k of backend.settings) {
    if (k === 'cloudflareAccountId' && !CLOUDFLARE_ACCOUNT_ID_PATTERN.test(s.cloudflareAccountId ?? '')) return false;
    if (k === 'selfHostedBaseUrl' && !selfHostedBase(s.selfHostedBaseUrl ?? '', s.selfHostedPrivate === true)) return false;
  }
  return true;
}
