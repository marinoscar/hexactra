// "Save this login" on the sign-in card, saved on entry (E58.23) and by default on the server (E58.24): the runner's side without a database.
// Unless the owner unticked it, the sign-in is saved the moment the fabric types the password the owner gave, whatever the card showed; every
// typed sign-in gets a step.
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
    flags: {},
    memory: { saveLogin, log: [] },
    ports: { store: { saveMemory: jest.fn(async () => true) } },
    state: {},
    ext: { browser: { act }, db: { question: { findFirst: jest.fn(async () => question) } }, d: { secrets: { saveSignIn, offerWhyNot: async () => null }, log: { warn: jest.fn() } }, flags: { saveLoginWhy: null } },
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
    expect(saveLogin.signIn).toMatchObject({ card: 'ticked', settled: true, saved: true });
    await signInTyped(ctx, 'h-1');
    expect(saveSignIn).toHaveBeenCalledTimes(1);
  });

  it('E58.24: no saveRequested in the answer, or a card stored without saveOffer, is a save', async () => {
    for (const [answer, offered] of [[{}, true], [{}, false]] as const) {
      const { ctx, saveSignIn, records } = fakeCtx(answer, { offered });
      await signInTyped(ctx, 'h-1');
      expect(saveSignIn).toHaveBeenCalledTimes(1);
      expect(records).toEqual([{ action: 'save_sign_in', ok: true, summary: 'Saved the sign-in for login.example.test to the built-in store' }]);
    }
  });

  it('unticked: nothing is saved, and a step says so', async () => {
    const { ctx, saveSignIn, records, saveLogin } = fakeCtx({ saveRequested: false });
    await signInTyped(ctx, 'h-1');
    expect(saveSignIn).not.toHaveBeenCalled();
    expect(records).toEqual([{ action: 'save_sign_in', ok: true, summary: 'Not saved: you unticked Save' }]);
    expect(saveLogin.signIn).toMatchObject({ card: 'unticked', settled: true });
  });

  it('a provider that cannot save (the fabric keeps no password): not saved, and the step says why', async () => {
    const { ctx, saveSignIn, records, saveLogin } = fakeCtx({});
    saveLogin.offerable = [];
    (ctx.ext as unknown as { flags: { saveLoginWhy: string } }).flags.saveLoginWhy = 'kill_switch_off';
    await signInTyped(ctx, 'h-1');
    expect(saveSignIn).not.toHaveBeenCalled();
    expect(records).toEqual([{ action: 'save_sign_in', ok: false, summary: 'Not saved: saving logins is switched off for this Hexactra' }]);
  });

  it('a secret handoff that is not a sign-in card: nothing at all', async () => {
    const { ctx, saveSignIn, records } = fakeCtx(null);
    await signInTyped(ctx, 'h-1');
    expect(saveSignIn).not.toHaveBeenCalled();
    expect(records).toEqual([]);
  });

  it('the step names the site and the provider, never a name, a username or a password', () => {
    expect(saveSignInSummary({ outcome: 'saved', site: 'a.example.test', provider: 'vault', name: 'Person A bank' })).toEqual({ ok: true, summary: 'Saved the sign-in for a.example.test to Vault' });
    expect(saveSignInSummary({ outcome: 'updated', site: 'a.example.test', provider: 'builtin', name: 'Person A bank' })).toEqual({ ok: true, summary: 'Updated the saved sign-in for a.example.test' });
    expect(saveSignInSummary({ outcome: 'failed', site: 'a.example.test', provider: 'builtin', reason: 'SAVE_UNAVAILABLE' }).summary).toBe(
      'Not saved: the store could not be reached (the sign-in for a.example.test, the built-in store); the next sign-in card saves it',
    );
    expect(saveSignInSummary({ outcome: 'card', site: 'a.example.test', provider: 'vault' }).summary).toMatch(/^The name for the sign-in for a\.example\.test is taken in Vault/);
  });
});
