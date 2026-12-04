// The settings a benchmark policy ran with (E56.3, #1124): read from the policy snapshot of one of its trial runs, so they are what ran,
// not what the policy says now. A report says which options each policy had (E54's round options, E55's element identification), so a
// result can be put down to a setting. Settings only: never a secret, a goal or a step.
import { z } from 'zod';

import { readSnapshot } from '../policies/policy-snapshot';

/** The agent files settings a benchmark's trials ran under (#1159): what limits a file challenge, recorded when the benchmark starts. */
export const benchmarkFilesSettingsSchema = z.object({
  maxFileMb: z.number().int().describe('`files.maxFileMb`: the largest one stored file.'),
  fileReadChars: z.number().int().describe('`files.fileReadChars`: the text `file_read` may return in one run.'),
  fileReadCallChars: z.number().int().describe('`files.fileReadCallChars`: the text one `file_read` call may return.'),
  fileReadMaxMb: z.number().int().describe('`files.fileReadMaxMb`: the largest file `file_read` reads.'),
});
export type BenchmarkFilesSettings = z.infer<typeof benchmarkFilesSettingsSchema>;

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
        planning: z.string().optional(),
      })
      .describe("The policy's context settings."),
    summary: z.array(z.string()).describe('The settings that differ from the defaults, in words (e.g. `inspector`, `actions per reply 3`); empty: all default.'),
    files: benchmarkFilesSettingsSchema.nullable().optional().describe('#1159: the agent files settings in force when the benchmark started (the same for every policy); null: agent files were off.'),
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
    ...(str(c.planning) ? { planning: str(c.planning) } : {}),
  };
  const summary: string[] = [];
  if ((context.actionsPerReply ?? 1) > 1) summary.push(`actions per reply ${context.actionsPerReply}`);
  if (context.actionResults === 'delta') summary.push('what changed after each action');
  if (context.screenshotWhen === 'on_change') summary.push('screenshot only on change');
  if (context.elements === 'inspector') summary.push('inspector');
  if (context.planning === 'off') summary.push('no plan');
  return { policyVersion: s.version, startTier: s.spec.models.startTier, maxTier: s.spec.models.maxTier, context, summary };
}
