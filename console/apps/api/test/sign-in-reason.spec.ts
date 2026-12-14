// Why a sign-in card asks the owner (E58.15, #1238): closed reason codes computed on the server, the card's "Why you're asked" line for each,
// why "Save this sign-in" is not offered (with its fix), and the near match the owner may allow here with one tick (never automatic).
import { questionSpecSchema, signInViewOf, toResponse, validateAnswer, type QuestionSignIn } from '../src/questions/questions.contract';
import { questionPort, signInFacts, type QuestionContext } from '../src/runner/host/question-port';
import { lookupOf, type SavedLoginsMemory } from '../src/runner/saved-logins';
import {
  nearMatchOf,
  reasonLine,
  reasonOfFailure,
  reasonOfLookup,
  reasonOfRegistration,
  SAVE_UNAVAILABLE_REASONS,
  saveUnavailableOf,
  SIGN_IN_REASONS,
  whyFix,
  whyText,
} from '../src/runner/sign-in-reason';
import { answerSummary } from '../src/runner/trace';

const PAGE = 'https://signin.att.com/dynamic/iamLRR/LoginPage';
const item = (id: string, name: string, matchKind: 'exact' | 'site', origins: string[]) => ({ id, name, username: 'o@example.test', origins, matchKind, hasCode: false, updatedAt: null });

describe('the reason codes', () => {
  it('the provider registration at the run start', () => {
    expect(reasonOfRegistration('registered')).toBeNull();
    expect(reasonOfRegistration(null)).toBeNull();
    expect(reasonOfRegistration('not_enabled')).toBe('kill_switch_off');
    expect(reasonOfRegistration('not_connected')).toBe('provider_not_connected');
    expect(reasonOfRegistration('needs_reconnect')).toBe('provider_not_connected');
    expect(reasonOfRegistration('unavailable')).toBe('provider_unavailable');
  });

  it('a failed lookup', () => {
    expect(reasonOfFailure('disabled')).toBe('kill_switch_off');
    expect(reasonOfFailure('unauthorized')).toBe('provider_not_connected');
    expect(reasonOfFailure('unavailable')).toBe('provider_unavailable');
    expect(reasonOfFailure('timed_out')).toBe('provider_unavailable');
    expect(reasonOfFailure('rate_limited')).toBe('provider_unavailable');
  });

  it('a lookup: several, none open, no match for this exact address, or one usable login (no reason)', () => {
    const ex = { exact: true };
    const site = { exact: false };
    expect(reasonOfLookup({ logins: [ex, ex] }, null)).toBe('several_matches');
    expect(reasonOfLookup({ logins: [ex] }, null)).toBeNull();
    expect(reasonOfLookup({ logins: [] }, 0)).toBe('no_logins_open_to_agents');
    expect(reasonOfLookup({ logins: [] }, 3)).toBe('no_match_for_origin');
    // A provider that cannot count (the Vault): no match, never a guess that nothing is open.
    expect(reasonOfLookup({ logins: [] }, null)).toBe('no_match_for_origin');
    expect(reasonOfLookup({ logins: [site] }, 0)).toBe('no_match_for_origin');
    expect(nearMatchOf([site])).toBe(site);
    expect(nearMatchOf([site, site])).toBeNull();
    expect(nearMatchOf([site, ex])).toBeNull();
    expect(reasonLine('no_match_for_origin')).toBe('\nreason: no_match_for_origin');
    expect(reasonLine(null)).toBe('');
  });

  it('the card line for each reason, with a fix where there is one', () => {
    const lines = Object.fromEntries(SIGN_IN_REASONS.map((code) => [code, whyText({ code, site: 'signin.att.com', provider: 'vault' })]));
    expect(lines).toEqual({
      provider_not_connected: 'Your Vault connection needs to be connected again, so no saved login could be looked up.',
      provider_unavailable: 'Your Vault could not be reached, so no saved login could be looked up.',
      no_logins_open_to_agents: 'None of your logins in Vault is open to the agent.',
      no_match_for_origin: 'No saved login matches signin.att.com: none in Vault is saved for this address and open to the agent.',
      several_matches: 'Several saved logins match signin.att.com: choose one, or sign in here.',
      kill_switch_off: "Saved logins are switched off for this Hexactra (the administrator's switch), so none can be used.",
    });
    // The owner's case: a login saved for another address of the site.
    expect(whyText({ code: 'no_match_for_origin', site: 'signin.att.com', provider: 'vault', near: [{ name: 'AT&T', savedFor: ['www.att.com'] }] })).toBe(
      "No saved login matches signin.att.com. You have 'AT&T' saved for www.att.com: saved logins are used only on the exact address.",
    );
    expect(whyText({ code: 'no_logins_open_to_agents', site: null, provider: 'builtin' })).toBe('None of your logins in your built-in store is open to the agent.');
    expect(whyFix('provider_not_connected', 'vault', null)).toEqual({ label: 'Connect in Settings → Saved logins', href: '/settings/secrets' });
    expect(whyFix('no_match_for_origin', 'vault', 'https://vault.example.test')).toEqual({ label: 'Open Vault', href: 'https://vault.example.test' });
    expect(whyFix('no_match_for_origin', 'builtin', null)).toEqual({ label: 'My saved logins', href: '/settings/secrets' });
    expect(whyFix('provider_unavailable', 'vault', null)).toBeNull();
  });

  it('why no save is offered, in one line with the fix; the built-in store is named when the Vault cannot save', () => {
    for (const code of SAVE_UNAVAILABLE_REASONS) expect(saveUnavailableOf(code).text.length).toBeGreaterThan(10);
    expect(saveUnavailableOf('vault_no_write_scope')).toEqual({ code: 'vault_no_write_scope', text: "Your Vault connection can't save logins: reconnect Vault and allow saving.", fix: { label: 'Reconnect Vault', href: '/settings/secrets' } });
    expect(saveUnavailableOf('vault_no_write_scope', { storeEnabled: true }).text).toBe("Your Vault connection can't save logins: reconnect Vault and allow saving, or choose the built-in store.");
    expect(saveUnavailableOf('vault_no_save_feature', { storeEnabled: true }).text).toBe("Your Vault can't save logins yet (it needs agent contract 1.3): update Vault, or choose the built-in store.");
  });
});

/** A question port over fakes: the owner's provider, this run's lookup, and the page the browser reported. */
function port(opts: { provider: 'vault' | 'builtin'; state?: string; lookup?: SavedLoginsMemory['lookup']; failed?: string; saveLoginOn?: boolean; saveWhy?: string | null; offer?: boolean; pageUrl?: string; canAdd?: boolean; storeEnabled?: boolean }) {
  const mirrored: Record<string, unknown>[] = [];
  const memory = { savedLogins: { refs: {}, lookup: opts.lookup ?? null, lookupFailed: opts.failed ?? null } };
  const c = {
    d: {
      secrets: {
        activeProvider: async () => opts.provider,
        providerAddress: async () => 'https://vault.example.test',
        canAddOrigin: async () => opts.canAdd ?? opts.provider === 'builtin',
        offerWhyNot: async () => 'never_for_site',
        storeEnabled: async () => opts.storeEnabled ?? false,
        saveOfferFor: async () => (opts.offer ? { site: 'signin.att.com', provider: opts.provider } : null),
        hasProvider: async () => true,
      },
      questions: {
        resolveTimeoutMs: async () => 60_000,
        mirrorHandoff: async (_o: unknown, spec: Record<string, unknown>) => {
          mirrored.push(spec);
          return { id: 'q-1' };
        },
      },
      log: { warn: () => undefined },
    },
    userId: 'u-1',
    runId: 'r-1',
    run: {},
    session: { openHandoff: async () => ({ id: 'h-1', expiresAt: new Date(), viewerUrl: null, pageTitle: null, pageUrl: opts.pageUrl ?? PAGE }) },
    sessionId: () => 's-1',
    memory,
    saveLoginOn: opts.saveLoginOn ?? false,
    savedLoginsState: opts.state ?? 'registered',
    saveLoginWhy: opts.saveWhy ?? (opts.saveLoginOn ? null : 'vault_no_write_scope'),
  } as unknown as QuestionContext;
  return { c, p: questionPort(c), mirrored };
}
const ask = (input: string) => ({ kind: 'login', input, prompt: "I couldn't find a saved AT&T login.", options: null, constraints: null, confirmLabel: null, denyLabel: null, risk: null, rememberLabel: null, timeoutMs: 60_000 }) as never;
const lookupWith = (items: ReturnType<typeof item>[]) => {
  const l = lookupOf({ refs: {} }, { origin: 'https://signin.att.com', provider: 'vault', items: items as never });
  l.reason = reasonOfLookup(l, null);
  return l;
};

describe('the sign-in card (question port)', () => {
  it("the owner's case: a Vault that cannot save, and the AT&T login saved for www.att.com only", async () => {
    const { p, mirrored } = port({ provider: 'vault', lookup: lookupWith([item('v-1', 'AT&T', 'site', ['https://www.att.com'])]) });
    await p.open(ask('credentials'));
    const signIn = mirrored[0]!.signIn as QuestionSignIn;
    expect(signIn.why).toEqual({
      code: 'no_match_for_origin',
      text: "No saved login matches signin.att.com. You have 'AT&T' saved for www.att.com: saved logins are used only on the exact address.",
      fix: { label: 'Open Vault', href: 'https://vault.example.test' },
    });
    // A Vault's login is changed in Vault: no one-click here.
    expect(signIn.nearMatch).toBeNull();
    expect(signIn.saveUnavailable).toEqual({ code: 'vault_no_write_scope', text: "Your Vault connection can't save logins: reconnect Vault and allow saving.", fix: { label: 'Reconnect Vault', href: '/settings/secrets' } });
    expect(mirrored[0]!.saveOffer).toBeUndefined();
  });

  it('the built-in store: the near match is offered for one tick, with the page\'s exact origin; the provider id never reaches the card', async () => {
    const { p, mirrored } = port({ provider: 'builtin', saveLoginOn: true, offer: true, lookup: lookupWith([item('b-1', 'AT&T', 'site', ['https://www.att.com'])]) });
    await p.open(ask('credentials'));
    const signIn = mirrored[0]!.signIn as QuestionSignIn;
    expect(signIn.nearMatch).toEqual({ itemId: 'b-1', name: 'AT&T', savedFor: 'www.att.com', site: 'signin.att.com', origin: 'https://signin.att.com' });
    expect(signIn.saveUnavailable).toBeNull();
    expect(mirrored[0]!.saveOffer).toEqual({ site: 'signin.att.com', provider: 'builtin' });
    const view = signInViewOf({ input: 'credentials', proposal: { signIn } });
    expect(view!.nearMatch).toEqual({ name: 'AT&T', savedFor: 'www.att.com', site: 'signin.att.com', origin: 'https://signin.att.com' });
    expect(JSON.stringify(view)).not.toContain('b-1');
  });

  it('no near match with two logins of the site, or on a page that is not https', async () => {
    for (const [lookup, pageUrl] of [
      [lookupWith([item('b-1', 'AT&T', 'site', ['https://www.att.com']), item('b-2', 'AT&T 2', 'site', ['https://m.att.com'])]), PAGE],
      [lookupWith([item('b-1', 'AT&T', 'site', ['https://www.att.com'])]), 'http://signin.att.com/'],
    ] as const) {
      const { p, mirrored } = port({ provider: 'builtin', saveLoginOn: true, lookup: lookup as never, pageUrl });
      await p.open(ask('credentials'));
      expect((mirrored[0]!.signIn as QuestionSignIn).nearMatch).toBeNull();
    }
  });

  it('the reason follows the registration and a failed lookup; a lookup of another page says nothing', async () => {
    const cases: [Parameters<typeof port>[0], string | null][] = [
      [{ provider: 'vault', state: 'needs_reconnect' }, 'provider_not_connected'],
      [{ provider: 'vault', state: 'not_enabled' }, 'kill_switch_off'],
      [{ provider: 'vault', state: 'unavailable' }, 'provider_unavailable'],
      [{ provider: 'vault', failed: 'provider_unavailable' }, 'provider_unavailable'],
      [{ provider: 'vault', lookup: lookupWith([item('v-1', 'A', 'exact', ['https://signin.att.com']), item('v-2', 'B', 'exact', ['https://signin.att.com'])]) }, 'several_matches'],
      [{ provider: 'vault', lookup: lookupWith([]), pageUrl: 'https://www.att.com/' }, null],
    ];
    for (const [o, code] of cases) {
      const { p, mirrored } = port(o);
      await p.open(ask('credentials'));
      expect([o, (mirrored[0]!.signIn as QuestionSignIn | undefined)?.why?.code ?? null]).toEqual([o, code]);
    }
  });

  it('the save line: "Never for this site" when the provider can save but the card does not offer it; nothing for other questions', async () => {
    const { c } = port({ provider: 'builtin', saveLoginOn: true, lookup: lookupWith([item('b-1', 'AT&T', 'exact', ['https://signin.att.com'])]) });
    const facts = await signInFacts(c, PAGE, false);
    expect(facts).toEqual({ why: null, nearMatch: null, saveUnavailable: expect.objectContaining({ code: 'never_for_site' }) });
    expect(await signInFacts(c, PAGE, true)).toBeNull();
    const { p, mirrored } = port({ provider: 'vault' });
    await p.open(ask('secret'));
    expect(mirrored[0]!.signIn).toBeUndefined();
  });

  it('a signIn block in a request is dropped by the parser', () => {
    const parsed = questionSpecSchema.parse({ kind: 'login', input: 'credentials', prompt: 'x', signIn: { why: null, saveUnavailable: null, nearMatch: { itemId: 'x', name: 'x', savedFor: 'a', site: 'b', origin: 'https://b' } } });
    expect((parsed as unknown as Record<string, unknown>).signIn).toBeUndefined();
  });
});

describe('the near-match answer: the owner\'s tick only', () => {
  const near: QuestionSignIn = { why: null, saveUnavailable: null, nearMatch: { itemId: 'b-1', name: 'AT&T', savedFor: 'www.att.com', site: 'signin.att.com', origin: 'https://signin.att.com' } };
  const q = { input: 'credentials' as const, options: null, constraints: null, rememberLabel: null, saveOffer: null };

  it('is accepted alone on a card that offered it, and records no value', () => {
    const a = validateAnswer({ ...q, signIn: near }, { outcome: 'completed', useNearMatch: true });
    expect(a).toEqual({ outcome: 'completed', nearMatch: true });
    const r = toResponse('credentials', a, { channel: 'web', answeredAt: new Date(0) });
    expect(r.value).toBeUndefined();
  });

  it('is refused on a card without a near match, with a username or a password, or as a decline', () => {
    expect(() => validateAnswer({ ...q, signIn: null }, { outcome: 'completed', useNearMatch: true })).toThrow('offered no saved login');
    expect(() => validateAnswer({ ...q, signIn: { ...near, nearMatch: null } }, { outcome: 'completed', useNearMatch: true })).toThrow('offered no saved login');
    expect(() => validateAnswer({ ...q, signIn: near }, { outcome: 'completed', useNearMatch: true, value: 'o', secret: 'x' })).toThrow('sent alone');
    expect(() => validateAnswer({ ...q, signIn: near }, { outcome: 'cancelled', useNearMatch: true })).toThrow('not a decline');
    expect(() => validateAnswer({ ...q, input: 'secret', signIn: near } as never, { outcome: 'completed', useNearMatch: true })).toThrow('offered no saved login');
  });

  it('the trace step names the login, never a value', () => {
    expect(answerSummary({ kind: 'login', input: 'credentials', completed: true, outcome: 'completed', nearMatch: 'AT&T' })).toBe("The owner allowed the saved login 'AT&T' on this address");
  });

  it('the lookup keeps the hosts a login is saved for (for the card), never shown to the model', () => {
    const l = lookupOf({ refs: {} }, { origin: 'https://signin.att.com', provider: 'vault', items: [item('v-1', 'AT&T', 'site', ['https://www.att.com', 'https://m.att.com:8443'])] as never });
    expect(l.logins[0]!.savedFor).toEqual(['www.att.com', 'm.att.com:8443']);
  });
});
