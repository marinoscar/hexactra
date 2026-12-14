// A fake source of saved values for calls (E64.11, #1514): invented items, each bound to the numbers it may be released for, as a provider
// would bind a value to a number (`call-secrets.ts`). It releases a value only for an exact number match (`origin_mismatch` otherwise),
// refuses with a code when told to (an unreachable provider), and records which label was asked for which number. INVENTED data.
import { SecretBytes, SecretsProviderError, type SecretField, type SecretsErrorCode } from '../../secrets/secrets-provider.port';
import type { CallSecretItem, CallSecretsSource } from '../call-secrets';

export interface FakeCallSecret {
  label: string;
  value: string;
  /** The numbers (E.164) the owner bound it to. */
  numbers: readonly string[];
  kind?: 'login' | 'identity';
  field?: SecretField;
}

export class FakeCallSecrets implements CallSecretsSource {
  /** Every release asked for: the label and the number, never the value. */
  readonly asked: { label: string; number: string; callId: string }[] = [];
  /** Set: the next `items` and every `release` throw this code (an unreachable provider). */
  fail: SecretsErrorCode | null = null;

  constructor(private readonly entries: readonly FakeCallSecret[]) {}

  private item(e: FakeCallSecret): CallSecretItem {
    return { label: e.label, provider: 'fake', itemId: `fake-${e.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, field: e.field ?? (e.kind === 'identity' ? 'id_number' : 'password') };
  }

  async items(q: { userId: string; logins: boolean; identity: boolean }): Promise<CallSecretItem[]> {
    if (this.fail) throw new SecretsProviderError(this.fail, 'The fake provider is unavailable.');
    return this.entries.filter((e) => ((e.kind ?? 'login') === 'login' ? q.logins : q.identity)).map((e) => this.item(e));
  }

  async release(q: { userId: string; runId: string; callId: string; number: string; item: CallSecretItem }): Promise<SecretBytes> {
    this.asked.push({ label: q.item.label, number: q.number, callId: q.callId });
    if (this.fail) throw new SecretsProviderError(this.fail, 'The fake provider is unavailable.');
    const e = this.entries.find((x) => this.item(x).itemId === q.item.itemId);
    if (!e) throw new SecretsProviderError('not_found', 'No such item.');
    if (!e.numbers.includes(q.number)) throw new SecretsProviderError('origin_mismatch', 'Not bound to this number.');
    return SecretBytes.from(e.value);
  }
}
