// The call brief (E64.5): everything the voice worker may use on one call, fixed before it dials. A person on the phone will not wait for an
// inbox question, so what the agent may accept is in the brief; anything else is a transfer to the owner or "I'll call back". A brief never
// holds a secret's value: only the labels of saved secrets the worker may send as keypad tones (E64.11).
import { z } from 'zod';

import type { VoiceExt } from './context';
import { chooseCallLanguage } from './language';
import { E164_US } from './numbers';

/** The caps of a brief, in characters or entries. */
export const BRIEF_CAPS = { goal: 1_000, facts: 20, fact: 300, instructions: 2_000, secretLabels: 20, secretLabel: 100, maxMinutes: 240 } as const;

export const CALL_LANGUAGES = ['en', 'es'] as const;
export type CallLanguage = (typeof CALL_LANGUAGES)[number];

export const callBriefSchema = z.object({
  /** The number to dial, in E.164, United States only. */
  to: z.string().regex(E164_US),
  language: z.enum(CALL_LANGUAGES),
  goal: z.string().min(1).max(BRIEF_CAPS.goal),
  facts: z.array(z.string().min(1).max(BRIEF_CAPS.fact)).max(BRIEF_CAPS.facts),
  /** The owner's instructions for the phone agent (tone, introduction, disclosure): guidance, never a permission. */
  instructions: z.string().max(BRIEF_CAPS.instructions),
  limits: z.object({
    maxMinutes: z.number().int().min(1).max(BRIEF_CAPS.maxMinutes),
    maxHoldMinutes: z.number().int().min(0).max(BRIEF_CAPS.maxMinutes),
  }),
  onOutOfBrief: z.enum(['transfer', 'call_back']),
  voicemail: z.enum(['hang_up', 'leave_message']),
  record: z.boolean(),
  secretLabels: z.array(z.string().min(1).max(BRIEF_CAPS.secretLabel)).max(BRIEF_CAPS.secretLabels),
});

export type CallBrief = z.output<typeof callBriefSchema>;

/** What the model gives `phone_call`, after the gate normalised the number. */
export interface CallRequest {
  to: string;
  goal: string;
  facts: readonly string[];
  language: CallLanguage | null;
  /** The owner's goal of the run (the task's goal for a task run): its language decides when `language` is null (E64.14). */
  ownerGoal?: string | null;
}

/**
 * The brief of one call: the model's goal and facts, the rest from the host (`ctx.ext.voice`: the owner's instructions, the limits, the
 * defaults, the secret labels). Null when the result is not a valid brief (nothing is dialled then). The language is the argument, else
 * the owner's goal's when it is clearly English or Spanish, else the owner's default (`chooseCallLanguage`, E64.14); the instructions are
 * the owner's, else the shipped text for that language.
 */
export function buildBrief(voice: VoiceExt, req: CallRequest): CallBrief | null {
  const language = chooseCallLanguage(req.language, req.ownerGoal, voice.defaults.language);
  const parsed = callBriefSchema.safeParse({
    to: req.to,
    language,
    goal: req.goal.trim(),
    facts: req.facts.map((f) => f.trim()).filter((f) => f.length > 0),
    instructions: (voice.instructionsByLanguage?.[language] ?? voice.instructions).slice(0, BRIEF_CAPS.instructions),
    limits: { maxMinutes: voice.limits.maxMinutes, maxHoldMinutes: voice.limits.maxHoldMinutes },
    onOutOfBrief: voice.defaults.onOutOfBrief,
    voicemail: voice.defaults.voicemail,
    record: voice.defaults.record,
    secretLabels: [...voice.secretLabels],
  });
  return parsed.success ? parsed.data : null;
}
