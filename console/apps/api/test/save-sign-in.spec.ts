// "Save this sign-in" ticked on the sign-in card (E37.16), the runner's side without a database: what is saved when, and the words
// of each step. The end-to-end proof (the fabric, the fake Vault, the marker scan) is save-login.db.spec.ts.
import type { HostContext } from '../src/runner/host/context';
import { saveSignInIfDone, saveSignInSummary, settleSignInAtEnd, withSignInWatch } from '../src/runner/host/save-sign-in';
import type { SignInMemory } from '../src/runner/host/run-memory';

const ORIGIN = 'https://login.example.test';

function fakeCtx(sign: SignInMemory | null, opts: { passwordShown?: boolean } = {}) {
  const records: { action: string; ok: boolean; summary: string }[] = [];
  const saveSignIn = jest.fn(async () => ({ outcome: 'saved' as const, site: 'login.example.test', provider: 'builtin' as const, name: 'login.example.test' }));
  const act = jest.fn(async () => ({ state: 'succeeded', result: { value: opts.passwordShown ?? false } }));
  const ctx = {
    run: { id: 'run-1', userId: 'user-1', conversationId: null },
    memory: { saveLogin: { offerable: sign ? [sign.handoffId] : [], signIn: sign }, log: [] },
    ports: { store: { saveMemory: jest.fn(async () => true) } },
    state: {},
    ext: { browser: { act }, d: { secrets: { saveSignIn }, log: { warn: jest.fn() } } },
    record: jest.fn(async (_kind: string, action: string, _args: unknown, ok: boolean, summary: string) => void records.push({ action, ok, summary })),
  } as unknown as HostContext;
  return { ctx, records, saveSignIn, act };
}

const ticked = (): SignInMemory => ({ handoffId: 'h-1', origin: ORIGIN, offered: true, questionId: 'q-1', card: 'ticked', name: null });

describe('saving a ticked sign-in once it works', () => {
  it('waits for a step after the typed password, then saves once the page shows no password field, and never twice', async () => {
    const shown = fakeCtx(ticked(), { passwordShown: true });
    await saveSignInIfDone(shown.ctx, 'click');
    expect(shown.saveSignIn).not.toHaveBeenCalled();

    const { ctx, records, saveSignIn, act } = fakeCtx(ticked());
    // The call that typed the password is not the check: the page may not have answered yet.
    await saveSignInIfDone(ctx, 'type_handoff_secret');
    expect(act).not.toHaveBeenCalled();
    await saveSignInIfDone(ctx, 'click');
    expect(saveSignIn).toHaveBeenCalledWith('user-1', { handoffId: 'h-1', origin: ORIGIN, questionId: 'q-1', name: null, from: { runId: 'run-1', conversationId: null } });
    expect(records).toEqual([{ action: 'save_sign_in', ok: true, summary: 'Saved the sign-in for login.example.test to the built-in store' }]);
    await saveSignInIfDone(ctx, 'click');
    await settleSignInAtEnd(ctx, 'succeeded');
    expect(saveSignIn).toHaveBeenCalledTimes(1);
  });

  it('an unticked sign-in, or one the card did not decide, is never saved', async () => {
    for (const sign of [{ ...ticked(), card: 'unticked' as const }, { handoffId: 'h-1', origin: ORIGIN, offered: false }]) {
      const { ctx, saveSignIn, records } = fakeCtx(sign);
      await saveSignInIfDone(ctx, 'click');
      await settleSignInAtEnd(ctx, 'succeeded');
      expect(saveSignIn).not.toHaveBeenCalled();
      expect(records).toEqual([]);
    }
  });

  it('at the end: saved when the run succeeded with no password field; otherwise nothing is saved and a step says why', async () => {
    const ok = fakeCtx(ticked());
    await settleSignInAtEnd(ok.ctx, 'succeeded');
    expect(ok.saveSignIn).toHaveBeenCalledTimes(1);

    const cases: [to: 'succeeded' | 'failed' | 'cancelled', shown: boolean, why: string][] = [
      ['succeeded', true, 'the page still asks for a password, so the sign-in did not work'],
      ['failed', false, 'the run failed before the sign-in was seen to work'],
      ['cancelled', false, 'the run was stopped before the sign-in was seen to work'],
    ];
    for (const [to, shown, why] of cases) {
      const { ctx, saveSignIn, records } = fakeCtx(ticked(), { passwordShown: shown });
      await settleSignInAtEnd(ctx, to);
      expect(saveSignIn).not.toHaveBeenCalled();
      expect(records).toEqual([{ action: 'save_sign_in', ok: false, summary: `Did not save the sign-in for login.example.test: ${why}` }]);
    }
  });

  it('the step names the site and the provider, never a name, a username or a password', () => {
    expect(saveSignInSummary({ outcome: 'saved', site: 'a.example.test', provider: 'vault', name: 'Person A bank' })).toEqual({ ok: true, summary: 'Saved the sign-in for a.example.test to Vault' });
    expect(saveSignInSummary({ outcome: 'failed', site: 'a.example.test', provider: 'builtin', reason: 'SAVE_TOO_LATE' }).summary).toBe(
      'Could not save the sign-in for a.example.test to the built-in store (too late: the password is no longer held); it will be offered at the next sign-in',
    );
    expect(saveSignInSummary({ outcome: 'card', site: 'a.example.test', provider: 'vault' }).summary).toMatch(/^The name for the sign-in for a\.example\.test is taken in Vault/);
  });

  it('the watch runs after the other observer, whatever it did', async () => {
    const { ctx, saveSignIn } = fakeCtx(ticked());
    const other = { toolCall: jest.fn(async () => Promise.reject(new Error('capture failed'))), beforeToolCall: jest.fn() };
    const watch = withSignInWatch(() => ctx, other);
    await expect(watch.toolCall({ tool: 'click' } as never)).rejects.toThrow('capture failed');
    expect(saveSignIn).toHaveBeenCalledTimes(1);
    await watch.beforeToolCall?.({ tool: 'click', family: 'browser', args: {} });
    expect(other.beforeToolCall).toHaveBeenCalled();
  });
});
