import { z } from 'zod';

/**
 * The agent policy spec (#401): the single source of truth for what a policy
 * holds. The API schemas, the OpenAPI document, the built-in policies, the
 * run snapshot, the JSON export/import (#402), the budget engine (#404) and
 * the web editor (#407) all derive from this file. Every field carries a
 * `.describe()` text that the editor and the MCP tool docs reuse.
 *
 * Pure: no I/O. Whether a model pin names an enabled model is checked in the
 * service (`policy-model-check.ts`), never here.
 */

/** The three fixed model tiers, cheapest first. */
export const TIERS = ['fast', 'standard', 'frontier'] as const;
export type Tier = (typeof TIERS)[number];

const tier = z.enum(TIERS);

/** Position of a tier in the escalation ladder (0 = fast). */
export function tierRank(t: Tier): number {
  return TIERS.indexOf(t);
}

/** An integer limit from 1 to `max`; `null` means unlimited. */
const limit = (max: number, text: string) => z.number().int().min(1).max(max).nullable().describe(`${text} \`null\` means unlimited.`);

export const STALL_ACTIONS = ['nudge_then_escalate', 'escalate', 'ask_human', 'fail'] as const;
export type StallAction = (typeof STALL_ACTIONS)[number];

const pin = (name: string) =>
  z
    .string()
    .max(200)
    .nullable()
    .optional()
    .describe(`Model that replaces the ${name} tier for runs under this policy: \`provider:modelId\` or a bare model id. \`null\` or absent uses the tier's own definition.`);

const modelsSchema = z
  .object({
    startTier: tier.describe('The tier a run starts on.'),
    maxTier: tier.describe('The highest tier a run may escalate to when it stalls. Never below `startTier`.'),
    allowProviderFallback: z.boolean().describe("Use the tier's fallback model when the provider errors or rate-limits."),
    pins: z
      .object({
        fast: pin('fast'),
        standard: pin('standard'),
        frontier: pin('frontier'),
      })
      .optional()
      .describe("Optional per-policy model override per tier. Each pin must name an enabled model that supports tools and vision."),
  })
  .describe('Which models a run uses, and how it moves between tiers.');

const budgetSchema = z
  .object({
    maxActions: limit(100_000, 'Most browser actions a run may take.'),
    maxModelCalls: limit(100_000, 'Most model round trips a run may make.'),
    maxActiveMinutes: limit(10_080, 'Most active minutes a run may use (time waiting for a person does not count); 7 days at most when set.'),
    maxInputTokens: limit(1_000_000_000, 'Most input tokens a run may send.'),
    maxOutputTokens: limit(100_000_000, 'Most output tokens a run may receive.'),
    maxCostUsd: z.number().positive().max(100_000).nullable().describe('Most a run may cost in US dollars. `null` means unlimited.'),
    // E50.7: not a stop. The call over the limit is refused (`LIMIT_REACHED`) and the run goes on with the browser, so it is not in
    // `BUDGET_LIMIT_KEYS` (which cap a run) nor in the harness's `BudgetTracker`; the runner's web port counts it (`host/web-port.ts`).
    maxWebCalls: z
      .number()
      .int()
      .min(1)
      .max(10_000)
      .nullable()
      .default(null)
      .describe('Most web searches and page reads (web_search, web_fetch) a run may make. Reaching it does not stop the run: the next web call is refused and the agent uses the browser. `null` means unlimited.'),
    warnAtPercent: z.number().int().min(10).max(95).describe('Warn the owner when any set budget reaches this percentage.'),
  })
  .describe('What a run may spend. Every limit may be unlimited; stall detection stays on regardless. Chat runs show these limits but are not stopped by them.');

const stallSchema = z
  .object({
    maxConsecutiveFailures: z.number().int().min(1).max(50).describe('Failed actions in a row that count as a stall.'),
    maxRepeatedAction: z.number().int().min(2).max(50).describe('The same action repeated this many times counts as a stall.'),
    noProgressActions: z.number().int().min(3).max(200).describe('Actions without visible progress that count as a stall.'),
    onStall: z.enum(STALL_ACTIONS).describe('What to do on a stall: nudge the model then escalate a tier, escalate at once, ask a person, or fail the run.'),
    maxEscalations: z.number().int().min(0).max(10).describe('Most tier escalations per run.'),
  })
  .describe('Stall and loop detection. Always on.');

const contextSchema = z
  .object({
    screenshotsKept: z.number().int().min(0).max(5).describe('Recent screenshots kept in the model context.'),
    pruneBatch: z.number().int().min(1).max(50).describe('How many old tool results are pruned together once the context grows.'),
    callsPerChunk: z.number().int().min(1).max(20).describe('Model calls per chunk; the model tier only changes between chunks.'),
    actionsPerReply: z.number().int().min(1).max(5).optional().describe('E54.1: actions one model reply may carry on an unchanged page (fill fields, read, then one action that may change the page). Absent or 1: one, as before. The run stops a reply at the first action that may change the page, fails or asks a person.'),
    actionResults: z.enum(['plain', 'delta']).optional().describe('E54.2: what an action\'s result tells the model. Absent or plain: as before. delta: a click or key press that changed the page also says where the page is now (address, title, an open dialog), and each round names the open tabs, so the model spends fewer turns reading the page.'),
    planActions: z.boolean().optional().describe('E58.27: on unless false. Absent or true (the default): one model reply may carry a short plan of browser actions (`browser_plan`) run in order without a model call in between; it stops early when a step fails, asks a person, commits something or moves the page, and every step goes through the same checks and is its own step. An action that changed the page also says how (the address and whether it is new, the title, a dialog that opened or closed, what the page announced). false: one action per model call and the plain results, exactly as before.'),
    screenshotWhen: z.enum(['every_round', 'on_change']).optional().describe('E54.3: when a round takes a new screenshot. Absent or every_round: each round, as before. on_change: only when the page changed since the last picture (or the model asked to look), so an unchanged page sends no new image.'),
    elements: z.enum(['basic', 'inspector']).optional().describe("E55: how the page's elements are identified. Absent or basic: the numbered marks as before. inspector: the marks also reach elements inside web components (open shadow roots) and same-origin frames, with deep selectors (`host >>> inner`) every selector action accepts."),
    planning: z.enum(['on', 'off']).optional().describe('E60.1: the run plan. Absent or on: the agent is offered `plan`, a checklist it keeps and re-reads every round and the owner sees live (a task can ask for a plan first with `planning: always`). off: no plan tool and nothing about a plan in any round, exactly as before (for benchmarks).'),
    observationChars: z.number().int().min(500).max(20_000).describe('Most characters of one page observation sent to the model.'),
    connectionReadMessages: z.number().int().min(1).max(500).optional().describe("Most mail messages a run may read through the owner's connections (E39.7). Default 25."),
    connectionReadChars: z.number().int().min(1_000).max(2_000_000).optional().describe("Most characters of content a run may read through the owner's connections: mail bodies, documents, sheets, events (E39.7). Default 200000."),
    connectionFileBytes: z.number().int().min(1_048_576).max(53_687_091_200).optional().describe("Most bytes of files a run may bring from the owner's connected accounts into agent storage (E57.19). Default 1073741824 (1 GB)."),
  })
  .describe('Context efficiency: how much the model sees each round.');

export const agentPolicySpecSchema = z
  .object({
    schemaVersion: z.literal(1).describe('Version of this document format.'),
    models: modelsSchema,
    budget: budgetSchema,
    stall: stallSchema,
    context: contextSchema,
  })
  .superRefine((spec, ctx) => {
    if (tierRank(spec.models.maxTier) < tierRank(spec.models.startTier)) {
      ctx.addIssue({ code: 'custom', path: ['models', 'maxTier'], message: 'maxTier must be the same as or above startTier' });
    }
  })
  .describe('An agent policy: model tiers, budgets, stall detection and context settings.');

export type AgentPolicySpec = z.infer<typeof agentPolicySpecSchema>;

/** The budget keys that cap a run (every one except the warning threshold). */
export const BUDGET_LIMIT_KEYS = ['maxActions', 'maxModelCalls', 'maxActiveMinutes', 'maxInputTokens', 'maxOutputTokens', 'maxCostUsd'] as const;

/** True when no budget limit is set: the run only ends by finishing, a stop or a stall. */
export function hasNoHardStop(spec: AgentPolicySpec): boolean {
  return BUDGET_LIMIT_KEYS.every((k) => spec.budget[k] === null);
}

/** The pin for `tier`, or null. */
export function pinFor(spec: AgentPolicySpec, t: Tier): string | null {
  return spec.models.pins?.[t] ?? null;
}

/** Every pin the spec sets, with its tier. */
export function pinsOf(spec: AgentPolicySpec): { tier: Tier; pin: string }[] {
  return TIERS.flatMap((t) => {
    const p = spec.models.pins?.[t];
    return p ? [{ tier: t, pin: p }] : [];
  });
}
