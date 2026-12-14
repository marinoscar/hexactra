// The phone number of a call (E64.6, #1509). The full number is never stored: a call row keeps `toMasked` (the last 4 digits only) and
// `toHash`, an HMAC of the E.164 number, so the unknown-outcome rule can tell "the same number" without holding it (E64.10).
//
// The HMAC key is derived from the deployment's JWT_SECRET with a purpose label, as the signed links are (src/tasks/signed-token.ts): no
// new secret to set up. Rotating JWT_SECRET changes every hash, which only matters within a run that is live at that moment.
import { createHmac } from 'node:crypto';
import { MASK_CHAR } from '@app/shared/sensitive-patterns';

/** An E.164 number: `+`, a country code that does not start with 0, at most 15 digits in all. */
const E164 = /^\+[1-9]\d{6,14}$/;

export function isE164(number: string): boolean {
  return typeof number === 'string' && E164.test(number);
}

/** `(•••) •••-0199`: only the last 4 digits. Throws on a number that is not E.164 (the caller validated it already). */
export function maskCallNumber(e164: string): string {
  if (!isE164(e164)) throw new RangeError('not an E.164 number');
  const m = MASK_CHAR;
  return `(${m}${m}${m}) ${m}${m}${m}-${e164.slice(-4)}`;
}

function keyFor(secret: string | undefined): Buffer {
  if (!secret) throw new Error('JWT_SECRET is required to hash a call number');
  return createHmac('sha256', secret).update('hexactra-call-number-v1').digest();
}

/** HMAC-SHA256 (hex, 64 characters) of the E.164 number. Equal numbers give equal hashes on every API instance of the deployment. */
export function callNumberHash(e164: string, secret: string | undefined = process.env.JWT_SECRET): string {
  if (!isE164(e164)) throw new RangeError('not an E.164 number');
  return createHmac('sha256', keyFor(secret)).update(e164).digest('hex');
}
