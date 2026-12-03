// Site sign-in routines, replayed (E59.1, #1292), against a real database and the real runner: the owner's two sites as fake pages behind the
// fabric (the AT&T user ID page, then the password page whose "keep me signed in" opens the "Heads up" dialog over Sign in; the Marriott form
// with React ids that change between loads, the email method, the code from the owner's mailbox, skip and verify). Each routine is first
// learned from a clean run (the package's fixtures, modelled on the owner's exports), then a run that only navigates is signed in by the
// harness: no model call for the sign-in (the model navigates, then finishes). Without the routine the same sign-in costs the model one call
// per step. A page that does not match hands the run to the model with the step and the reason.
import './support/secrets-store-env';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { RecordedStep } from '@marinoscar/hexactra-kgraph/sign-in';

import { FabricClient } from '../src/fabric/fabric.client';
import { KgraphEnabledService } from '../src/kgraph/kgraph-enabled.service';
import { KgraphSignInRoutines } from '../src/kgraph/sign-in-routines.service';
import { createApp } from '../src/main';
import { RunSecretsService } from '../src/secrets/run-secrets.service';
import { connectionKit, scriptedModel, type Call, type Kit } from './support/connection-run-kit';
import { fakeSecretsFabric } from './support/fake-secrets-fabric';
import { deploymentSwitch } from './support/sign-in-world';

let app: NestFastifyApplication;
let kit: Kit;
const stamp = `${Date.now()}`;
const ATT_PW = `CANARY-att-${stamp}`;
const MAR_PW = `CANARY-mar-${stamp}`;
const CODE = '482915';

interface Fixture {
  site: string;
  login: string;
  steps: RecordedStep[];
}
const fixture = (name: string): Fixture => JSON.parse(readFileSync(join(__dirname, '../../../packages/hexactra-kgraph/test/fixtures/sign-in', name), 'utf8')) as Fixture;

type Session = { userId: string; token: string };
async function login(email: string, role: 'contributor' | 'admin' = 'contributor'): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { userId: me.json<{ data: { id: string } }>().data.id, token };
}
const call = (token: string, method: 'PATCH', url: string, payload: object) => app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${token}` }, payload });

let admin: Session;
beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  kit = connectionKit(app);
  admin = await login(`kg-replay-admin-${stamp}@example.test`, 'admin');
  expect((await call(admin.token, 'PATCH', '/system-settings', { kgraph: { enabled: true } })).statusCode).toBe(200);
  await deploymentSwitch(app, stamp, true);
});
afterAll(async () => {
  if (admin) await call(admin.token, 'PATCH', '/system-settings', { kgraph: { enabled: false } });
  if (app) await deploymentSwitch(app, stamp, false);
  await kit?.cleanup();
  await app?.close();
});

/** One page of a fake site: what is visible on it (selectors), and where a click or a submit goes. */
interface Page {
  url: string;
  title: string;
  shown: string[];
  /** Answers of the "dialog over Sign in" look on this page, oldest first (the last one repeats). */
  cover?: Array<{ covered: boolean; act?: 'confirm' | 'close' | null; title?: string }>;
  click?: Record<string, string>;
  /** Where Enter after typing into a field goes. */
  submit?: Record<string, string>;
  /** Runs when the page is shown (the site sends the code). */
  onShow?: () => void;
}

/**
 * A fake site behind the saved-logins fabric: navigation, the routine's page reads (counts of the visible matches of each candidate), clicks,
 * Enter after typing, and the emailed code typed from the server's own handoff. Everything else is the saved-logins fabric's.
 */
function siteFabric(pages: Record<string, Page>, start: (url: string) => string) {
  const inner = fakeSecretsFabric('about:blank');
  const visited: string[] = [];
  const actions: Record<string, unknown>[] = [];
  let at: Page | null = null;
  const show = (key: string) => {
    at = pages[key]!;
    inner.page.url = at.url;
    inner.page.fields = {};
    inner.page.cover = at.cover ? [...at.cover] : null;
    visited.push(key);
    at.onShow?.();
  };
  const ok = (result: unknown) => ({ id: 'op', state: 'succeeded', result });
  const request = jest.fn(async (method: string, path: string, opts: { body?: Record<string, unknown> } = {}) => {
    if (method === 'GET' && path === '/v1/hosts') return { hosts: [] };
    if (method === 'POST' && path.endsWith('/actions')) {
      const action = opts.body!.action as Record<string, unknown>;
      actions.push(action);
      const script = String(action.script ?? '');
      if (action.type === 'navigate') {
        show(start(String(action.url)));
        return ok({ url: at!.url, title: at!.title });
      }
      if (action.type === 'tabs') return ok({ tabs: [{ id: 1, active: true, url: at?.url ?? 'about:blank', title: at?.title ?? '' }] });
      if (action.type === 'evaluate' && script.startsWith('/* hexactra:routine-find */')) {
        const sels = JSON.parse(/const sels = (\[.*\]);/.exec(script)![1]!) as string[];
        return ok({ type: 'object', value: { counts: sels.map((s) => (at?.shown.includes(s) ? 1 : 0)) } });
      }
      if (action.type === 'click') {
        const to = at?.click?.[String(action.selector)];
        if (!at?.shown.includes(String(action.selector)) && action.selector !== '[data-hexactra-cover="1"]') return { id: 'op', state: 'failed', error: `no element matches ${String(action.selector)}` };
        if (action.selector === '[data-hexactra-cover="1"]') inner.page.cover = [{ covered: false }];
        if (to) show(to);
        return ok({ method: 'mouse', x: 10, y: 10 });
      }
      if (action.type === 'type_secret') {
        const h = inner.handoffs.get(String(action.handoff_id));
        if (!h || h.status !== 'completed') return { id: 'op', state: 'failed', error: 'secret_unavailable' };
        inner.page.fields[String(action.selector)] = String((h.response as { value?: string } | undefined)?.value ?? '');
        const to = action.submit === true ? at?.submit?.[String(action.selector)] : undefined;
        if (to) show(to);
        return ok({});
      }
      const out = (await inner.request(method, path, opts)) as { state?: string };
      if (action.type === 'type_from_provider' && out.state === 'succeeded' && action.submit === true) {
        const to = at?.submit?.[String(action.selector)];
        if (to) show(to);
      }
      return out;
    }
    return inner.request(method, path, opts);
  });
  const client = { request, config: async () => ({ url: 'http://f', token: 't' }), hosts: async () => [] };
  return { client: client as never, request, actions, inner, visited, fields: () => inner.page.fields };
}

const ATT_PAGES = (opts: { captcha?: boolean } = {}): Record<string, Page> => ({
  user: { url: 'https://signin.att.com/dynamic/iamLRR/LrrController', title: 'Login Screen', shown: ['#userID', 'input[type="email"]'], submit: { '#userID': opts.captcha ? 'captcha' : 'password' } },
  password: {
    url: 'https://signin.att.com/dynamic/iamLRR/LrrController?step=password',
    title: 'Login Screen',
    shown: ['#password', 'input[type="password"]', '#keepMeIn'],
    // "Keep me signed in" is ticked by the saved-login tool; AT&T's "Heads up" dialog then covers Sign in until "Got it" is pressed.
    cover: [{ covered: true, act: 'confirm', title: 'Heads up' }],
    submit: { '#password': 'billing' },
  },
  captcha: { url: 'https://signin.att.com/dynamic/iamLRR/LrrController?step=check', title: 'Security check', shown: ['#captcha'] },
  billing: { url: 'https://www.att.com/acctmgmt/billing/mybillingcenter', title: 'Billing', shown: ['#bill'] },
});

describe('a learned sign-in routine replayed by the harness (E59.1)', () => {
  /** An owner with the Knowledge Graph on, a saved login for `origin` (the fabric's provider) and, for Marriott, a mail account. */
  async function owner(label: string) {
    const o = await login(`kg-replay-${label}-${stamp}@example.test`);
    expect((await call(o.token, 'PATCH', '/user-settings', { kgraph: { enabled: true } })).statusCode).toBe(200);
    return o;
  }
  async function learn(o: Session, f: Fixture, origin: string) {
    const db = kit.prisma.forUser({ userId: o.userId });
    const task = await db.task.create({ data: { userId: o.userId, name: `Learn ${f.site} ${randomUUID()}`, goal: 'Sign in.', useSavedLogins: true } });
    const run = await db.run.create({ data: { userId: o.userId, taskId: task.id, goal: task.goal, status: 'succeeded', usedSavedLogins: [{ provider: 'test', itemName: f.login, origin, at: new Date().toISOString() }] } });
    for (const s of f.steps) await kit.prisma.runStep.create({ data: { runId: run.id, seq: s.seq, kind: s.kind, action: s.action, args: (s.args ?? undefined) as never, ok: s.ok, summary: s.summary ?? '' } });
    expect((await app.get(KgraphSignInRoutines).learnFromRun(o.userId, run.id)).outcome).toBe('learned');
  }
  async function runTask(o: Session, site: string, fabric: ReturnType<typeof siteFabric>, script: Call[][]) {
    const db = kit.prisma.forUser({ userId: o.userId });
    const task = await db.task.create({ data: { userId: o.userId, name: `Keep ${site} alive ${randomUUID()}`, goal: `Keep my ${site} account active.`, useSavedLogins: true, confirmRiskyActions: false } });
    const run = await db.run.create({ data: { userId: o.userId, taskId: task.id, goal: task.goal } });
    const model = scriptedModel(script);
    // The app's own FabricClient answers from the site too (the provider registration of the saved logins goes through it).
    Object.assign(app.get(FabricClient), { request: fabric.request, config: async () => ({ url: 'http://f', token: 't' }) });
    const runner = kit.runner(model, fabric as never);
    runner.secrets = app.get(RunSecretsService);
    runner.kgraph = app.get(KgraphEnabledService);
    runner.kgraphSignIn = app.get(KgraphSignInRoutines);
    runner.busySleep = async () => undefined;
    const status = await runner.advance(run.id, o.userId, null);
    const steps = await kit.prisma.runStep.findMany({ where: { runId: run.id }, orderBy: { seq: 'asc' } });
    const modelCalls = model.outputs.length;
    return { status, steps, model, modelCalls, runId: run.id };
  }
  const attItem = (o: Session) => ({ id: `att-${o.userId}`, name: 'AT&T', username: 'owner@example.test', password: ATT_PW, code: null, origins: ['https://signin.att.com'] });
  const signedInLine = (steps: { action: string | null; summary: string; ok: boolean }[]) => steps.filter((s) => s.action === 'sign_in_routine').map((s) => [s.ok, s.summary]);

  it('AT&T: the user ID, then the password under the "Heads up" dialog, with no model call for the sign-in; without the routine it took 3', async () => {
    const o = await owner('att');
    const nav: Call = ['navigate', { url: 'https://www.att.com/acctmgmt/billing/mybillingcenter' }];
    const finish: Call = ['finish', { success: true, result: 'Signed in; the bill page is open.' }];

    // Before: no routine. The model looks the login up and types it, one call per step.
    const before = siteFabric(ATT_PAGES(), () => 'user');
    before.inner.state.items = [attItem(o)];
    const b = await runTask(o, 'AT&T', before, [[nav], [['saved_logins', {}]], [['sign_in_with_saved_login', { ref: 'login-1', username_selector: '#userID', password_selector: null, submit: true }]], [['sign_in_with_saved_login', { ref: 'login-1', username_selector: null, password_selector: '#password', submit: true }]], [finish]]);
    expect(b.status).toBe('succeeded');
    expect(before.visited).toEqual(['user', 'password', 'billing']);

    // After: the routine learned from the owner's clean sign-in.
    await learn(o, fixture('att.steps.json'), 'https://signin.att.com');
    const after = siteFabric(ATT_PAGES(), () => 'user');
    after.inner.state.items = [attItem(o)];
    const a = await runTask(o, 'AT&T', after, [[nav], [finish]]);
    expect(a.status).toBe('succeeded');
    expect(after.visited).toEqual(['user', 'password', 'billing']);
    // The fabric typed the saved login into the page's own fields; the "Heads up" dialog was confirmed before Sign in was submitted.
    expect(after.inner.typed().map((c) => c.field)).toEqual(['username', 'password']);
    expect(after.actions.filter((x) => x.type === 'click').map((x) => x.selector)).toEqual(['[data-hexactra-cover="1"]']);
    expect(signedInLine(a.steps)).toEqual([[true, 'Signed in with the routine for att.com (no model calls)']]);
    // The navigation's turn ended on the sign-in page; the next model call already saw the signed-in log line.
    expect(a.model.outputs[0]).toMatch(/This is the sign-in page of att\.com/);
    expect(a.model.inputs[1]).toContain('Signed in with the routine for att.com (no model calls)');
    // Model calls spent on the sign-in: before 3 (lookup, username, password), after 0 (only the navigation and the finish remain).
    expect([b.modelCalls - 2, a.modelCalls - 2]).toEqual([3, 0]);
    console.log(`E59.1 replay AT&T: ${b.modelCalls - 2} model calls for the sign-in without the routine, ${a.modelCalls - 2} with it (${b.modelCalls} and ${a.modelCalls} in all)`);
    // No password or code in any step or model input.
    expect(JSON.stringify([a.steps, a.model.inputs, b.steps, b.model.inputs])).not.toContain(ATT_PW);
    const routine = await kit.prisma.kgSignInRoutine.findFirstOrThrow({ where: { userId: o.userId, site: 'att.com' } });
    expect([routine.replays, routine.misses, routine.state]).toEqual([1, 0, 'active']);
  });

  it('Marriott: new React ids, the email method, the code from the mailbox, skip and verify, with no model call for the sign-in; without it 6', async () => {
    const o = await owner('mar');
    const conn = await kit.connect(o.userId, 'Mail', ['mail_read']);
    const sendCode = () => void kit.fake.account(conn.id).addMessage({ from: 'no-reply@marriott.com', subject: 'Your Marriott Bonvoy verification code', text: `Your one-time verification code is ${CODE}. It expires in 10 minutes.`, date: new Date().toISOString() });
    const pages = (): Record<string, Page> => ({
      // This load's React ids (:rd:) are not the ones the routine was learned on (:r9:).
      form: { url: 'https://www.marriott.com/loyalty/earn.mi', title: 'Earn Marriott Bonvoy Points', shown: ['#\\:rd\\:-email', 'input[id$="-email"]', '#\\:rd\\:-password', 'input[id$="-password"]', 'input[type="password"]', 'button[data-testid="sign-in-btn-submit"]'], click: { 'button[data-testid="sign-in-btn-submit"]': 'method' } },
      method: { url: 'https://www.marriott.com/loyalty/earn.mi?verify=1', title: 'Verify', shown: ['#email', 'button[data-testid="send-code-btn"]'], click: { 'button[data-testid="send-code-btn"]': 'code' } },
      code: { url: 'https://www.marriott.com/loyalty/earn.mi?verify=2', title: 'Verify', shown: ['#\\:rg\\:', 'input[autocomplete="one-time-code"]', '#skip-verification', 'button[data-testid="verify-button"]'], click: { 'button[data-testid="verify-button"]': 'activity' }, onShow: sendCode },
      activity: { url: 'https://www.marriott.com/loyalty/myAccount/activity.mi', title: 'Activity', shown: ['#recent-activities'] },
    });
    const item = { id: `mar-${o.userId}`, name: 'www.marriott.com', username: 'owner@example.test', password: MAR_PW, code: null, origins: ['https://www.marriott.com'] };
    const nav: Call = ['navigate', { url: 'https://www.marriott.com/loyalty/myAccount/activity.mi' }];
    const finish: Call = ['finish', { success: true, result: 'Signed in; the activity is open.' }];

    const before = siteFabric(pages(), () => 'form');
    before.inner.state.items = [item];
    const b = await runTask(o, 'Marriott', before, [
      [nav],
      [['saved_logins', {}]],
      [['sign_in_with_saved_login', { ref: 'login-1', username_selector: '#\\:rd\\:-email', password_selector: '#\\:rd\\:-password', submit: false }]],
      [['click', { selector: 'button[data-testid="sign-in-btn-submit"]', reason: 'sign in' }]],
      [['click', { selector: 'button[data-testid="send-code-btn"]', reason: 'send the code' }]],
      [['type_email_code', { selector: '#\\:rg\\:', submit: false, connection: null }]],
      [['click', { selector: 'button[data-testid="verify-button"]', reason: 'verify' }]],
      [finish],
    ]);
    expect(b.status).toBe('succeeded');
    expect(before.visited).toEqual(['form', 'method', 'code', 'activity']);

    await learn(o, fixture('marriott.steps.json'), 'https://www.marriott.com');
    const after = siteFabric(pages(), () => 'form');
    after.inner.state.items = [item];
    const a = await runTask(o, 'Marriott', after, [[nav], [finish]]);
    expect(a.status).toBe('succeeded');
    expect(after.visited).toEqual(['form', 'method', 'code', 'activity']);
    expect(after.inner.typed().map((c) => c.field)).toEqual(['username', 'password']);
    expect(after.fields()).toEqual({});
    // The routine's clicks, each a real click through the run's own click tool; the optional "skip" was on the page and was clicked.
    expect(after.actions.filter((x) => x.type === 'click').map((x) => x.selector)).toEqual(['button[data-testid="sign-in-btn-submit"]', '#email', 'button[data-testid="send-code-btn"]', '#skip-verification', 'button[data-testid="verify-button"]']);
    const emailStep = a.steps.find((s) => s.action === 'type_email_code')!;
    expect([emailStep.ok, emailStep.summary]).toEqual([true, expect.stringMatching(/^typed the code from an email from marriott\.com/)]);
    expect(signedInLine(a.steps)).toEqual([[true, 'Signed in with the routine for marriott.com (no model calls)']]);
    expect([b.modelCalls - 2, a.modelCalls - 2]).toEqual([6, 0]);
    console.log(`E59.1 replay Marriott: ${b.modelCalls - 2} model calls for the sign-in without the routine, ${a.modelCalls - 2} with it (${b.modelCalls} and ${a.modelCalls} in all)`);
    expect(JSON.stringify([a.steps, a.model.inputs])).not.toMatch(new RegExp(`${MAR_PW}|${CODE}`));
  });

  it('a page that does not match hands the run to the model with the step and the reason; the miss is counted', async () => {
    const o = await owner('miss');
    await learn(o, fixture('att.steps.json'), 'https://signin.att.com');
    const f = siteFabric(ATT_PAGES({ captcha: true }), () => 'user');
    f.inner.state.items = [attItem(o)];
    const ask: Call = ['finish', { success: false, result: 'AT&T showed a security check.' }];
    const r = await runTask(o, 'AT&T', f, [[['navigate', { url: 'https://www.att.com/acctmgmt/billing/mybillingcenter' }]], [ask]]);
    expect(f.visited).toEqual(['user', 'captcha']);
    expect(signedInLine(r.steps)).toEqual([[false, 'Routine did not match at step 2: the password field (#password) is not on the page']]);
    expect(r.model.inputs[1]).toContain('Routine did not match at step 2: the password field (#password) is not on the page. Sign in yourself');
    // The model got the page back after one call: nothing was typed into the security check.
    expect(f.inner.typed().map((c) => c.field)).toEqual(['username']);
    const routine = await kit.prisma.kgSignInRoutine.findFirstOrThrow({ where: { userId: o.userId, site: 'att.com' } });
    expect([routine.replays, routine.misses, routine.state]).toEqual([1, 1, 'active']);
  });

  it('with the Knowledge Graph off for the owner, the routine is not used and the run is as before', async () => {
    const o = await owner('off');
    await learn(o, fixture('att.steps.json'), 'https://signin.att.com');
    expect((await call(o.token, 'PATCH', '/user-settings', { kgraph: { enabled: false } })).statusCode).toBe(200);
    const f = siteFabric(ATT_PAGES(), () => 'user');
    f.inner.state.items = [attItem(o)];
    const r = await runTask(o, 'AT&T', f, [[['navigate', { url: 'https://www.att.com/acctmgmt/billing/mybillingcenter' }]], [['finish', { success: false, result: 'Not signed in.' }]]]);
    expect(signedInLine(r.steps)).toEqual([]);
    expect(f.visited).toEqual(['user']);
    expect(f.actions.some((x) => x.type === 'evaluate' && String(x.script).startsWith('/* hexactra:routine-find */'))).toBe(false);
    expect(r.model.outputs[0]).not.toMatch(/sign-in page of/);
  });
});
