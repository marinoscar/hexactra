// Text-message sign-in codes through the Android app (E59.4, #1295; console docs/phone-codes.md). Pure rules both sides share.
//
// The owner pairs the Hexactra Android app (the device flow: a personal access token) and turns on "Let Hexactra read sign-in codes from
// text messages" there. When a run asks the owner for a code (`kind: code`, `input: secret`), the server records the site the browser is on
// (its registrable domain, read from the browser, never from model or page text). The phone reads only messages that arrive while it is on,
// takes the code out on the device, matches the message to a pending code question of the same site, and sends the code alone, bound to
// that question. The server answers the question on the `phone_sms` channel; the fabric holds the code and types it (`type_secret`); the
// model never sees it. Nothing but the code leaves the phone: never the message, its sender or its time.
import { z } from 'zod';

/** A phone answers only a code question asked at most this long ago (the device applies the same window to the message's arrival). */
export const PHONE_CODE_WINDOW_MS = 10 * 60_000;
/** A message may arrive this long BEFORE the run asks (the site sends it when the agent clicks "Text me a code"; the question follows). */
export const PHONE_CODE_LEAD_MS = 2 * 60_000;
/** The answer channel; recorded as `phone_sms.<site>` so the trace can say which site's text answered it. */
export const PHONE_SMS_CHANNEL = 'phone_sms';

/** What a code may be: 4 to 10 letters and digits (a code the device took out of a text message). */
export const PHONE_CODE_PATTERN = /^[A-Za-z0-9]{4,10}$/;

/** The channel an answer from the phone is recorded under: `phone_sms.<site>`, within the column's 40 characters. */
export function phoneSmsChannel(site: string): string {
  const room = 40 - PHONE_SMS_CHANNEL.length - 1;
  return `${PHONE_SMS_CHANNEL}.${site.toLowerCase().slice(0, room)}`;
}

/** The site of a `phone_sms.<site>` channel, or null for any other channel. */
export function phoneSmsSite(channel: string | null | undefined): string | null {
  if (!channel || !channel.startsWith(`${PHONE_SMS_CHANNEL}.`)) return null;
  return channel.slice(PHONE_SMS_CHANNEL.length + 1) || null;
}

/**
 * The names a text message from `site` is recognised by on the phone: the registrable domain itself ("att.com") and its first label
 * ("att", and without hyphens). A label shorter than 3 characters is not a name (too many words would match). Pure.
 */
export function siteNames(site: string): string[] {
  const s = site.toLowerCase();
  const label = s.split('.')[0] ?? '';
  const names = new Set<string>([s]);
  if (label.length >= 3) names.add(label);
  const flat = label.replace(/-/g, '');
  if (flat.length >= 3) names.add(flat);
  return [...names];
}

/** `POST /api/phone-codes/devices`: the paired app registers itself (the owner's own act on the permission screen). */
export const registerPhoneSchema = z.object({ label: z.string().trim().min(1).max(100) }).strict();

/** `POST /api/phone-codes/answers`: the code alone, bound to the question it answers and the site the phone matched the message to. */
export const phoneAnswerSchema = z
  .object({
    questionId: z.uuid(),
    site: z.string().trim().toLowerCase().min(3).max(253),
    code: z.string().regex(PHONE_CODE_PATTERN, 'A code is 4 to 10 letters or digits'),
  })
  .strict();

/** One code question the phone may answer: no prompt, no page, no run goal; the site, its names and when it was asked. */
export interface PendingPhoneCode {
  questionId: string;
  site: string;
  names: string[];
  askedAt: string;
}

/** Whether a code question asked at `askedAt` may still be answered from the phone at `now`. Pure. */
export function withinPhoneWindow(askedAt: Date, now: Date): boolean {
  const age = now.getTime() - askedAt.getTime();
  return age >= 0 && age <= PHONE_CODE_WINDOW_MS;
}
