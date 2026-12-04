// The editor's helper texts and limits: the SAME `.describe()` strings and
// bounds as the API's policy spec (`apps/api/src/policies/agent-policy.schema.ts`).
// `__tests__/policies/help.test.ts` compares every entry with the OpenAPI
// document (`packages/sdk/openapi.json`), so the two never drift: when the API
// changes a text, that test names the entry to update here.
import type { BudgetLimitKey } from './types';

export interface FieldHelp {
  /** The `.describe()` text, as the API documents it. */
  text: string;
  min: number;
  max: number;
}

export const SECTION_HELP = {
  models: 'Which models a run uses, and how it moves between tiers.',
  budget: 'What a run may spend. Every limit may be unlimited; stall detection stays on regardless. Chat runs show these limits but are not stopped by them.',
  stall: 'Stall and loop detection. Always on.',
  context: 'Context efficiency: how much the model sees each round.',
} as const;

/** E54.2: the `context.actionResults` choice. */
export const ACTION_RESULTS_HELP = 'E54.2: what an action\'s result tells the model. Absent or plain: as before. delta: a click or key press that changed the page also says where the page is now (address, title, an open dialog), and each round names the open tabs, so the model spends fewer turns reading the page.';

/** E58.27: the `context.planActions` choice. */
export const PLAN_ACTIONS_HELP = 'E58.27: on by default. One model reply may carry a short plan of browser actions (fill the fields, tick a box, click Sign in) run in order without a model call in between; the plan stops early when a step fails, asks a person, commits something or moves the page, and every step still checks Stop, Pause and the gates and is recorded as its own step. An action that changed the page also says how (the address and whether it is new, the title, a dialog that opened or closed, what the page announced). Off: one action per model call and the plain results, exactly as before.';

/** E58.27: the warning under a tier whose model is slow. */
export function slowModelWarning(tierLabel: string, avgMs: number): string {
  return `The ${tierLabel} tier's model averaged ${(avgMs / 1000).toFixed(1)} s per call in your recent runs: runs with this policy will feel slow. Choose a faster model for this tier, or a start tier with one.`;
}

/** E54.3: the `context.screenshotWhen` choice. */
export const SCREENSHOT_WHEN_HELP = 'E54.3: when a round takes a new screenshot. Absent or every_round: each round, as before. on_change: only when the page changed since the last picture (or the model asked to look), so an unchanged page sends no new image.';

/** E60.1: the `context.planning` choice. */
export const PLANNING_HELP = 'E60.1: the run plan. Absent or on: the agent is offered `plan`, a checklist it keeps and re-reads every round and the owner sees live (a task can ask for a plan first with `planning: always`). off: no plan tool and nothing about a plan in any round, exactly as before (for benchmarks).';

/** E55: the `context.elements` choice. */
export const ELEMENTS_HELP = "E55: how the page's elements are identified. Absent or basic: the numbered marks as before. inspector: the marks also reach elements inside web components (open shadow roots) and same-origin frames, with deep selectors (`host >>> inner`) every selector action accepts.";

export const MODELS_HELP = {
  startTier: 'The tier a run starts on.',
  maxTier: 'The highest tier a run may escalate to when it stalls. Never below `startTier`.',
  allowProviderFallback: "Use the tier's fallback model when the provider errors or rate-limits.",
  pins: 'Optional per-policy model override per tier. Each pin must name an enabled model that supports tools and vision.',
} as const;

export const BUDGET_HELP: Record<BudgetLimitKey | 'warnAtPercent', FieldHelp> = {
  maxActions: { text: 'Most browser actions a run may take. `null` means unlimited.', min: 1, max: 100_000 },
  maxModelCalls: { text: 'Most model round trips a run may make. `null` means unlimited.', min: 1, max: 100_000 },
  maxActiveMinutes: {
    text: 'Most active minutes a run may use (time waiting for a person does not count); 7 days at most when set. `null` means unlimited.',
    min: 1,
    max: 10_080,
  },
  maxInputTokens: { text: 'Most input tokens a run may send. `null` means unlimited.', min: 1, max: 1_000_000_000 },
  maxOutputTokens: { text: 'Most output tokens a run may receive. `null` means unlimited.', min: 1, max: 100_000_000 },
  // Exclusive minimum 0 in the API (`positive()`): the smallest the editor offers is a cent.
  maxCostUsd: { text: 'Most a run may cost in US dollars. `null` means unlimited.', min: 0.01, max: 100_000 },
  warnAtPercent: { text: 'Warn the owner when any set budget reaches this percentage.', min: 10, max: 95 },
};

export const STALL_HELP = {
  maxConsecutiveFailures: { text: 'Failed actions in a row that count as a stall.', min: 1, max: 50 },
  maxRepeatedAction: { text: 'The same action repeated this many times counts as a stall.', min: 2, max: 50 },
  noProgressActions: { text: 'Actions without visible progress that count as a stall.', min: 3, max: 200 },
  maxEscalations: { text: 'Most tier escalations per run.', min: 0, max: 10 },
  onStall: 'What to do on a stall: nudge the model then escalate a tier, escalate at once, ask a person, or fail the run.',
} as const;

export const CONTEXT_HELP = {
  screenshotsKept: { text: 'Recent screenshots kept in the model context.', min: 0, max: 5 },
  pruneBatch: { text: 'How many old tool results are pruned together once the context grows.', min: 1, max: 50 },
  callsPerChunk: { text: 'Model calls per chunk; the model tier only changes between chunks.', min: 1, max: 20 },
  observationChars: { text: 'Most characters of one page observation sent to the model.', min: 500, max: 20_000 },
  actionsPerReply: { text: 'E54.1: actions one model reply may carry on an unchanged page (fill fields, read, then one action that may change the page). Absent or 1: one, as before. The run stops a reply at the first action that may change the page, fails or asks a person.', min: 1, max: 5 },
} as const;

/** An API description as plain text: code spans lose their backticks. */
export function plain(text: string): string {
  return text.replace(/`([^`]*)`/g, '$1');
}

/**
 * A budget limit's API description for the editor: the "`null` means unlimited"
 * sentence is the editor's "No limit" switch, so it is left out there.
 */
export function budgetHelp(key: BudgetLimitKey): string {
  return plain(BUDGET_HELP[key].text.replace(/\s*`null` means unlimited\.$/, ''));
}
