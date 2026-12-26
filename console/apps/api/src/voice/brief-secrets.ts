// The Secret Material check of a call brief (E64.47, #1648). A brief is said aloud to the business the owner calls, so it holds the ordinary
// details a call needs: the owner's phone number, email and address, an order, estimate, tracking or customer account number. It never holds
// a real secret. Narrower than the trace mask (`maskSensitive`), which hides every phone number and long number from a STORED text and is not
// a rule about what may be said; the step and the transcript are still masked with it. Pure: no I/O.
import { SENSITIVE_PATTERNS, type PatternId, type SensitivePattern } from '@app/shared/sensitive-patterns';

/** What a refused text holds. `phone_call` names it to the agent; the text itself is never returned. */
export type BriefSecretKind = 'key' | 'token' | 'link' | 'iban' | 'card' | 'ssn' | 'routing' | 'bank_account';

const REFUSED: Partial<Record<PatternId, BriefSecretKind>> = { token: 'token', urlSecret: 'link', iban: 'iban', card: 'card', ssn: 'ssn', routing: 'routing' };
const PATTERNS: readonly SensitivePattern[] = SENSITIVE_PATTERNS.filter((p) => REFUSED[p.id] !== undefined);

/**
 * A secret written as a named value (`password: hunter2`, `PIN: 4821`). Not a sentence about one: "PIN: use the saved value" tells the voice
 * agent to enter it by its label.
 */
const SECRET_PAIR =
  /(?:^|[^\p{L}])(?:pass(?:word|wd|code|phrase)?|contraseña|clave|pin|otp|one[ _-]?time[ _-]?(?:code|password)|cvv2?|cvc2?|csc|security[ _-]?(?:answer|code)|token|secret|api[ _-]?key|private[ _-]?key|2fa|mfa|totp)\s{0,4}[:=]\s{0,4}(?!(?:use|enter|send|the|saved|ask|not|none|never|do|unknown|n\/a|usa|usar|el|la|guardado|no)(?![\p{L}\p{N}]))\S/iu;

/** A bank account number: 6 to 17 digits after words that name a bank account. Any other account number is a customer reference. */
const BANK_ACCOUNT = /\b(?:bank (?:account|acct)|checking|savings|cuenta (?:bancaria|corriente|de ahorros?))\b[^\d\n]{0,24}\d{6,17}(?!\d)/i;

/** The kind of secret a brief's goal or fact holds, or null when it may be said on a call. */
export function briefSecretIn(text: string): BriefSecretKind | null {
  for (const p of PATTERNS) for (const m of text.matchAll(p.regex())) if (p.test(m[0])) return REFUSED[p.id]!;
  if (SECRET_PAIR.test(text)) return 'key';
  if (BANK_ACCOUNT.test(text)) return 'bank_account';
  return null;
}
