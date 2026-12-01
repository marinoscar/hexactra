// E58.23: the "Save this sign-in" offer on a sign-in card. Root cause of run 594e8ec7: the card's site was read from the browser AFTER the
// handoff opened, and the fabric refuses every action on a session while a handoff is pending (409 handoff_pending), `tabs` included. The
// read answered null, so the card had no `saveOffer` and the run offered a separate card at its end. The page is now read before.
import { questionPort, type QuestionContext } from '../src/runner/host/question-port';

function port(pageUrlFromFabric: string | null = null) {
  const mirrored: Record<string, unknown>[] = [];
  let pending = false;
  const offers: (string | null)[] = [];
  const c = {
    d: {
      secrets: {
        hasProvider: async () => true,
        saveOfferFor: async (_u: string, url: string | null) => {
          offers.push(url);
          return url?.startsWith('https://') ? { site: new URL(url).host, provider: 'builtin' as const } : null;
        },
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
    session: {
      openHandoff: async () => {
        pending = true;
        return { id: 'h-1', expiresAt: new Date(), viewerUrl: null, pageTitle: null, pageUrl: pageUrlFromFabric };
      },
    },
    sessionId: () => 's-1',
    memory: {},
    saveLoginOn: true,
    // As the fabric does: any action on the session, `tabs` too, is refused while a handoff is pending.
    currentUrl: async () => {
      if (pending) throw new Error('409 handoff_pending');
      return 'https://www.marriott.com/loyalty/earn.mi';
    },
  } as unknown as QuestionContext;
  return { p: questionPort(c), mirrored, offers, c };
}

const ask = (input: string) => ({ kind: 'login', input, prompt: 'Sign in to Marriott.', options: null, constraints: null, confirmLabel: null, denyLabel: null, risk: null, rememberLabel: null, timeoutMs: 60_000 }) as never;

describe('the save offer on a sign-in card (E58.23)', () => {
  it('a site with no saved login gets "Save this sign-in" although the fabric refuses actions while the handoff is pending', async () => {
    const { p, mirrored, offers } = port();
    await p.open(ask('credentials'));
    expect(offers).toEqual(['https://www.marriott.com/loyalty/earn.mi']);
    expect(mirrored[0]!.saveOffer).toEqual({ site: 'www.marriott.com', provider: 'builtin' });
  });

  it("the fabric's own page, when it reports one, still wins", async () => {
    const { p, mirrored } = port('https://login.example.com/signin');
    await p.open(ask('credentials'));
    expect(mirrored[0]!.saveOffer).toEqual({ site: 'login.example.com', provider: 'builtin' });
  });

  it('E58.24: an offer that could not be built (a failed read) while nothing says why not still shows the box for the https page', async () => {
    const { p, mirrored, c } = port();
    Object.assign(c.d.secrets as object, { saveOfferFor: async () => { throw new Error('read failed'); }, offerWhyNot: async () => null, activeProvider: async () => 'builtin' });
    await p.open(ask('credentials'));
    expect(mirrored[0]!.saveOffer).toEqual({ site: 'www.marriott.com', provider: 'builtin' });
  });

  it('a question that is not a sign-in reads no page', async () => {
    const { p, mirrored, offers } = port();
    await p.open(ask('confirm'));
    expect(offers).toEqual([]);
    expect(mirrored[0]!.saveOffer).toBeUndefined();
  });
});
