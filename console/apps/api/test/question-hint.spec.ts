// The saved-logins hint on a handoff card (E58.9, #1223): the run's task has "Use my saved logins" off while the owner keeps saved logins
// the agent could use. A login handoff (or any handoff of a goal that says "saved login") then carries `{ kind: 'saved_logins_off', taskId }`;
// the card links to the task's setting. Server facts only; a hint sent in a request is dropped.
import { questionHintOf, questionSpecSchema } from '../src/questions/questions.contract';
import { questionPort, type QuestionContext } from '../src/runner/host/question-port';

function port(opts: { off: { taskId: string; goal: string } | null; provider: boolean }) {
  const mirrored: Record<string, unknown>[] = [];
  const c = {
    d: {
      secrets: { hasProvider: async () => opts.provider },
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
    session: { openHandoff: async () => ({ id: 'h-1', expiresAt: new Date(), viewerUrl: null, pageTitle: null, pageUrl: null }) },
    sessionId: () => 's-1',
    memory: {},
    saveLoginOn: false,
    savedLoginsOff: opts.off,
  } as unknown as QuestionContext;
  return { p: questionPort(c), mirrored };
}

const ask = (kind: string, input: string) => ({ kind, input, prompt: 'Sign in to the site.', options: null, constraints: null, confirmLabel: null, denyLabel: null, risk: null, rememberLabel: null, timeoutMs: 60_000 }) as never;
const TASK = '7b1c2f4e-0000-4000-8000-000000000001';

describe('the saved-logins hint (E58.9)', () => {
  it('a login handoff of a task with saved logins off, while the owner keeps saved logins, carries the hint', async () => {
    const { p, mirrored } = port({ off: { taskId: TASK, goal: 'Download my bill' }, provider: true });
    await p.open(ask('login', 'credentials'));
    expect(mirrored[0]!.hint).toEqual({ kind: 'saved_logins_off', taskId: TASK });
  });

  it('a goal that says "saved login" carries it on any handoff, a takeover too', async () => {
    const { p, mirrored } = port({ off: { taskId: TASK, goal: 'Sign in with my saved login and download the bill' }, provider: true });
    await p.open(ask('other', 'takeover'));
    expect(mirrored[0]!.hint).toEqual({ kind: 'saved_logins_off', taskId: TASK });
  });

  it('none when the task has saved logins on, when the owner keeps none, or for a question that is not about signing in', async () => {
    for (const [o, q] of [
      [{ off: null, provider: true }, ask('login', 'credentials')],
      [{ off: { taskId: TASK, goal: 'x' }, provider: false }, ask('login', 'credentials')],
      [{ off: { taskId: TASK, goal: 'Pick a seat' }, provider: true }, ask('other', 'choice')],
    ] as const) {
      const { p, mirrored } = port(o as never);
      await p.open(q);
      expect(mirrored[0]!.hint).toBeUndefined();
    }
  });

  it('a hint in a request is dropped by the parser, and a stored one is read back strictly', () => {
    const parsed = questionSpecSchema.parse({ kind: 'login', input: 'credentials', prompt: 'x', hint: { kind: 'saved_logins_off', taskId: TASK } });
    expect((parsed as unknown as Record<string, unknown>).hint).toBeUndefined();
    expect(questionHintOf({ kind: 'saved_logins_off', taskId: TASK })).toEqual({ kind: 'saved_logins_off', taskId: TASK });
    expect(questionHintOf({ kind: 'other', taskId: TASK })).toBeNull();
    expect(questionHintOf({ kind: 'saved_logins_off', taskId: '../../admin' })).toBeNull();
    expect(questionHintOf(null)).toBeNull();
  });
});
