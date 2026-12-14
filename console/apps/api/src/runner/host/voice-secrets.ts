// Saved values on a run's phone call (E64.11, #1514): the labels a call may enter on the keypad, and the `releaseSecret` in-call hook
// (`send_dtmf_secret(label)` in the worker). The rules are in `voice/call-secrets.ts`; this file binds them to a run:
//   - the labels are those of the saved logins and identity details the run allows (the task's or the chat's `useSavedLogins`,
//     `useSavedIdentity`; a benchmark trial has neither), read once per job; a provider that fails lists none and the run goes on;
//   - a release names a label the call's brief lists; it is bound to the number the call dialled (the brief's `to`, gated before
//     dialling, never model or call text); it is recorded as an intent in the secrets activity log before the provider is asked;
//   - the value goes back to the engine only when it is keypad digits only; otherwise `not_keypad` (the worker tells the model it
//     cannot be entered by keypad). Its digest goes to the call's `ReleasedDigits`, which masks every later turn and reported fact;
//   - nothing of the value reaches a log line (codes only), a step, a span or a model message; a failure is "not available".
import { SecretsProviderError } from '../../secrets/secrets-provider.port';
import type { InCallHooks } from '../../voice/engine/call-engine-provider';
import { CallSecretActivity, callSecretLabels, callSecretOutcome, isKeypadValue, type CallSecretItem, type CallSecretsActivityDb, type ReleasedDigits } from '../../voice/call-secrets';
import type { HostDeps, RunVoiceDeps } from './deps';

/** What the run allows a call to use. */
export interface CallSecretKinds {
  logins: boolean;
  identity: boolean;
}

/** The saved values a call of this job may enter on the keypad, by label. Never throws: a failure lists none. */
export async function callSecretItems(v: RunVoiceDeps, d: Pick<HostDeps, 'log'>, s: { userId: string; runId: string; kinds: CallSecretKinds }): Promise<Map<string, CallSecretItem>> {
  if (!v.secrets || (!s.kinds.logins && !s.kinds.identity)) return new Map();
  try {
    return callSecretLabels(await v.secrets.items({ userId: s.userId, logins: s.kinds.logins, identity: s.kinds.identity }));
  } catch (e) {
    d.log.warn(`run ${s.runId}: the saved values for calls could not be listed (${e instanceof SecretsProviderError ? e.code : e instanceof Error ? e.name : 'error'}): none offered`);
    return new Map();
  }
}

export interface CallSecretsBinding {
  userId: string;
  runId: string;
  items: ReadonlyMap<string, CallSecretItem>;
  db: CallSecretsActivityDb;
  log: HostDeps['log'];
}

/** The `releaseSecret` hook of one call: `callId` (the `run_calls` row), `number` (the brief's `to`), the brief's labels. */
export function releaseSecretHook(v: RunVoiceDeps, b: CallSecretsBinding, call: { callId: string; number: string; labels: readonly string[]; released: ReleasedDigits }): NonNullable<InCallHooks['releaseSecret']> {
  return async (label, signal) => {
    const source = v.secrets;
    const item = typeof label === 'string' && call.labels.includes(label) ? b.items.get(label) : undefined;
    if (!source || !item || signal.aborted) return null;
    const activity = new CallSecretActivity(b.db, { userId: b.userId, runId: b.runId, item });
    // Recorded before the provider is asked; without the record nothing is released.
    if (!(await activity.intent())) {
      b.log.warn(`run ${b.runId}: a call's keypad entry could not be recorded: not released`);
      return null;
    }
    let value;
    try {
      value = await source.release({ userId: b.userId, runId: b.runId, callId: call.callId, number: call.number, item });
    } catch (e) {
      const code = e instanceof SecretsProviderError ? e.code : 'unavailable';
      await activity.outcome(callSecretOutcome(code), false);
      b.log.warn(`run ${b.runId}: a saved value for a call was not released (${callSecretOutcome(code)})`);
      return null;
    }
    if (signal.aborted) {
      value.wipe();
      await activity.outcome('refused', false);
      return null;
    }
    if (!value.expose((bytes) => isKeypadValue(bytes))) {
      value.wipe();
      await activity.outcome('not_keypad', false);
      return 'not_keypad';
    }
    value.expose((bytes) => call.released.add(bytes));
    if (!(await activity.outcome('ok', true))) b.log.warn(`run ${b.runId}: a call's keypad entry outcome could not be recorded`);
    return value;
  };
}
