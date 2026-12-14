// How the console signs its requests to the worker (E64.9, #1512). The same algorithm lives in the console's
// `apps/api/src/voice/engine/voice-worker-link.ts` (`signWorkerRequest`); the LiveKit provider's conformance run proves they agree.
//
//   x-hexactra-time       the request time, Unix milliseconds
//   x-hexactra-signature  v1=<hex HMAC-SHA256(key, time "\n" METHOD "\n" path "\n" hex SHA-256(body))>
//
// The key never crosses the wire. A request older or newer than five minutes is refused (a replayed request).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'x-hexactra-signature';
export const TIME_HEADER = 'x-hexactra-time';
export const SIGNATURE_MAX_SKEW_MS = 5 * 60_000;

export function signature(key: Buffer | string, time: string, method: string, path: string, body: string): string {
  const digest = createHash('sha256').update(body, 'utf8').digest('hex');
  return `v1=${createHmac('sha256', key).update(`${time}\n${method.toUpperCase()}\n${path}\n${digest}`).digest('hex')}`;
}

/** Whether a request carries a valid, fresh signature. */
export function verifySignature(key: Buffer, headers: Record<string, string | string[] | undefined>, method: string, path: string, body: string, now = Date.now()): boolean {
  const time = headers[TIME_HEADER];
  const given = headers[SIGNATURE_HEADER];
  if (typeof time !== 'string' || typeof given !== 'string' || !/^\d{1,16}$/.test(time)) return false;
  if (Math.abs(now - Number(time)) > SIGNATURE_MAX_SKEW_MS) return false;
  const want = Buffer.from(signature(key, time, method, path, body));
  const got = Buffer.from(given);
  return want.length === got.length && timingSafeEqual(want, got);
}
