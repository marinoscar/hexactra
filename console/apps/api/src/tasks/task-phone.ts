// A task's phone fields (E64.16, #1519, epic E64 #1503): `recordCalls`, `phoneInstructions` and `allowedNumbers`. The numbers are checked with
// the phone number gate's own rule file (`@marinoscar/hexactra-voice-agent/numbers`) and stored in E.164; the instructions are guidance, like a
// skill's text, so they never hold Secret Material (the skill check) and are never in a step, the trace, a span, a log, a run export or a task file.
import { BadRequestException } from '@nestjs/common';
import { normalizeUsNumber, type NumberProblem } from '@marinoscar/hexactra-voice-agent/numbers';
import { US_PHONE_PROBLEMS } from '@app/shared/task-params';

import { findSkillSecrets } from '../skills/skill-secrets';
import './task-phone.errors';

/** At most this many allowed numbers on a task. */
export const MAX_ALLOWED_NUMBERS = 20;
/** The longest `phoneInstructions` (the decision record's 2000). */
export const PHONE_INSTRUCTIONS_MAX = 2000;

export interface PhoneNumberIssue {
  path: string;
  problem: NumberProblem;
  message: string;
}

/** The allowed numbers in E.164, each once, in the order given. Throws `INVALID_PHONE_NUMBER` naming every number that cannot be called. */
export function prepareAllowedNumbers(raw: readonly string[]): string[] {
  const out: string[] = [];
  const issues: PhoneNumberIssue[] = [];
  raw.forEach((entry, i) => {
    const n = normalizeUsNumber(entry);
    if (!n.ok) issues.push({ path: `allowedNumbers.${i}`, problem: n.problem, message: `Number ${i + 1}: ${US_PHONE_PROBLEMS[n.problem]}` });
    else if (!out.includes(n.e164)) out.push(n.e164);
  });
  if (issues.length) throw new BadRequestException({ code: 'INVALID_PHONE_NUMBER', message: issues.map((x) => x.message).join('; '), details: { issues } });
  return out;
}

/** The instructions as stored: trimmed, empty as null (the owner's default). Throws `PHONE_INSTRUCTIONS_SECRET` on Secret Material. */
export function preparePhoneInstructions(raw: string | null): string | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  const hit = findSkillSecrets({ body: text })[0];
  if (hit) {
    const message = 'The instructions look like they hold a password, a code, a token or a full card, account or Social Security number. Instructions never hold those: the phone agent asks you for them.';
    throw new BadRequestException({ code: 'PHONE_INSTRUCTIONS_SECRET', message, details: { path: 'phoneInstructions', reason: hit.reason } });
  }
  return text;
}

/** The phone fields of a create or update body, prepared for the database: only the ones present. */
export function preparePhoneFields<T extends { allowedNumbers?: string[]; phoneInstructions?: string | null }>(fields: T): T {
  const out = { ...fields };
  if (fields.allowedNumbers !== undefined) out.allowedNumbers = prepareAllowedNumbers(fields.allowedNumbers);
  if (fields.phoneInstructions !== undefined) out.phoneInstructions = preparePhoneInstructions(fields.phoneInstructions);
  return out;
}
