// "Save this login" on the sign-in card, saved on entry (E58.23): the runner's side without a database. Ticked (the default), the sign-in is
// saved the moment the fabric types the password the owner gave, with no wait for the sign-in to work; unticked, nothing is saved.
// The end-to-end proof (the fabric, the built-in store, the marker scan) is save-login.db.spec.ts.
import type { HostContext } from '../src/runner/host/context';
import { saveSignInSummary, signInTyped } from '../src/runner/host/save-sign-in';
import type { SaveLoginMemory } from '../src/runner/host/run-memory';

const ORIGIN = 'https://login.example.test';
const SAVE_OFFER = { saveOffer: { site: 'login.example.test', provider: 'builtin' } };

function fakeCtx(answer: { saveRequested?: boolean } | null, opts: { offered?: boolean } = {}) {
  const records: { action: string; ok: boolean; summary: string }[] = [];
  const saveSignIn = jest.fn(async () => ({ outcome: 'saved' as const, site: 'login.example.test', provider: 'builtin' as const, name: 'login.example.test' }));
  const act = jest.fn(async () => ({ state: 'succeeded', result: { tabs: [{ id: 1, active: true, url: `${ORIGIN}/account` }] } }));
  const question = answer ? { id: 'q-1', input: 'credentials', proposal: opts.offered === false ? null : SAVE_OFFER, response: { channel: 'web', ...answer } } : null;
  const saveLogin: SaveLoginMemory = { offerable: ['h-1'] };
  const ctx = {
    run: { id: 'run-1', userId: 'user-1', conversationId: null },
    memory: { saveLogin, log: [] },
    ports: { store: { saveMemory: jest.fn(async () => true) } },
    state: {},
    ext: { browser: { act }, db: { question: { findFirst: jest.fn(async () => question) } }, d: { secrets: { saveSignIn }, log: { warn: jest.fn() } } },
    record: jest.fn(async (_kind: string, action: string, _args: unknown, ok: boolean, summary: string) => void records.push({ action, ok, summary })),
  } as unknown as HostContext;
  return { ctx, records, saveSignIn, saveLogin };
}

describe('save on entry (E58.23)', () => {
  it('ticked: saved as soon as the password is typed, before any sign-in check, and never twice for the same card', async () => {
    const { ctx, records, saveSignIn, saveLogin } = fakeCtx({ saveRequested: true });
    await signInTyped(ctx, 'h-1');
    expect(saveSignIn).toHaveBeenCalledWith('user-1', { handoffId: 'h-1', origin: ORIGIN, questionId: 'q-1', name: null, from: { runId: 'run-1', conversationId: null } });
    expect(records).toEqual([{ action: 'save_sign_in', ok: true, summary: 'Saved the sign-in for login.example.test to the built-in store' }]);
    expect(saveLogin.signIn).toMatchObject({ card: 'ticked', settled: true, offered: true });
    await signInTyped(ctx, 'h-1');
    expect(saveSignIn).toHaveBeenCalledTimes(1);
  });

  it('unticked, or a card that offered no save: nothing is saved and nothing is recorded', async () => {
    for (const [answer, offered] of [[{ saveRequested: false }, true], [{}, false]] as const) {
      const { ctx, saveSignIn, records, saveLogin } = fakeCtx(answer, { offered });
      await signInTyped(ctx, 'h-1');
      expect(saveSignIn).not.toHaveBeenCalled();
      expect(records).toEqual([]);
      if (offered) expect(saveLogin.signIn).toMatchObject({ card: 'unticked', offered: true });
    }
  });

  it('the step names the site and the provider, never a name, a username or a password', () => {
    expect(saveSignInSummary({ outcome: 'saved', site: 'a.example.test', provider: 'vault', name: 'Person A bank' })).toEqual({ ok: true, summary: 'Saved the sign-in for a.example.test to Vault' });
    expect(saveSignInSummary({ outcome: 'failed', site: 'a.example.test', provider: 'builtin', reason: 'SAVE_UNAVAILABLE' }).summary).toBe(
      'Could not save the sign-in for a.example.test to the built-in store (it could not be reached); the next sign-in card saves it',
    );
    expect(saveSignInSummary({ outcome: 'card', site: 'a.example.test', provider: 'vault' }).summary).toMatch(/^The name for the sign-in for a\.example\.test is taken in Vault/);
  });
});
