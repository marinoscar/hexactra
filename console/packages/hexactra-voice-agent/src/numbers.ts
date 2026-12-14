// United States phone numbers (E64.5, epic E64 #1503): normalising what a person wrote to E.164, refusing what is never dialled, and finding the
// numbers in the owner's own text. Pure functions: no network, no lookup. The host computes the set of numbers the owner gave with
// `extractGivenNumbers` (E64.10); the phone number gate (`gates/phone-number.ts`) decides a call with `normalizeUsNumber`.

/** A United States number in E.164: `+1`, an area code that starts 2 to 9, then seven digits. */
export const E164_US = /^\+1[2-9]\d{9}$/;

/** Why a written number is not one that may be dialled. */
export type NumberProblem = 'not_a_number' | 'not_us' | 'emergency' | 'premium';

export type NormalizedNumber = { ok: true; e164: string } | { ok: false; problem: NumberProblem };

/**
 * Area codes of the North American Numbering Plan that are not the United States (Canada and the Caribbean and Atlantic countries): `+1`, but
 * another country. United States territories (Puerto Rico, the Virgin Islands, Guam, the Northern Mariana Islands, American Samoa) are kept.
 */
export const NON_US_AREA_CODES: ReadonlySet<string> = new Set([
  // Canada.
  '204', '226', '236', '249', '250', '257', '263', '289', '306', '343', '354', '365', '367', '368', '382', '403', '416', '418', '428', '431', '437', '438',
  '450', '460', '468', '474', '506', '514', '519', '548', '579', '581', '584', '587', '600', '604', '613', '622', '633', '639', '644', '647', '655', '672',
  '677', '683', '688', '705', '709', '742', '753', '778', '780', '782', '807', '819', '825', '851', '867', '873', '879', '902', '905', '942',
  // The Caribbean and the Atlantic.
  '242', '246', '264', '268', '284', '345', '441', '473', '649', '658', '664', '721', '758', '767', '784', '809', '829', '849', '868', '869', '876',
]);

/** Premium-rate area codes (1-900, and the old 1-976 pay-per-call code). The 976 exchange in any area code is refused too. */
export const PREMIUM_AREA_CODES: ReadonlySet<string> = new Set(['900', '976']);

/** Three-digit service codes: 211 to 911 (N11, 911 among them) and 988. Never dialled, alone or as an area code. */
export const isServiceCode = (digits: string): boolean => /^[2-9]11$/.test(digits) || digits === '988';

/**
 * Normalises a written United States number to E.164. Accepts `(555) 010-0199`, `555-010-0199`, `555.010.0199`, `5550100199`,
 * `1-555-010-0199`, `+1 555 010 0199` and `+15550100199`. Refuses: a service code (911, 988, any N11, also behind a `1`), a premium-rate
 * number (900, 976), a number of another country (another country code, an international prefix, a Canadian or Caribbean area code), and
 * anything else that is not ten digits with a valid area code.
 */
export function normalizeUsNumber(raw: unknown): NormalizedNumber {
  if (typeof raw !== 'string') return { ok: false, problem: 'not_a_number' };
  const text = raw.trim();
  if (text.length === 0 || text.length > 40 || !/^[+\d\s().-]+$/.test(text)) return { ok: false, problem: 'not_a_number' };
  const plus = text.startsWith('+');
  if (text.indexOf('+', 1) !== -1) return { ok: false, problem: 'not_a_number' };
  const digits = text.replace(/\D/g, '');
  // A service code, written alone or after a 1 (`911`, `1-911`, `+1 988`).
  if (isServiceCode(digits) || (digits.length === 4 && digits.startsWith('1') && isServiceCode(digits.slice(1)))) return { ok: false, problem: 'emergency' };
  let national: string;
  if (plus) {
    if (!digits.startsWith('1')) return { ok: false, problem: digits.length >= 7 ? 'not_us' : 'not_a_number' };
    national = digits.slice(1);
  } else if (digits.startsWith('011') && digits.length > 10) {
    // The United States international prefix: a number of another country.
    return { ok: false, problem: 'not_us' };
  } else if (digits.length === 11 && digits.startsWith('1')) {
    national = digits.slice(1);
  } else {
    national = digits;
  }
  if (national.length !== 10) return { ok: false, problem: 'not_a_number' };
  const area = national.slice(0, 3);
  const exchange = national.slice(3, 6);
  if (!/^[2-9]/.test(area)) return { ok: false, problem: 'not_a_number' };
  if (isServiceCode(area)) return { ok: false, problem: 'emergency' };
  if (PREMIUM_AREA_CODES.has(area) || exchange === '976') return { ok: false, problem: 'premium' };
  if (NON_US_AREA_CODES.has(area)) return { ok: false, problem: 'not_us' };
  return { ok: true, e164: `+1${national}` };
}

/** The E.164 form of a written number, or null when it is not one that may be dialled. */
export const toE164 = (raw: unknown): string | null => {
  const n = normalizeUsNumber(raw);
  return n.ok ? n.e164 : null;
};

// A written number: an optional `+1` or `1`, an area code (in brackets or not), then three and four digits, each part separated by at most one
// space, dot or dash. Not inside a longer run of digits.
const WRITTEN = /(?<![\d+])(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)/g;

/**
 * The numbers the owner gave (E64.10): every United States number written in `texts` (the goal, the task's parameter values, the owner's chat
 * messages: text the owner wrote, never a page, an email, a file or a call), in E.164, each once, in the order first seen. A number that is
 * never dialled (a service code, premium rate, another country) is left out.
 */
export function extractGivenNumbers(texts: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    for (const m of text.matchAll(WRITTEN)) {
      const e164 = toE164(m[0]);
      if (e164 && !seen.has(e164)) {
        seen.add(e164);
        out.push(e164);
      }
    }
  }
  return out;
}

/** The mask character of the console's sensitive patterns (`MASK_CHAR`, packages/shared): the api pins the two equal. */
const MASK = '•';

/**
 * A number as a step, a summary, a question or a log stores it (E64.24, #1576): `(•••) •••-0199`, the last 4 digits only. The same text as
 * the call row's `toMasked` (`maskCallNumber`, apps/api/src/voice/calls/call-number.ts; a spec there pins the two equal). The full number
 * is used only in memory for the call itself and never leaves the server in a step.
 */
export function maskNumber(e164: string): string {
  const digits = String(e164).replace(/\D/g, '');
  return `(${MASK}${MASK}${MASK}) ${MASK}${MASK}${MASK}-${digits.slice(-4).padStart(4, MASK)}`;
}
