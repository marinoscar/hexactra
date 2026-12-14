// Masking of call text before it is written (E64.6, #1509): a call transcript turn, the summary and the reported values. Pure: no I/O.
//
// First the shared sensitive patterns (`maskSensitive`, src/tasks/mask.ts: the trace's own table: cards, emails, account and phone
// numbers, tokens, ...). Then one rule that only call text needs: spoken one-time codes and PINs are short (4 to 10 digits, often said
// digit by digit), below the shared table's 9-digit floor, so a run of digits shortly after a code word is masked too. Deterministic and
// idempotent: masking masked text changes nothing.
import { MASK_CHAR } from '@app/shared/sensitive-patterns';

import { maskSensitive } from '../../tasks/mask';

/**
 * A code word (English and Spanish), up to 24 characters that are not digits or a mask, then 4 to 10 digits, optionally split by single spaces,
 * dashes or dots ("4 8 2 9 1 3", "482-913").
 */
const SPOKEN_CODE =
  /\b(code|passcode|pass code|pin|otp|one[- ]?time|verification|security|c[oó]digo|clave|contrase[nñ]a|n[uú]mero de verificaci[oó]n)\b([^\d\n•]{0,24}?)((?:\d[ .-]?){3,9}\d)(?!\d)/giu;

export interface MaskedCallText {
  text: string;
  /** How many values were replaced. */
  count: number;
}

/** `text` with every sensitive value masked: the shared patterns, then spoken codes. */
export function maskCallText(text: string): MaskedCallText {
  const shared = maskSensitive(text);
  let count = Object.values(shared.hits).reduce((a, b) => a + b, 0);
  const out = shared.text.replace(SPOKEN_CODE, (_all, word: string, gap: string, digits: string) => {
    count++;
    return `${word}${gap}${digits.replace(/\d/g, MASK_CHAR)}`;
  });
  return { text: out, count };
}

/** Masked, then clipped to `max` characters (clipping after masking never cuts a value in two before it is masked). */
export function maskAndClip(text: string, max: number): MaskedCallText {
  const r = maskCallText(text);
  return { text: r.text.length > max ? r.text.slice(0, max) : r.text, count: r.count };
}
