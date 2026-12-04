// The Secret Material check of a formatted document (E57.31, #1325): the same value patterns a memory and a skill refuse
// (`@app/shared/sensitive-patterns`, the masking table of #538), read over every text of the document, links included, plus a secret written
// as `password: …` or `token=…`. A document is a file the owner sends on, so it never holds a password, a code, a token or a full card,
// account, IBAN, routing or Social Security number. Email addresses and phone numbers are ordinary facts of a profile and stay. Pure: no I/O.
import { documentTexts, type DocumentModel } from '@marinoscar/hexactra-files-agent';
import { longDigitsIn, maskIdentifiers } from '@marinoscar/hexactra-agent';
import { SENSITIVE_PATTERNS, type PatternId, type SensitivePattern } from '@app/shared/sensitive-patterns';

const SECRET_PAIR = /(^|[^\p{L}])(pass(word|wd|code|phrase)?|pin|otp|one[ _-]?time[ _-]?(code|password)|cvv2?|cvc2?|csc|security[ _-]?(answer|code)|token|secret|api[ _-]?key|private[ _-]?key|2fa|mfa|totp)\s*[:=]\s*\S/iu;
const REFUSED: readonly PatternId[] = ['token', 'iban', 'card', 'ssn', 'routing', 'account'];
const PATTERNS: readonly SensitivePattern[] = SENSITIVE_PATTERNS.filter((p) => REFUSED.includes(p.id));

function matches(p: SensitivePattern, text: string): boolean {
  for (const m of text.matchAll(p.regex())) if (p.test(m[0])) return true;
  return false;
}

const URL_IN_TEXT = /\b(?:https?:\/\/|mailto:)[^\s<>"]+/gi;
const TOKEN = PATTERNS.filter((p) => p.id === 'token');

/**
 * Which rule a text breaks (`key`, a pattern id or `digits`), or null. Never the text itself. An address in the text (a link, a source in an
 * evidence list) is read for a token or a `token=` pair only: a page's address often holds a long numeric id (a post, a profile) that is
 * not an account number.
 */
export function secretIn(text: string): string | null {
  for (const m of text.matchAll(URL_IN_TEXT)) {
    if (SECRET_PAIR.test(m[0])) return 'key';
    for (const p of TOKEN) if (matches(p, m[0])) return p.id;
  }
  // An identifier's digits (a URN, a file name) are blanked first: a 19-digit post id is not a card even when it passes Luhn (#1342).
  const rest = maskIdentifiers(text.replace(URL_IN_TEXT, ' '));
  if (SECRET_PAIR.test(rest)) return 'key';
  for (const p of PATTERNS) if (matches(p, rest)) return p.id;
  // A run of 12 or more digits left in the text is a full account number.
  if (longDigitsIn(rest)) return 'digits';
  return null;
}

/** The first rule any text of the document breaks, or null when it may be written. */
export function documentSecret(doc: DocumentModel): string | null {
  for (const t of documentTexts(doc)) {
    const hit = secretIn(t);
    if (hit) return hit;
  }
  return null;
}
