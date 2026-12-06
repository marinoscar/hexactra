// E62.15 (#1412): the `decisionModel` namespaces of the SYSTEM settings document (Administration) and of a USER's settings document,
// following the Knowledge Graph (decision record `console/docs/decisions/decision-model.md`, "Storage"). Both are off by default. The
// administrator's switch is the kill switch (read at every round by E62.9); the user's switch is opt-in even while the administrator
// allows it. Turning either off deletes nothing: a user's and a task's choices are kept for when it is turned back on. Registered
// before `SettingsModule.forRoot()` composes the request bodies (the import in src/platform/platform.ts).
//
// The user namespace is shared with E62.3 (#1398): `captureRounds` ("Help improve the agent: keep a masked record of what the agent
// saw") lives beside `enabled` and `defaultMode`. Every writer merges only its own keys, and the stored schema keeps keys it does not
// know (`passthrough`), so a write here never drops a sibling and a sibling written by a later build is never lost.
import { registerSystemSettingsNamespaces, registerUserSettingsNamespaces, type SystemSettingsNamespace, type UserSettingsNamespace } from '@marinoscar/platform-api/settings';
import { z } from 'zod';

import { DEFAULT_DECISION_BACKEND } from './backends';

/** How a user's runs go by default: today's agent, the decision model, or the two compared. */
export const USER_DEFAULT_MODES = ['standard', 'decision_model', 'compare'] as const;

export const decisionModelSystemSettingsSchema = z.object({
  enabled: z.boolean().describe('Allow the decision model on this deployment (experimental). Off by default: every run is Standard, and user and task settings are hidden. Turning it off is a kill switch: a run in progress hands its next round to the LLM. Choices are kept.'),
  backend: z.string().min(1).max(64).describe('The decision backend: one of the backends this build has (`openai`, OpenAI Decisions, by default). Never a free-text endpoint.'),
  model: z.string().min(1).max(128).describe("The backend's pinned decision model (`gpt-6-luna` for OpenAI Decisions)."),
  cloudflareAccountId: z.string().regex(/^([0-9a-f]{32})?$/).describe('Cloudflare Clef only: the Cloudflare account id (32 hex characters) whose Workers AI runs the model. Not secret; the API token is a service credential. Empty when unused.'),
  selfHostedBaseUrl: z.string().max(512).describe('Self-hosted (Jev format) only: the address of the service, e.g. `https://decide.internal.example`. The adapter calls `<address>/v1/systemone`. Empty when unused.'),
  selfHostedPrivate: z.boolean().describe('Self-hosted only: the service is on your private network. Lets that one host be a private address and use http; no other host.'),
});
export type DecisionModelSystemSettings = z.infer<typeof decisionModelSystemSettingsSchema>;
export const decisionModelSystemSettingsPatchSchema = decisionModelSystemSettingsSchema.partial();
export const DECISION_MODEL_SYSTEM_DEFAULTS: DecisionModelSystemSettings = { enabled: false, backend: DEFAULT_DECISION_BACKEND.id, model: DEFAULT_DECISION_BACKEND.defaultModel, cloudflareAccountId: '', selfHostedBaseUrl: '', selfHostedPrivate: false };

export const DECISION_MODEL_SYSTEM_SETTINGS = {
  key: 'decisionModel',
  description: 'Decision model (experimental): whether it is allowed on this deployment, its backend and its model.',
  storedSchema: decisionModelSystemSettingsSchema,
  patchSchema: decisionModelSystemSettingsPatchSchema,
  putSchema: decisionModelSystemSettingsSchema,
  wirePatchSchema: decisionModelSystemSettingsPatchSchema,
  responseSchema: decisionModelSystemSettingsSchema,
  defaults: DECISION_MODEL_SYSTEM_DEFAULTS,
  requiredOnPut: false,
  merge: (current, patch) => ({ ...DECISION_MODEL_SYSTEM_DEFAULTS, ...current, ...patch }),
} satisfies SystemSettingsNamespace<'decisionModel', DecisionModelSystemSettings, Partial<DecisionModelSystemSettings>>;

const userFields = {
  enabled: z.boolean().optional().describe('Use the decision model for your runs. Off by default; effective only while your administrator allows it. Turning it off makes all your runs Standard and keeps your tasks\' choices.'),
  defaultMode: z.enum(USER_DEFAULT_MODES).optional().describe('Your default way of running, for every run whose task says "Use my default": standard (default), decision_model or compare.'),
  captureRounds: z.boolean().optional().describe('Help improve the agent: keep a masked record of what the agent saw (E62.3). Off by default.'),
};
/** Stored: the known keys checked, any other key kept as it is (a sibling another build or issue writes). */
export const decisionModelUserSettingsSchema = z.object(userFields).passthrough();
export type DecisionModelUserSettings = z.infer<typeof decisionModelUserSettingsSchema>;
export const decisionModelUserSettingsPatchSchema = z.object(userFields);
export type DecisionModelUserSettingsPatch = z.infer<typeof decisionModelUserSettingsPatchSchema>;

export const DECISION_MODEL_USER_SETTINGS = {
  key: 'decisionModel',
  description: 'Decision model: whether your runs may use it, and your default way of running.',
  schema: decisionModelUserSettingsSchema,
  patchSchema: decisionModelUserSettingsPatchSchema,
  merge: (current: DecisionModelUserSettings | undefined, patch: DecisionModelUserSettingsPatch | null | undefined): DecisionModelUserSettings | undefined => {
    if (patch === null) return undefined;
    if (patch === undefined) return current;
    const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    return { ...current, ...defined };
  },
} satisfies UserSettingsNamespace<'decisionModel', DecisionModelUserSettings, DecisionModelUserSettingsPatch>;

registerSystemSettingsNamespaces([DECISION_MODEL_SYSTEM_SETTINGS as unknown as SystemSettingsNamespace]);
registerUserSettingsNamespaces([DECISION_MODEL_USER_SETTINGS as unknown as UserSettingsNamespace]);

declare module '@marinoscar/platform-api/settings' {
  interface SystemSettingsNamespaces {
    decisionModel: DecisionModelSystemSettings;
  }
  interface UserSettingsNamespaces {
    decisionModel: DecisionModelUserSettings;
  }
}

/** A stored system value, salvaged: a missing or malformed field takes its default. */
export function readDecisionModelSystemSettings(raw: unknown): DecisionModelSystemSettings {
  const r = (raw ?? {}) as Record<string, unknown>;
  const out = { ...DECISION_MODEL_SYSTEM_DEFAULTS };
  for (const k of Object.keys(DECISION_MODEL_SYSTEM_DEFAULTS) as (keyof DecisionModelSystemSettings)[]) {
    if (!(k in r)) continue;
    const parsed = decisionModelSystemSettingsSchema.shape[k].safeParse(r[k]);
    if (parsed.success) (out as Record<string, unknown>)[k] = parsed.data;
  }
  return out;
}

/** The user's own values, as this issue reads them. */
export interface DecisionModelUserView {
  enabled: boolean;
  defaultMode: (typeof USER_DEFAULT_MODES)[number];
}
export const DECISION_MODEL_USER_DEFAULTS: DecisionModelUserView = { enabled: false, defaultMode: 'standard' };

/**
 * The user namespace as stored in a user's settings document, with the defaults for what was never saved. Each known key is read on
 * its own, so a malformed or unknown sibling (E62.3's `captureRounds`, a later key) never hides the others.
 */
export function readDecisionModelUserSettings(doc: unknown): DecisionModelUserView {
  const raw = (doc as { decisionModel?: unknown } | null | undefined)?.decisionModel;
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const enabled = userFields.enabled.safeParse(r.enabled);
  const mode = userFields.defaultMode.safeParse(r.defaultMode);
  return {
    enabled: enabled.success && enabled.data === true,
    defaultMode: mode.success && mode.data !== undefined ? mode.data : DECISION_MODEL_USER_DEFAULTS.defaultMode,
  };
}
