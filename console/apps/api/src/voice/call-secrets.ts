// Saved values on a phone call (E64.11, #1514; epic E64 #1503; decision record `docs/decisions/voice-calls.md`, "Secrets on calls").
//
// The voice model on a call may enter a saved value (an account number, a PIN) on the keypad with `send_dtmf_secret(label)`. It names a
// LABEL; the worker asks the console over the call's own exchange; the console fetches the value from the owner's secrets provider,
// checks it is keypad digits only (0-9, `*`, `#`, at most 32) and hands it to the worker in that one answer; the worker sends the tones
// and wipes it. No model ever sees the value, and it is in no event, turn, step, log line, span or database row.
//
// The rules adapted from the browser's (AGENTS.md, Secret Material):
//   - the browser releases a value for the page's origin read from the browser at the moment of typing, exact match only. A call has
//     no origin: its binding is the NUMBER CALLED, read from the call itself (the brief's `to`, which passed the number gate before
//     dialling and comes only from the owner's own text), never from model or call text. The source releases an item only for a number
//     the owner bound it to (exact E.164 match) and answers `origin_mismatch` otherwise;
//   - the labels a call may use are those of the saved logins and identity details the run allows (`useSavedLogins`,
//     `useSavedIdentity`): labels only, the way the browser tools list them;
//   - each release is recorded in the secrets activity log (`secrets_activity`, purpose `phone_call`) with the item, the field kind and
//     the run, never the value; the row is written as an intent BEFORE the provider is asked, then updated with the outcome: a row left
//     at `intent` means the console stopped in between and does not know whether the value was entered;
//   - a provider that is unreachable answers "not available": the model transfers to the owner or says the customer will call back. It
//     never fails the run.
//
// THE SOURCE. `CallSecretsSource` is the port. No provider can bind a saved value to a phone number today: Vault's agent API and the
// built-in store accept only https origins (`normalizeOrigin` of `@marinoscar/vault-contract`), so the console binds no source in
// production and a call is offered no label (keypad entry by label is then "not available" and the model goes to the owner). The
// upstream request is in the decision record; the fake source (`testing/fake-call-secrets.ts`) drives the tests.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import type { SecretBytes, SecretField } from '../secrets/secrets-provider.port';
import { ACTIVITY_FIELDS, ACTIVITY_OUTCOMES } from '../secrets/secrets-activity';
import { maskKeypadRuns } from './keypad-digits';

/** One saved value a call may enter on the keypad: what the owner calls it, and where it is. Never the value. */
export interface CallSecretItem {
  /** What the model names (`Account PIN`); unique within a call. */
  label: string;
  /** The provider's id (`vault`, `builtin`). */
  provider: string;
  /** The provider's own item id (opaque, not secret). */
  itemId: string;
  field: SecretField;
}

/** The owner's saved values as a call sees them. */
export interface CallSecretsSource {
  /** The saved values of the kinds the run allows that the owner made usable on calls. Labels and ids only. May throw: then none. */
  items(q: { userId: string; logins: boolean; identity: boolean }): Promise<CallSecretItem[]>;
  /**
   * One field of one item, bound to the number called (exact E.164 match with a number the owner bound the item to). Throws
   * `SecretsProviderError` (`origin_mismatch` for another number). The caller wipes the result.
   */
  release(q: { userId: string; runId: string; callId: string; number: string; item: CallSecretItem }): Promise<SecretBytes>;
}

/** How many labels one call may list, and how long one may be (the brief's caps). */
export const CALL_SECRET_LABELS_MAX = 20;
export const CALL_SECRET_LABEL_MAX = 100;
/** The activity purpose of a release on a call. */
export const CALL_SECRET_PURPOSE = 'phone_call';

const isKeypadByte = (b: number) => (b >= 0x30 && b <= 0x39) || b === 0x2a || b === 0x23;
/** Whether `bytes` are keypad digits only (0-9 * #), 1 to 32 of them. Reads the bytes; makes no string. */
export function isKeypadValue(bytes: Buffer): boolean {
  if (bytes.length < 1 || bytes.length > 32) return false;
  for (const b of bytes) if (!isKeypadByte(b)) return false;
  return true;
}

/** The labels a brief lists: unique, one line, capped. */
export function callSecretLabels(items: readonly CallSecretItem[]): Map<string, CallSecretItem> {
  const out = new Map<string, CallSecretItem>();
  for (const i of items) {
    const label = typeof i?.label === 'string' ? i.label.replace(/\s+/g, ' ').trim() : '';
    if (!label || label.length > CALL_SECRET_LABEL_MAX || out.has(label)) continue;
    out.set(label, { ...i, label });
    if (out.size >= CALL_SECRET_LABELS_MAX) break;
  }
  return out;
}

/**
 * The second masking pass of one call (decision record, "Masked"): the values released on this call, kept only as keyed digests under a
 * key that lives as long as the call, so every later turn and reported fact that reads one back is masked before it is written. No value
 * is kept; `wipe` zeroes the key when the call ends.
 */
export class ReleasedDigits {
  #key: Buffer = randomBytes(32);
  #digests: { length: number; digest: Buffer }[] = [];

  private digest(bytes: Buffer | string): Buffer {
    return createHmac('sha256', this.#key).update(bytes).digest();
  }

  /** Remembers a released value (its digest). */
  add(bytes: Buffer): void {
    this.#digests.push({ length: bytes.length, digest: this.digest(bytes) });
  }

  get size(): number {
    return this.#digests.length;
  }

  /** `text` with every released value masked, written as one string, with separators between the digits, or in words. */
  mask(text: string): string {
    if (!this.#digests.length || typeof text !== 'string') return text;
    const lengths = [...new Set(this.#digests.map((d) => d.length))];
    return maskKeypadRuns(text, lengths, (candidate) => {
      const d = this.digest(candidate);
      return this.#digests.some((x) => x.length === candidate.length && timingSafeEqual(x.digest, d));
    });
  }

  wipe(): void {
    this.#key.fill(0);
    this.#digests = [];
  }
}

/** What the activity log is written through (the Prisma model's two calls). */
export interface CallSecretsActivityDb {
  secretsActivity: {
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<unknown>;
  };
}

/** The activity outcome of a provider's refusal code: a closed code, `unavailable` for anything else. */
export function callSecretOutcome(code: string | null | undefined): string {
  return code && (ACTIVITY_OUTCOMES as readonly string[]).includes(code) ? code : 'unavailable';
}

/** The activity rows of one release: the intent before the provider is asked, then its outcome. Never a value. */
export class CallSecretActivity {
  readonly opId = randomUUID();
  constructor(
    private readonly db: CallSecretsActivityDb,
    private readonly row: { userId: string; runId: string; item: CallSecretItem },
  ) {}

  /** The intent row. False when it could not be written: then nothing is released. */
  async intent(): Promise<boolean> {
    try {
      const field = (ACTIVITY_FIELDS as readonly string[]).includes(this.row.item.field) ? this.row.item.field : null;
      await this.db.secretsActivity.create({
        data: { userId: this.row.userId, occurredAt: new Date(), event: 'release', opId: this.opId, runId: this.row.runId, provider: this.row.item.provider.slice(0, 20), itemId: this.row.item.itemId.slice(0, 100), field, site: null, purpose: CALL_SECRET_PURPOSE, outcome: 'intent', released: false },
      });
      return true;
    } catch {
      return false;
    }
  }

  /** The outcome: `ok` (handed to the call), `not_keypad`, or the provider's refusal code. A failed write is logged by the caller. */
  async outcome(outcome: string, released: boolean): Promise<boolean> {
    try {
      await this.db.secretsActivity.updateMany({ where: { opId: this.opId, event: 'release' }, data: { outcome, released } });
      return true;
    } catch {
      return false;
    }
  }
}
