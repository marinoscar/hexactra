// E58.24 (#1270): a typed sign-in is saved by default, on the server. The owner's state of run e3b31969: the built-in store by default (no
// choice made, no Vault), no saved login for the site, a sign-in on an https page. Wired as production wires it (test/support/sign-in-world.ts):
// the real policy, RunSecretsService, SaveLoginService, question broker, runner and built-in store; only the fabric and the model are fakes.
//
// What this proves: answered with no `saveLogin` field at all (the REST API, the CLI, any client that shows no box), the login is saved to
// the built-in store for the exact origin the browser reported, and a step says so; a second card for the same site and username updates it;
// an explicit untick saves nothing and says so; a card that cannot save (a page that is not https) says why. Every typed sign-in gets a step.
import './support/secrets-store-env';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { askedToSignIn, deploymentSwitch, stopJobWorker, login, MARRIOTT_ORIGIN, saveSteps, signInWorld, typedAndFinished, type SignInWorld } from './support/sign-in-world';

let app: NestFastifyApplication;
const stamp = `${Date.now()}`;
const PASSWORD = `CANARY-signin-${stamp}-e58-24`;

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  await stopJobWorker(app);
  await deploymentSwitch(app, stamp, true);
});
afterAll(async () => {
  if (app) await deploymentSwitch(app, stamp, false);
  await app?.close();
});

/** `POST /api/questions/:id/answer`, as the REST API, the CLI or the web app sends it (`channel` in the body). */
async function answerOverApi(token: string, questionId: string, body: Record<string, unknown>) {
  const r = await app.inject({ method: 'POST', url: `/api/questions/${questionId}/answer`, headers: { authorization: `Bearer ${token}` }, payload: body });
  expect({ status: r.statusCode, body: r.statusCode === 200 ? '' : r.body }).toEqual({ status: 200, body: '' });
}

describe('a typed sign-in is saved by default, on the server (E58.24)', () => {
  let w: SignInWorld;
  beforeEach(() => {
    w = signInWorld(app);
  });

  it('the card offers the ticked box (saveOffer) for the owner state of run e3b31969, and says nothing about not saving', async () => {
    const o = await login(app, `signin-card-${stamp}@example.test`);
    const { q } = await askedToSignIn(w, o.userId, 'card');
    const view = await app.inject({ method: 'GET', url: `/api/questions/${q.id}`, headers: { authorization: `Bearer ${o.token}` } });
    const data = view.json<{ data: { saveOffer: unknown; signIn: { saveUnavailable: unknown } | null } }>().data;
    expect(data.saveOffer).toEqual({ site: 'www.marriott.com', provider: 'builtin' });
    expect(data.signIn?.saveUnavailable ?? null).toBeNull();
    // The fabric keeps the typed password for the save.
    expect([...w.fabric.handoffs.values()][0]).toMatchObject({ input: 'credentials', offerSave: true });
  });

  it('answered over POST /api/questions/:id/answer with no saveLogin field: saved to the built-in store for the exact origin, with a step; a second card updates it', async () => {
    const o = await login(app, `signin-api-${stamp}@example.test`);
    const username = `owner-api-${stamp}@example.test`;
    const first = await askedToSignIn(w, o.userId, 'api-1');
    await answerOverApi(o.token, first.q.id, { outcome: 'completed', value: username, secret: PASSWORD, channel: 'api' });
    expect(await typedAndFinished(w, first.run.id, o.userId, username)).toBe('succeeded');
    expect(await saveSteps(w, first.run.id)).toEqual([['save_sign_in', true, 'Saved the sign-in for www.marriott.com to the built-in store']]);
    expect(await w.storedLogins(o.userId)).toEqual([expect.objectContaining({ username, matchKind: 'exact', origins: expect.arrayContaining([MARRIOTT_ORIGIN]) })]);

    // The next card for the same site and username updates that login (a new version of its password), never a second one.
    const second = await askedToSignIn(w, o.userId, 'api-2');
    await answerOverApi(o.token, second.q.id, { outcome: 'completed', value: username, secret: `${PASSWORD}-2` });
    expect(await typedAndFinished(w, second.run.id, o.userId, username)).toBe('succeeded');
    expect(await saveSteps(w, second.run.id)).toEqual([['save_sign_in', true, 'Updated the saved sign-in for www.marriott.com']]);
    expect(await w.storedLogins(o.userId)).toHaveLength(1);
  });

  it('answered on the CLI (no box there): saved', async () => {
    const o = await login(app, `signin-cli-${stamp}@example.test`);
    const username = `owner-cli-${stamp}@example.test`;
    const { run } = await askedToSignIn(w, o.userId, 'cli');
    await w.questions.answerRun({ id: o.userId }, run.id, { outcome: 'completed', value: username, secret: PASSWORD }, { channel: 'cli' });
    expect(await typedAndFinished(w, run.id, o.userId, username)).toBe('succeeded');
    expect(await saveSteps(w, run.id)).toEqual([['save_sign_in', true, 'Saved the sign-in for www.marriott.com to the built-in store']]);
    expect(await w.storedLogins(o.userId)).toEqual([expect.objectContaining({ username })]);
  });

  it('a card stored without saveOffer (a flag lost on the way) still saves', async () => {
    const o = await login(app, `signin-lost-${stamp}@example.test`);
    const username = `owner-lost-${stamp}@example.test`;
    const { run, q } = await askedToSignIn(w, o.userId, 'lost');
    await w.prisma.question.update({ where: { id: q.id }, data: { proposal: { signIn: { why: null, saveUnavailable: null, nearMatch: null } } } });
    await w.questions.answer({ id: o.userId }, q.id, { outcome: 'completed', value: username, secret: PASSWORD }, { channel: 'web' });
    expect(await typedAndFinished(w, run.id, o.userId, username)).toBe('succeeded');
    expect(await saveSteps(w, run.id)).toEqual([['save_sign_in', true, 'Saved the sign-in for www.marriott.com to the built-in store']]);
  });

  it('unticked on the card (saveLogin: false): nothing is saved, and a step says so', async () => {
    const o = await login(app, `signin-untick-${stamp}@example.test`);
    const username = `owner-untick-${stamp}@example.test`;
    const { run, q } = await askedToSignIn(w, o.userId, 'untick');
    await answerOverApi(o.token, q.id, { outcome: 'completed', value: username, secret: PASSWORD, saveLogin: false, channel: 'web' });
    expect(await typedAndFinished(w, run.id, o.userId, username)).toBe('succeeded');
    expect(await saveSteps(w, run.id)).toEqual([['save_sign_in', true, 'Not saved: you unticked Save']]);
    expect(await w.storedLogins(o.userId).catch(() => [])).toEqual([]);
    expect(w.fabric.saves).toEqual([]);
  });

  it('a sign-in page that is not https: not saved, and the step says why', async () => {
    const o = await login(app, `signin-http-${stamp}@example.test`);
    const username = `owner-http-${stamp}@example.test`;
    w.fabric.page.url = 'http://www.marriott.com/loyalty/earn.mi';
    const { run, q } = await askedToSignIn(w, o.userId, 'http');
    await w.questions.answer({ id: o.userId }, q.id, { outcome: 'completed', value: username, secret: PASSWORD }, { channel: 'web' });
    expect(await typedAndFinished(w, run.id, o.userId, username)).toBe('succeeded');
    expect(await saveSteps(w, run.id)).toEqual([['save_sign_in', false, 'Not saved: the sign-in page is not an https address']]);
    expect(w.fabric.saves).toEqual([]);
  });
});
