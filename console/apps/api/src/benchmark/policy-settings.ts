// The settings a benchmark policy ran with (E56.3, #1124): read from the policy snapshot of one of its trial runs, so they are what ran,
// not what the policy says now. A report says which options each policy had (E54's round options, E55's element identification), so a
// result can be put down to a setting. Settings only: never a secret, a goal or a step.
import { z } from 'zod';

import { readSnapshot } from '../policies/policy-snapshot';

export const policySettingsSchema = z
  .object({
    policyVersion: z.number().int().describe('The policy version the trial ran.'),
    startTier: z.string(),
    maxTier: z.string(),
    context: z
      .object({
        screenshotsKept: z.number().int().optional(),
        callsPerChunk: z.number().int().optional(),
        observationChars: z.number().int().optional(),
        actionsPerReply: z.number().int().optional(),
        actionResults: z.string().optional(),
        screenshotWhen: z.string().optional(),
        elements: z.string().optional(),
      })
      .describe("The policy's context settings."),
    summary: z.array(z.string()).describe('The settings that differ from the defaults, in words (e.g. `inspector`, `actions per reply 3`); empty: all default.'),
  })
  .describe('E56.3: the settings the policy ran with, from a trial run\'s policy snapshot; null before a trial ran.');
export type PolicySettings = z.infer<typeof policySettingsSchema>;

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** The settings of a run's policy snapshot, or null when it has none. */
export function policySettingsOf(snapshot: unknown): PolicySettings | null {
  const s = readSnapshot(snapshot);
  if (!s) return null;
  const c = (s.spec.context ?? {}) as Record<string, unknown>;
  const context = {
    ...(num(c.screenshotsKept) !== undefined ? { screenshotsKept: num(c.screenshotsKept) } : {}),
    ...(num(c.callsPerChunk) !== undefined ? { callsPerChunk: num(c.callsPerChunk) } : {}),
    ...(num(c.observationChars) !== undefined ? { observationChars: num(c.observationChars) } : {}),
    ...(num(c.actionsPerReply) !== undefined ? { actionsPerReply: num(c.actionsPerReply) } : {}),
    ...(str(c.actionResults) ? { actionResults: str(c.actionResults) } : {}),
    ...(str(c.screenshotWhen) ? { screenshotWhen: str(c.screenshotWhen) } : {}),
    ...(str(c.elements) ? { elements: str(c.elements) } : {}),
  };
  const summary: string[] = [];
  if ((context.actionsPerReply ?? 1) > 1) summary.push(`actions per reply ${context.actionsPerReply}`);
  if (context.actionResults === 'delta') summary.push('what changed after each action');
  if (context.screenshotWhen === 'on_change') summary.push('screenshot only on change');
  if (context.elements === 'inspector') summary.push('inspector');
  return { policyVersion: s.version, startTier: s.spec.models.startTier, maxTier: s.spec.models.maxTier, context, summary };
}
