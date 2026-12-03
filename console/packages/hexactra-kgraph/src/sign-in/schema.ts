// The stored shape of a sign-in routine (E59.1, #1292): what a host reads back from its store is parsed here before it is replayed.
import { z } from 'zod';

import { defaultIsSensitive, type SensitivePredicate } from '../validate/sensitive';
import { ROUTINE_MAX_STEPS, ROUTINE_SELECTOR_MAX, ROUTINE_WAIT_MAX_MS, ROUTINE_WAIT_MIN_MS, routineProblems, SIGN_IN_ROUTINE_FORMAT, type SignInRoutine } from './routine';

const selector = z.string().min(1).max(ROUTINE_SELECTOR_MAX);

export const routineStepSchema = z
  .object({
    kind: z.enum(['username', 'password', 'login', 'click', 'email_code', 'saved_code']),
    selectors: z.array(selector).min(1).max(20),
    passwordSelectors: z.array(selector).min(1).max(20).optional(),
    submit: z.boolean().optional(),
    role: z.enum(['continue', 'submit', 'verify', 'stay', 'dialog', 'code_method', 'send_code', 'skip']).optional(),
  })
  .strict();

export const signInRoutineSchema = z
  .object({
    format: z.literal(SIGN_IN_ROUTINE_FORMAT),
    site: z.string().min(3).max(253),
    login: z.string().min(1).max(200).nullable(),
    code: z.enum(['none', 'email', 'authenticator']),
    waitMs: z.number().int().min(ROUTINE_WAIT_MIN_MS).max(ROUTINE_WAIT_MAX_MS),
    steps: z.array(routineStepSchema).min(1).max(ROUTINE_MAX_STEPS),
  })
  .strict();

/**
 * Whether a routine may be stored and replayed: its shape, the structural rules (`routineProblems`: a sign-in control for every click, a
 * password step) and no value that looks like secret material in a selector or the login's label. Empty when it may. Pure.
 */
export function checkSignInRoutine(value: unknown, isSensitive: SensitivePredicate = defaultIsSensitive): string[] {
  const parsed = signInRoutineSchema.safeParse(value);
  if (!parsed.success) return ['the routine is not well formed'];
  const r = parsed.data as SignInRoutine;
  const out = routineProblems(r);
  const texts = [r.login ?? '', ...r.steps.flatMap((s) => [...s.selectors, ...(s.passwordSelectors ?? [])])];
  if (texts.some((t) => t && isSensitive(t))) out.push('the routine holds a value that looks like secret material');
  return out;
}

/** The routine a store holds, or null when it is not one this version replays. */
export function readSignInRoutine(value: unknown): SignInRoutine | null {
  return checkSignInRoutine(value).length === 0 ? (value as SignInRoutine) : null;
}
