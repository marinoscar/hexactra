// Text-message sign-in codes through the Android app (E59.4, #1295) against a real database, with an in-memory fabric: the paired app's
// personal access token registers the phone; only that token lists the pending code questions (the site and when, nothing else) or answers
// one; an answer is bound to one pending code question of its owner, for the site the browser was on when the run asked, within 10 minutes,
// once; the code goes to the fabric (single use) and is never stored, returned or logged; the trace says the phone answered it from a text
// message of that site; the runner records the site only for an owner with a phone, from the browser, never from model text.
import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { QuestionsService } from '../src/questions/questions.service';
import { questionPort, type QuestionContext } from '../src/runner/host/question-port';
import { answerSummary } from '../src/runner/trace';

let app: NestFastifyApplication;
let prisma: PrismaService;
let questions: QuestionsService;
const stamp = `${Date.now()}`;
const CODE = '731942';
const logged: string[] = [];

/** The fabric, in memory: handoffs, and every call made. */
const calls: [string, string, Record<string, unknown> | undefined][] = [];
const handoffs = new Map<string, { id: string; status: string; input: string; kind: string; response?: Record<string, unknown> }>();
const fabric = {
  request: jest.fn(async (method: string, path: string, opts: { body?: Record<string, unknown> } = {}) => {
    calls.push([method, path, opts.body]);
    if (method === 'POST' && path.endsWith('/handoffs')) {
      const id = randomUUID();
      handoffs.set(id, { id, status: 'pending', input: String(opts.body!.input), kind: String(opts.body!.kind) });
      return { handoff: { ...handoffs.get(id), page: { title: 'AT&T' }, expires_at: new Date(Date.now() + 600_000).toISOString() } };
    }
    const id = path.split('/')[3]!;
    if (method === 'GET' && path.startsWith('/v1/handoffs/')) return handoffs.get(id);
    if (method === 'POST' && path.endsWith('/respond')) {
      const h = handoffs.get(id);
      if (h) {
        h.status = 'completed';
        h.response = { outcome: opts.body!.outcome, value_withheld: true, channel: opts.body!.channel, by: opts.body!.answered_by };
      }
      return {};
    }
    throw new Error(`unexpected ${method} ${path}`);
  }),
  config: async () => ({ url: 'http://fabric.example.test', token: 't' }),
};
const enqueued: { type: string; subjectId: string }[] = [];

beforeAll(async () => {
  for (const stream of [process.stdout, process.stderr]) {
    const orig = stream.write.bind(stream);
    jest.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      logged.push(String(chunk));
      return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as never);
  }
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  prisma = app.get(PrismaService);
  questions = app.get(QuestionsService, { strict: false });
  Object.assign(questions, { fabric, jobs: { enqueue: async (j: { type: string; subjectId: string }) => void enqueued.push(j) } });
});
afterAll(async () => {
  jest.restoreAllMocks();
  await app?.close();
});

interface Owner {
  token: string;
  userId: string;
}
async function login(name: string): Promise<Owner> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
const as = (token: string) => ({ authorization: `Bearer ${token}` });
async function call<T = unknown>(token: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) {
  const res = await app.inject({ method, url, headers: as(token), ...(payload ? { payload } : {}) });
  const body = res.body && String(res.headers['content-type']).includes('json') ? (res.json() as { data?: T; details?: { reason?: string } }) : {};
  return { status: res.statusCode, data: body.data as T, code: body.details?.reason ?? '', body: res.body };
}
/** A personal access token of `owner`, as the device flow gives the paired app. */
async function pat(owner: Owner): Promise<string> {
  const r = await call<{ token: string }>(owner.token, 'POST', '/api/pat', { name: `Phone ${randomUUID().slice(0, 6)}`, durationValue: 30, durationUnit: 'days' });
  expect(r.status).toBe(201);
  return r.data.token;
}
async function pairedPhone(owner: Owner): Promise<{ token: string; id: string }> {
  const token = await pat(owner);
  const r = await call<{ id: string }>(token, 'POST', '/api/phone-codes/devices', { label: 'Pixel 9' });
  expect(r.status).toBe(201);
  return { token, id: r.data.id };
}
/** A run waiting on a code question (a browser handoff), and the site the runner recorded for it. */
async function codeQuestion(owner: Owner, opts: { site?: string | null; input?: 'secret' | 'text'; kind?: string } = {}) {
  const hid = randomUUID();
  const input = opts.input ?? 'secret';
  handoffs.set(hid, { id: hid, status: 'pending', input, kind: opts.kind ?? 'code' });
  const run = await prisma.run.create({ data: { userId: owner.userId, goal: 'Pay my AT&T bill', status: 'waiting_human', handoffId: hid, sessionId: randomUUID() } as never });
  const q = await questions.mirrorHandoff({ id: owner.userId }, questions.parseSpec({ input, kind: opts.kind ?? 'code', prompt: 'The code AT&T texted you' }), { id: hid, viewerUrl: null, pageTitle: null, expiresAt: null }, { askedBy: `run:${run.id}`, runId: run.id, fabricSessionId: run.sessionId });
  const site = opts.site === undefined ? 'att.com' : opts.site;
  if (site) await questions.recordPhoneCodeAsk(owner.userId, q.id, site);
  return { q, run, hid };
}

describe('pairing a phone', () => {
  it('is the paired app\'s personal access token only; a browser session cannot register one or read the pending codes', async () => {
    const a = await login('phone-pair');
    const session = await call(a.token, 'POST', '/api/phone-codes/devices', { label: 'Pixel 9' });
    expect(session.status).toBe(403);
    expect(session.code).toBe('phone_token_required');
    expect(await questions.phoneCodesOn(a.userId)).toBe(false);

    const phone = await pairedPhone(a);
    expect(await questions.phoneCodesOn(a.userId)).toBe(true);
    // Idempotent for the same token.
    expect((await call<{ id: string }>(phone.token, 'POST', '/api/phone-codes/devices', { label: 'Pixel 9 Pro' })).data.id).toBe(phone.id);
    const listed = await call<{ id: string; label: string }[]>(a.token, 'GET', '/api/phone-codes/devices');
    expect(listed.data).toEqual([expect.objectContaining({ id: phone.id, label: 'Pixel 9 Pro' })]);
    expect(listed.body).not.toContain(phone.token);

    // Another token of the owner (a CLI token) is not the phone.
    const other = await pat(a);
    expect((await call(other, 'GET', '/api/phone-codes/pending')).code).toBe('phone_not_paired');
    expect((await call(a.token, 'GET', '/api/phone-codes/pending')).code).toBe('phone_not_paired');

    // Removed in the console (#1458): the phone reads and answers nothing any more, and its token is revoked.
    expect((await call(a.token, 'DELETE', `/api/phone-codes/devices/${phone.id}`)).status).toBe(204);
    expect((await call(phone.token, 'GET', '/api/phone-codes/pending')).status).toBe(401);
    expect(await questions.phoneCodesOn(a.userId)).toBe(false);
    // The owner's other tokens keep working.
    expect((await call(other, 'GET', '/api/phone-codes/devices')).status).toBe(200);
    // Removing it again is a 404, not a second revoke.
    expect((await call(a.token, 'DELETE', `/api/phone-codes/devices/${phone.id}`)).code).toBe('phone_not_found');
  });
});

describe('answering a code question from a text message', () => {
  it('lists only its owner\'s pending code questions, with the site and nothing else', async () => {
    const a = await login('phone-list');
    const b = await login('phone-list-other');
    const phone = await pairedPhone(a);
    const mine = await codeQuestion(a);
    await codeQuestion(b);
    // Not for the phone: no site recorded (the owner had no phone then), a code the model would read (text), a captcha.
    await codeQuestion(a, { site: null });
    expect(await questions.recordPhoneCodeAsk(a.userId, (await codeQuestion(a, { site: null, input: 'text' })).q.id, 'att.com')).toBe(false);
    expect(await questions.recordPhoneCodeAsk(a.userId, (await codeQuestion(a, { site: null, kind: 'captcha' })).q.id, 'att.com')).toBe(false);
    // Older than 10 minutes.
    const old = await codeQuestion(a);
    await prisma.phoneCodeAsk.update({ where: { questionId: old.q.id }, data: { createdAt: new Date(Date.now() - 11 * 60_000) } });

    const pending = await call<Record<string, unknown>[]>(phone.token, 'GET', '/api/phone-codes/pending');
    expect(pending.status).toBe(200);
    expect(pending.data).toEqual([{ questionId: mine.q.id, site: 'att.com', names: ['att.com', 'att'], askedAt: expect.any(String) }]);
    expect(pending.body).not.toContain('Pay my AT&T bill');
    expect(pending.body).not.toContain('texted you');
  });

  it('answers the question once, on the phone_sms channel; the fabric gets the code, nothing stores, returns or logs it', async () => {
    const a = await login('phone-answer');
    const phone = await pairedPhone(a);
    const { q, run, hid } = await codeQuestion(a);
    logged.length = 0;

    const wrongSite = await call(phone.token, 'POST', '/api/phone-codes/answers', { questionId: q.id, site: 'evil.example', code: CODE });
    expect([wrongSite.status, wrongSite.code]).toEqual([409, 'site_mismatch']);
    expect((await call(phone.token, 'POST', '/api/phone-codes/answers', { questionId: q.id, site: 'att.com', code: 'not a code!' })).status).toBe(400);

    const res = await call<{ questionId: string; site: string; answered: boolean }>(phone.token, 'POST', '/api/phone-codes/answers', { questionId: q.id, site: 'att.com', code: CODE });
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ questionId: q.id, site: 'att.com', answered: true });
    expect(res.body).not.toContain(CODE);
    expect(calls).toContainEqual(['POST', `/v1/handoffs/${hid}/respond`, { outcome: 'completed', value: CODE, channel: 'phone_sms.att.com', answered_by: `user:${a.userId}` }]);
    // The run waiting on it is resumed; the fabric types the code (type_secret), the model never reads it.
    expect(enqueued.filter((j) => j.subjectId === run.id)).toHaveLength(1);

    const row = await prisma.question.findUniqueOrThrow({ where: { id: q.id }, include: { phoneCodeAsk: true } });
    expect(row).toMatchObject({ status: 'answered', answeredChannel: 'phone_sms.att.com', response: expect.objectContaining({ valueWithheld: true, channel: 'phone_sms.att.com' }) });
    expect(row.phoneCodeAsk).toMatchObject({ site: 'att.com', deviceId: phone.id, answeredAt: expect.any(Date) });
    expect(JSON.stringify(row)).not.toContain(CODE);
    expect((await prisma.phoneCodeDevice.findUniqueOrThrow({ where: { id: phone.id } })).lastUsedAt).not.toBeNull();
    expect(logged.join('')).toContain(`question ${q.id}: answered from the owner's phone (a text message from att.com)`);
    expect(logged.join('')).not.toContain(CODE);

    // One code per question: a second one is refused, and the question is no longer listed.
    const again = await call(phone.token, 'POST', '/api/phone-codes/answers', { questionId: q.id, site: 'att.com', code: '111111' });
    expect([again.status, again.code]).toEqual([409, 'already_answered']);
    expect((await call<unknown[]>(phone.token, 'GET', '/api/phone-codes/pending')).data).toEqual([]);
    // The trace's answer step names the phone and the site, never the code.
    expect(answerSummary({ kind: 'code', input: 'secret', completed: true, outcome: 'completed', withheld: true, phoneSite: 'att.com' })).toBe('Answered by your phone (a text message from att.com)');
  });

  it('a hostile text cannot answer a question that was not asked for a phone, another owner\'s, or one past 10 minutes', async () => {
    const a = await login('phone-hostile');
    const b = await login('phone-hostile-other');
    const phone = await pairedPhone(a);
    const notForPhone = await codeQuestion(a, { site: null });
    const theirs = await codeQuestion(b);
    const late = await codeQuestion(a);
    await prisma.phoneCodeAsk.update({ where: { questionId: late.q.id }, data: { createdAt: new Date(Date.now() - 11 * 60_000) } });

    for (const id of [notForPhone.q.id, theirs.q.id, randomUUID()]) {
      const r = await call(phone.token, 'POST', '/api/phone-codes/answers', { questionId: id, site: 'att.com', code: CODE });
      expect([r.status, r.code]).toEqual([404, 'question_not_found']);
    }
    const r = await call(phone.token, 'POST', '/api/phone-codes/answers', { questionId: late.q.id, site: 'att.com', code: CODE });
    expect([r.status, r.code]).toEqual([410, 'phone_window_passed']);
    // The owner's own token that is not the phone cannot answer as the phone either.
    const cli = await pat(a);
    const fresh = await codeQuestion(a);
    expect((await call(cli, 'POST', '/api/phone-codes/answers', { questionId: fresh.q.id, site: 'att.com', code: CODE })).code).toBe('phone_not_paired');
    // Every one of them still waits for the owner, as before.
    const rows = await prisma.question.findMany({ where: { id: { in: [notForPhone.q.id, theirs.q.id, late.q.id, fresh.q.id] } } });
    expect(rows.map((x) => x.status)).toEqual(['pending', 'pending', 'pending', 'pending']);
    // The generic answer route never records an answer as the phone's.
    const viaApi = await call<{ response: { channel: string } }>(a.token, 'POST', `/api/questions/${fresh.q.id}/answer`, { value: CODE, channel: 'phone_sms.att.com' });
    expect(viaApi.data.response.channel).toBe('api');
  });
});

describe('the runner binds a code question to the site the browser is on', () => {
  function context(owner: Owner, url: string | null) {
    const currentUrl = jest.fn(async () => url);
    const openHandoff = jest.fn(async (_sid: string, req: { input: string; kind: string }) => {
      const id = randomUUID();
      handoffs.set(id, { id, status: 'pending', input: req.input, kind: req.kind });
      return { id, viewerUrl: null, pageTitle: 'AT&T', pageUrl: null, expiresAt: new Date(Date.now() + 600_000) };
    });
    const c = {
      d: { questions, log: { warn: () => undefined, log: () => undefined } },
      userId: owner.userId,
      runId: null as unknown as string,
      run: {},
      session: { openHandoff },
      sessionId: () => randomUUID(),
      memory: {},
      saveLoginOn: false,
      currentUrl,
    } as unknown as QuestionContext;
    return { c, currentUrl };
  }

  it('records the registrable domain for an owner with a phone, and reads nothing for an owner without one', async () => {
    const withPhone = await login('phone-port');
    await pairedPhone(withPhone);
    const run = await prisma.run.create({ data: { userId: withPhone.userId, goal: 'Sign in', status: 'running', sessionId: randomUUID() } as never });
    const { c, currentUrl } = context(withPhone, 'https://www.att.com/acctmgmt/signin?x=1');
    (c as { runId: string }).runId = run.id;
    const opened = await questionPort(c).open({ input: 'secret', kind: 'code', prompt: 'The code AT&T texted you' } as never);
    expect(currentUrl).toHaveBeenCalled();
    expect(await prisma.phoneCodeAsk.findUnique({ where: { questionId: opened.questionId! } })).toMatchObject({ site: 'att.com', userId: withPhone.userId });

    const without = await login('phone-port-none');
    const run2 = await prisma.run.create({ data: { userId: without.userId, goal: 'Sign in', status: 'running', sessionId: randomUUID() } as never });
    const second = context(without, 'https://www.att.com/');
    (second.c as { runId: string }).runId = run2.id;
    const opened2 = await questionPort(second.c).open({ input: 'secret', kind: 'code', prompt: 'Code' } as never);
    expect(second.currentUrl).not.toHaveBeenCalled();
    expect(await prisma.phoneCodeAsk.findUnique({ where: { questionId: opened2.questionId! } })).toBeNull();
  });
});
