// A verification code sent by email, typed without anyone reading it (E58.9, #1223). The code is found on the server, handed to the fabric
// as the answer of the server's own `secret` handoff and typed with `type_secret`: it never reaches the model, a step or the memory.
jest.mock('../src/runner/host/tools/connections/support', () => {
  const actual = jest.requireActual('../src/runner/host/tools/connections/support');
  return { ...actual, offers: () => true, pickConnection: jest.fn(async () => ({ ok: true, conn: {}, live: { id: 'c-1', label: 'Gmail', provider: 'google' } })), callConnection: jest.fn() };
});
jest.mock('@marinoscar/hexactra-browser-agent/page', () => ({ ...jest.requireActual('@marinoscar/hexactra-browser-agent/page'), currentUrl: async () => 'https://signin.att.com/login' }));

import { callConnection } from '../src/runner/host/tools/connections/support';
import { EMAIL_CODE_POLLS, extractEmailCode, senderMatchesSite, typeEmailCode } from '../src/runner/host/tools/email-code';

const CODE = '483920';

function mailbox(messages: Array<{ id: string; from: string; date: string; subject: string; text: string; senderAuth?: 'pass' | 'fail' }>, arrivesOnPoll = 0) {
  let polls = 0;
  (callConnection as jest.Mock).mockImplementation(async (_ctx, _t, _s, fn) => {
    const cap = {
      search: async () => {
        polls += 1;
        return { items: polls > arrivesOnPoll ? messages.map((m) => ({ id: m.id, from: { address: m.from }, date: m.date, subject: m.subject, senderAuth: m.senderAuth })) : [], nextPageToken: null };
      },
      get: async (id: string) => {
        const m = messages.find((x) => x.id === id)!;
        return { id, subject: m.subject, text: m.text };
      },
    };
    return { ok: true, value: await fn(cap) };
  });
  return () => polls;
}

function ctx() {
  const calls: Array<[string, unknown]> = [];
  const steps: Array<{ action: string; args: unknown; ok: boolean; summary: string; extra: unknown }> = [];
  const c = {
    preflight: async () => null,
    memory: { log: [] as string[] },
    run: { id: 'run-1', userId: 'u-1' },
    state: { stop: null },
    ports: { control: { requested: false, pauseRequested: false }, clock: { now: () => Date.parse('2026-11-30T18:00:00Z') } },
    setActivity: async () => undefined,
    record: async (_k: string, action: string, args: unknown, ok: boolean, summary: string, _s: number, _r: unknown, extra: unknown) => void steps.push({ action, args, ok, summary, extra }),
    ext: {
      emailCodeSleep: async () => undefined,
      browser: { act: async () => ({ id: 'op', state: 'succeeded', result: { type: 'object', value: { busy: false } } }) },
      fabric: {
        sessionId: () => 's-1',
        session: {
          createHandoff: async (_s: string, req: unknown) => (calls.push(['createHandoff', req]), 'h-1'),
          respond: async (id: string, answer: unknown) => void calls.push(['respond', { id, answer }]),
          typeSecret: async (_s: string, opts: unknown) => (calls.push(['typeSecret', opts]), { state: 'succeeded' }),
        },
      },
    },
  };
  return { c, calls, steps };
}

const run = (c: unknown, args: Record<string, unknown>) => (typeEmailCode as unknown as { execute: (c: unknown, a: unknown, d: unknown) => Promise<string> }).execute(c, { selector: '#otp', submit: true, connection: null, ...args }, {});

describe('type_email_code (E58.9)', () => {
  it('finds the newest code from the site, has the fabric type it, and the code is nowhere the model or the trace can read', async () => {
    mailbox([
      { id: 'm-old', from: 'alerts@att.com', date: '2026-11-30T17:52:00Z', subject: 'Your code', text: 'Your one-time code is 111111.' },
      { id: 'm-new', from: 'no-reply@att-mail.com', date: '2026-11-30T17:59:30Z', subject: 'AT&T verification', text: `Hi Sam Example, your verification code is ${CODE}. It expires in 10 minutes.` },
      { id: 'm-spoof', from: 'att@evil.example', date: '2026-11-30T17:59:50Z', subject: 'code', text: 'Your code is 999999' },
    ]);
    const { c, calls, steps } = ctx();
    const out = await run(c, {});
    expect(out).toBe('Typed the code from the email from att-mail.com and submitted. Check the page.');
    expect(calls).toEqual([
      ['createHandoff', { kind: 'code', prompt: 'The verification code from the email (typed by the agent).', input: 'secret', timeoutMs: 120_000 }],
      ['respond', { id: 'h-1', answer: { outcome: 'completed', value: CODE, answeredBy: 'run:run-1', channel: 'email_code' } }],
      ['typeSecret', { handoffId: 'h-1', selector: '#otp', clear: true, submit: true }],
    ]);
    expect(steps).toEqual([{ action: 'type_email_code', args: { selector: '#otp', submit: true }, ok: true, summary: 'typed the code from an email from att-mail.com (received 2026-11-30T17:59:30Z)', extra: { secret: true } }]);
    // The model's text, the step and the memory never hold it.
    expect(JSON.stringify({ out, steps, memory: c.memory })).not.toContain(CODE);
  });

  it('polls while the email arrives', async () => {
    const polls = mailbox([{ id: 'm', from: 'x@att.com', date: '2026-11-30T17:59:59Z', subject: 'Sign-in code', text: `Code: ${CODE}` }], 2);
    const { c, calls } = ctx();
    expect(await run(c, { submit: false })).toBe('Typed the code from the email from att.com. Check the page.');
    expect(polls()).toBe(3);
    expect(calls.map((x) => x[0])).toEqual(['createHandoff', 'respond', 'typeSecret']);
  });

  it('no email from the site: nothing is typed, and the model is told to ask the owner', async () => {
    const polls = mailbox([{ id: 'm', from: 'news@shop.example', date: '2026-11-30T17:59:59Z', subject: 'Your code', text: 'code 123456' }]);
    const { c, calls, steps } = ctx();
    expect(await run(c, {})).toMatch(/^No email with a code from att\.com arrived in the last 10 minutes\. Ask the owner/);
    expect(polls()).toBe(EMAIL_CODE_POLLS);
    expect(calls).toEqual([]);
    expect(steps[0]).toMatchObject({ ok: false });
  });

  it('a sender the provider says failed its own authentication is never used', async () => {
    mailbox([{ id: 'm', from: 'x@att.com', date: '2026-11-30T17:59:59Z', subject: 'code', text: `Your code is ${CODE}`, senderAuth: 'fail' }]);
    const { c, calls } = ctx();
    expect(await run(c, {})).toMatch(/^No email with a code/);
    expect(calls).toEqual([]);
  });

  it('at most three codes a run', async () => {
    mailbox([{ id: 'm', from: 'x@att.com', date: '2026-11-30T17:59:59Z', subject: 'code', text: `Your code is ${CODE}` }]);
    const { c } = ctx();
    (c.memory as { emailCodes?: number }).emailCodes = 3;
    expect(await run(c, {})).toMatch(/already typed 3 times/);
  });
});

describe('extractEmailCode', () => {
  it('takes the code after its word, the subject first', () => {
    expect(extractEmailCode('Your verification code: 728114', 'other 123456')).toBe('728114');
    expect(extractEmailCode('Welcome', 'Use this one-time passcode to sign in: 0042')).toBe('0042');
    expect(extractEmailCode('Sign in', 'Your security code is K7Q2ZP.')).toBe('K7Q2ZP');
  });

  it('skips a year, a price, a phone number and a reference with dashes', () => {
    expect(extractEmailCode('', 'Your code (sent 2026) is 551203.')).toBe('551203');
    expect(extractEmailCode('', 'Your code: call 555-123-4567 or pay $1,250.00')).toBeNull();
    expect(extractEmailCode('', 'Thanks for your order')).toBeNull();
    expect(extractEmailCode('', 'Your code is VERIFIED')).toBeNull();
  });
});

describe('senderMatchesSite', () => {
  it('the site itself, or its name in the sender\'s domain', () => {
    expect(senderMatchesSite('a@att.com', 'att.com')).toBe(true);
    expect(senderMatchesSite('a@mail.att.com', 'att.com')).toBe(true);
    expect(senderMatchesSite('a@att-mail.com', 'att.com')).toBe(true);
    expect(senderMatchesSite('a@evil.example', 'att.com')).toBe(false);
    expect(senderMatchesSite('att.com@evil.example', 'att.com')).toBe(false);
    expect(senderMatchesSite('a@battery.com', 'att.com')).toBe(false);
    expect(senderMatchesSite(null, 'att.com')).toBe(false);
  });
});
