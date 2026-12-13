// Unattended sign-in from a saved login (E37.3, #592) against a real database: a scripted model, the in-memory fabric
// of test/support/fake-secrets-fabric.ts (the `test` provider of E37.1) and the real question broker.
//
// What this proves: with the opt-in and one exact match the run signs in without a question; every other case asks the
// owner; the model never holds a value; a mismatch asks with a warning; an unattended run that signed in keeps asking
// before a payment; a password is typed once; a crash between two fields does not type again.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { AiService } from '@marinoscar/platform-api/ai';

import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { QuestionEvents } from '../src/questions/question-events';
import { QuestionsService } from '../src/questions/questions.service';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { RunSecretsService } from '../src/secrets/run-secrets.service';
import { TasksService } from '../src/tasks/tasks.service';
import { benchmarkRunContext } from '../src/runner/host/run-limits';
import { FIXTURE, fakeSecretsFabric, type SecretsFabric } from './support/fake-secrets-fabric';

let app: NestFastifyApplication;
let prisma: PrismaService;
const stamp = `${Date.now()}`;
const LOGIN_PAGE = `${FIXTURE.origin}/signin`;

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  prisma = app.get(PrismaService);
});
afterAll(async () => {
  await app?.close();
});

async function login(email: string): Promise<{ userId: string; token: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { userId: me.json<{ data: { id: string } }>().data.id, token };
}

type Call = [name: string, args: Record<string, unknown>];
type Tools = { tool: { name: string }; execute: (a: unknown, c: unknown) => Promise<unknown> }[];

/** A model that makes the scripted tool calls, one script per round. It keeps every round's input, every tool result and every round's tool names. */
function scriptedAi(scripts: Call[][]) {
  const outputs: string[] = [];
  const inputs: string[] = [];
  const toolNames: string[][] = [];
  const runTools = jest.fn(async (req: { tools: Tools; onStep?: (s: unknown) => void; input: unknown }) => {
    inputs.push(typeof req.input === 'string' ? req.input : JSON.stringify(req.input));
    toolNames.push(req.tools.map((t) => t.tool.name));
    const script = scripts.shift() ?? [];
    let step = 0;
    for (const [name, args] of script) {
      const t = req.tools.find((x) => x.tool.name === name);
      if (!t) {
        outputs.push(`NO TOOL ${name}`);
        continue;
      }
      outputs.push(String(await t.execute(args, { userId: 'u' })));
      req.onStep?.({ step: ++step, response: { usage: { inputTokens: 10, outputTokens: 5 } }, calls: [] });
    }
    return { final: { outputText: '' }, steps: [], stopReason: 'steps_exhausted' };
  });
  return { ai: { forUser: () => ({ runTools }) } as unknown as AiService, outputs, inputs, toolNames, runTools };
}

const signIn = (over: Record<string, unknown> = {}): Call => ['sign_in_with_saved_login', { ref: 'login-1', username_selector: '#user', password_selector: '#pw', submit: true, ...over }];
const lookup: Call = ['saved_logins', {}];
const finish = (result = 'Done.'): Call => ['finish', { success: true, result }];
const credentials = (prompt = 'Sign in to Example'): Call => ['request_human', { kind: 'login', prompt, input: 'credentials', choices: null, options: null, remember_label: null }];

const notifier = { finished: jest.fn(), needsYou: jest.fn(), started: jest.fn(), savedLoginUsed: jest.fn(), savedApprovalsUsed: jest.fn() };

/** The run's secrets seam: registered, or the reason it is not. Outcomes are recorded here. */
function secretsSeam(state: 'registered' | 'not_enabled' | 'not_connected' | 'needs_reconnect' | 'unavailable' = 'registered') {
  const prepare = jest.fn(async () => state);
  const outcome = jest.fn(async () => undefined);
  // Offering to save a typed sign-in (E37.4b) is off here: its own spec (save-login.db.spec.ts) covers it.
  const saveLoginSupported = jest.fn(async () => false);
  return { seam: { prepare, outcome, saveLoginSupported } as unknown as RunSecretsService, prepare, outcome };
}

function runnerOf(fabric: SecretsFabric, ai: AiService, seam?: RunSecretsService) {
  const questions = new QuestionsService(prisma, fabric.client, { enqueue: async () => undefined } as never, new QuestionEvents());
  const r = new GoalRunnerService(prisma, app.get(TasksService), fabric.client, ai, notifier as never, questions);
  if (seam) r.secrets = seam;
  return r;
}

/** An owner with a task that may use saved logins. */
async function owner(label: string, task: { useSavedLogins?: boolean; confirmRiskyActions?: boolean; unattendedPayments?: string } = {}) {
  const { userId, token } = await login(`saved-${label}-${stamp}@example.test`);
  const db = prisma.forUser({ userId });
  const t = await db.task.create({ data: { userId, name: `Sign in ${label}`, goal: 'Check the account', useSavedLogins: true, confirmRiskyActions: false, ...task } });
  const newRun = (data: Record<string, unknown> = {}) => db.run.create({ data: { userId, taskId: t.id, goal: 'Check the account', ...data } });
  return { userId, token, db, task: t, newRun };
}

/** Everything the console stored or showed about a run, as one string: for the marker test. */
async function everythingAbout(runId: string): Promise<{ stored: string; steps: string }> {
  const run = await prisma.run.findFirstOrThrow({ where: { id: runId } });
  const steps = JSON.stringify(await prisma.runStep.findMany({ where: { runId } }));
  const questions = JSON.stringify(await prisma.question.findMany({ where: { runId } }));
  return { stored: JSON.stringify(run) + steps + questions, steps: steps + JSON.stringify({ ...run, transcript: undefined }) + JSON.stringify(run.transcript) };
}

const PASSWORDS = [FIXTURE.password, FIXTURE.sitePassword, FIXTURE.code];

describe('saved logins: the opt-in', () => {
  it('E58.10: with a ready provider every run gets the tools, with no switch: an old task row stored off, and a run of no task or chat', async () => {
    const old = await owner('optin-old-row', { useSavedLogins: false });
    const seam = secretsSeam();
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    const a = scriptedAi([[finish()]]);
    expect(await runnerOf(fabric, a.ai, seam.seam).advance((await old.newRun()).id, old.userId, null)).toBe('succeeded');
    expect(a.toolNames[0]).toEqual(expect.arrayContaining(['saved_logins', 'sign_in_with_saved_login', 'type_saved_code']));
    expect(seam.prepare).toHaveBeenCalledWith(old.userId);
    expect(fabric.sessions[0]).toMatchObject({ owner_id: old.userId });

    // A run of no task and no chat (the API's one-off run).
    const lone = await owner('optin-lone');
    const run = await lone.db.run.create({ data: { userId: lone.userId, goal: 'Check the account' } });
    const b = scriptedAi([[finish()]]);
    expect(await runnerOf(fakeSecretsFabric(LOGIN_PAGE), b.ai, secretsSeam().seam).advance(run.id, lone.userId, null)).toBe('succeeded');
    expect(b.toolNames[0]).toEqual(expect.arrayContaining(['saved_logins', 'sign_in_with_saved_login', 'type_saved_code']));

    // A provider that is not connected, or the deployment's kill switch off (`not_enabled`): no tools, and the run says so.
    for (const reason of ['not_enabled', 'not_connected', 'needs_reconnect', 'unavailable'] as const) {
      const o = await owner(`optin-${reason}`);
      const c = scriptedAi([[finish()]]);
      const f = fakeSecretsFabric(LOGIN_PAGE);
      expect(await runnerOf(f, c.ai, secretsSeam(reason).seam).advance((await o.newRun()).id, o.userId, null)).toBe('succeeded');
      expect(c.toolNames[0]).not.toContain('saved_logins');
      expect(c.toolNames[0]).not.toContain('sign_in_with_saved_login');
      expect(c.inputs[0]).toContain('Saved logins are not available for this run');
      expect(f.sessions[0]).not.toHaveProperty('owner_id');
    }
  });

  it('a benchmark trial runs isolated: no saved-login tool, and the seam is not asked (E56)', async () => {
    const o = await owner('optin-benchmark');
    const run = await o.db.run.create({
      data: { userId: o.userId, trigger: 'benchmark', goal: 'Check the account', context: benchmarkRunContext({ benchmarkId: '00000000-0000-4000-8000-0000000000b1', trialId: '00000000-0000-4000-8000-0000000000b2', allowedDomains: ['app.example.test'], confirmRiskyActions: false }) as never },
    });
    const seam = secretsSeam();
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    const a = scriptedAi([[finish()]]);
    await runnerOf(fabric, a.ai, seam.seam).advance(run.id, o.userId, null);
    expect(a.toolNames[0]).not.toContain('saved_logins');
    expect(seam.prepare).not.toHaveBeenCalled();
    expect(fabric.sessions[0]).not.toHaveProperty('owner_id');
  });

  it('an AI app run gets the tools only if the app\'s limits allow saved logins (default: no)', async () => {
    const o = await owner('optin-app');
    const limits = (allowSavedLogins?: boolean) => ({
      clientId: '00000000-0000-4000-8000-0000000000a1',
      clientName: 'Assistant',
      allowedDomains: [],
      confirmPurchases: false,
      policyId: null,
      allowedPolicyIds: [],
      appliedPolicyId: null,
      maxConcurrentRuns: 2,
      dailyRunLimit: 50,
      dailyCostLimitUsd: null,
      ...(allowSavedLogins === undefined ? {} : { allowSavedLogins }),
    });
    for (const [allow, offered] of [
      [undefined, false],
      [false, false],
      [true, true],
    ] as const) {
      const seam = secretsSeam();
      const a = scriptedAi([[finish()]]);
      const run = await o.newRun({ appLimits: limits(allow) as never });
      expect(await runnerOf(fakeSecretsFabric(LOGIN_PAGE), a.ai, seam.seam).advance(run.id, o.userId, null)).toBe('succeeded');
      expect(a.toolNames[0]!.includes('saved_logins')).toBe(offered);
      expect(seam.prepare).toHaveBeenCalledTimes(offered ? 1 : 0);
    }
  });

  it('a chat run gets the tools whatever the chat\'s stored (deprecated) switch says (E58.10)', async () => {
    const { userId } = await login(`saved-chat-optin-${stamp}@example.test`);
    const db = prisma.forUser({ userId });
    for (const stored of [false, true]) {
      const chat = await db.conversation.create({ data: { userId, title: 'Sign in', useSavedLogins: stored } });
      const run = await db.run.create({ data: { userId, conversationId: chat.id, trigger: 'chat', goal: 'Sign in' } });
      const a = scriptedAi([[finish()]]);
      expect(await runnerOf(fakeSecretsFabric(LOGIN_PAGE), a.ai, secretsSeam().seam).advance(run.id, userId, null)).toBe('succeeded');
      expect(a.toolNames[0]!.includes('saved_logins')).toBe(true);
    }
  });
});

describe('saved logins: one exact match signs in without a question', () => {
  it('types the username and the password from the provider, records it, and no value is anywhere', async () => {
    const o = await owner('exact');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    const seam = secretsSeam();
    const a = scriptedAi([[lookup, signIn(), finish('Signed in.')]]);
    const run = await o.newRun();
    expect(await runnerOf(fabric, a.ai, seam.seam).advance(run.id, o.userId, null)).toBe('succeeded');

    // No question, and the model got a reference, never the provider's id.
    expect(await o.db.question.count({ where: { runId: run.id } })).toBe(0);
    expect(a.outputs[0]).toContain('"ref":"login-1"');
    expect(a.outputs[0]).toContain('"exact":true');
    expect(a.outputs[0]).toContain('"hasCode":true');
    expect(a.outputs[0]).toContain('Exactly one login is saved for this address');
    expect(a.outputs[0]).not.toContain(FIXTURE.itemId);
    expect(a.outputs[1]).toMatch(/Typed username and password of the saved login login-1/);

    // The fabric typed from the provider, username then password, the second with Enter; the owner was the provider's owner.
    expect(fabric.actions.filter((x) => x.type === 'type_from_provider')).toEqual([
      expect.objectContaining({ type: 'type_from_provider', item_id: FIXTURE.itemId, field: 'username', selector: '#user', purpose: 'login', clear: true, submit: false, run_id: run.id }),
      expect.objectContaining({ type: 'type_from_provider', item_id: FIXTURE.itemId, field: 'password', selector: '#pw', purpose: 'login', clear: true, submit: true, run_id: run.id }),
    ]);
    expect(fabric.actions.some((x) => x.type === 'type' || x.type === 'type_secret')).toBe(false);
    expect(fabric.providerCalls.map((c) => c.origin)).toEqual([FIXTURE.origin, FIXTURE.origin, FIXTURE.origin]);
    expect(fabric.providerCalls.every((c) => c.clientLabel === 'Hexactra')).toBe(true);
    expect(seam.outcome).toHaveBeenCalledWith(o.userId, { ok: true });

    // Steps: the lookup, the phases, the sign-in with the item's name and the masked username.
    const steps = await prisma.runStep.findMany({ where: { runId: run.id }, orderBy: { seq: 'asc' } });
    expect(steps.map((s) => s.summary)).toEqual(
      expect.arrayContaining([
        // The fixture's second login is saved for another address of the same site: it is listed, never usable.
        'looked up saved logins: 2 matches, 1 exact',
        "signed in with the saved login 'Example login' (username p•••@example.test)",
        "typing the username of the saved login 'Example login' (username p•••@example.test)",
        "typing the password of the saved login 'Example login' (username p•••@example.test)",
      ]),
    );
    expect(steps.find((s) => s.action === 'sign_in_with_saved_login')).toMatchObject({ kind: 'action', ok: true });

    // The run records which login, where, and when.
    const row = await prisma.run.findFirstOrThrow({ where: { id: run.id } });
    expect(row.usedSavedLogins).toEqual([{ provider: 'test', itemName: 'Example login', origin: FIXTURE.origin, at: expect.any(String) }]);

    // Marker: no password, no code and no raw username in a step or the run; no password or code in the model's input, a tool result or a question.
    const seen = await everythingAbout(run.id);
    for (const v of PASSWORDS) {
      expect(seen.stored).not.toContain(v);
      expect(a.inputs.join('\n')).not.toContain(v);
      expect(a.outputs.join('\n')).not.toContain(v);
    }
    expect(seen.steps).not.toContain(FIXTURE.username);
    expect(a.inputs.join('\n')).not.toContain(FIXTURE.itemId);
  });

  it('GET /api/runs/:id returns usedSavedLogins, and an unused run returns an empty list', async () => {
    const o = await owner('exact-api');
    const a = scriptedAi([[lookup, signIn(), finish()]]);
    const run = await o.newRun();
    await runnerOf(fakeSecretsFabric(LOGIN_PAGE), a.ai, secretsSeam().seam).advance(run.id, o.userId, null);
    const res = await app.inject({ method: 'GET', url: `/api/runs/${run.id}`, headers: { authorization: `Bearer ${o.token}` } });
    expect(res.json<{ data: { usedSavedLogins: unknown[] } }>().data.usedSavedLogins).toEqual([expect.objectContaining({ provider: 'test', itemName: 'Example login', origin: FIXTURE.origin })]);
    const plain = await o.newRun();
    const res2 = await app.inject({ method: 'GET', url: `/api/runs/${plain.id}`, headers: { authorization: `Bearer ${o.token}` } });
    expect(res2.json<{ data: { usedSavedLogins: unknown[] } }>().data.usedSavedLogins).toEqual([]);
  });

  it('a site that splits the sign-in over two pages: one selector per call', async () => {
    const o = await owner('split');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    const a = scriptedAi([[lookup, signIn({ password_selector: null, submit: true })], [lookup, signIn({ username_selector: null, password_selector: '#pw' }), finish()]]);
    const run = await o.newRun();
    const runner = runnerOf(fabric, a.ai, secretsSeam().seam);
    expect(await runner.advance(run.id, o.userId, null)).toBe('succeeded');
    expect(a.outputs[1]).toContain('Typed the username of the saved login login-1');
    expect(fabric.actions.filter((x) => x.type === 'type_from_provider').map((x) => x.field)).toEqual(['username', 'password']);
  });
});

describe('saved logins: when it must ask the owner', () => {
  it('no match: the tool says to ask, the run asks with the credentials card and continues after the answer', async () => {
    const o = await owner('none');
    const fabric = fakeSecretsFabric('https://nowhere.example.org/login');
    const a = scriptedAi([[lookup, credentials('Sign in to Nowhere')], [finish('Done.')]]);
    const run = await o.newRun();
    const runner = runnerOf(fabric, a.ai, secretsSeam().seam);
    expect(await runner.advance(run.id, o.userId, null)).toBe('waiting_human');
    expect(a.outputs[0]).toMatch(/^none: no saved login for this page/);
    expect(a.outputs[0]).toContain('request_human');
    expect([...fabric.handoffs.values()][0]).toMatchObject({ input: 'credentials', kind: 'login' });
    expect(fabric.typed()).toEqual([]);
    fabric.answer([...fabric.handoffs.values()][0]!, { value: 'oscar', value_withheld: true });
    expect(await runner.advance(run.id, o.userId, null)).toBe('succeeded');
    expect((await prisma.run.findFirstOrThrow({ where: { id: run.id } })).usedSavedLogins).toBeNull();
  });

  it('a site-only match: no login is usable, and the sign-in is refused with "a different address"', async () => {
    const o = await owner('site');
    const fabric = fakeSecretsFabric('https://shop.example.test/login');
    const a = scriptedAi([[lookup, signIn({ ref: 'login-1' }), credentials()]]);
    const run = await o.newRun();
    expect(await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null)).toBe('waiting_human');
    expect(a.outputs[0]).toContain('"exact":false');
    expect(a.outputs[0]).toContain('None of these is saved for this exact address');
    expect(a.outputs[1]).toBe('That login is saved for a different address of this site. Ask the owner: call request_human with kind "login", input "credentials".');
    expect(fabric.typed()).toEqual([]);
    expect([...fabric.handoffs.values()][0]).toMatchObject({ input: 'credentials' });
    expect((await prisma.run.findFirstOrThrow({ where: { id: run.id } })).usedSavedLogins).toBeNull();
  });

  it('several exact matches: the owner chooses (names and usernames as choices), and only that login is used', async () => {
    const o = await owner('several');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    fabric.state.items.push({ id: 'test-login-3', name: 'Work login', username: 'person-c@example.test', password: 'canary-pw-3-test', code: null, origins: [FIXTURE.origin] });
    const options = [
      { id: 'login-1', label: 'Example login (person-a@example.test)', description: null },
      { id: 'login-2', label: 'Work login (person-c@example.test)', description: null },
    ];
    const a = scriptedAi([
      [lookup, signIn(), ['request_human', { kind: 'login', prompt: 'Which login for Example?', input: 'choice', choices: null, options, remember_label: null }]],
      [signIn({ ref: 'login-2' }), finish()],
    ]);
    const run = await o.newRun();
    const runner = runnerOf(fabric, a.ai, secretsSeam().seam);
    expect(await runner.advance(run.id, o.userId, null)).toBe('waiting_human');
    // The tool names both candidates, with their usernames, as the options the model must ask with; signing in before the owner chose is refused.
    expect(a.outputs[0]).toContain('Several logins are saved for this address');
    expect(a.outputs[0]).toContain('Example login (person-a@example.test)');
    expect(a.outputs[0]).toContain('Work login (person-c@example.test)');
    expect(a.outputs[1]).toMatch(/Several logins are saved for this address, and the owner has not chosen one/);
    expect(fabric.typed()).toEqual([]);
    const q = await o.db.question.findFirstOrThrow({ where: { runId: run.id } });
    expect(q.input).toBe('choice');
    expect((q.options as { id: string; label: string }[]).map((x) => x.label)).toEqual(['Example login (person-a@example.test)', 'Work login (person-c@example.test)']);

    fabric.answer([...fabric.handoffs.values()][0]!, { value: 'login-2' });
    expect(await runner.advance(run.id, o.userId, null)).toBe('succeeded');
    expect(a.inputs[1]).toContain('The owner chose the saved login login-2');
    // The reference the owner chose, and no other.
    expect(fabric.typed().map((c) => c.itemId)).toEqual(['test-login-3', 'test-login-3']);
    expect((await prisma.run.findFirstOrThrow({ where: { id: run.id } })).usedSavedLogins).toEqual([expect.objectContaining({ itemName: 'Work login' })]);
  });

  it.each([
    ['unavailable', 'UNAVAILABLE'],
    ['disabled', 'DISABLED'],
    ['unauthorized', 'UNAUTHORIZED'],
    ['rate_limited', 'RATE_LIMITED'],
  ] as const)('the provider is %s: the run falls back to the credentials card and continues after the answer', async (mode, code) => {
    const o = await owner(`fallback-${mode}`);
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    fabric.state.failAll = mode;
    const seam = secretsSeam();
    const a = scriptedAi([[lookup, credentials()], [finish()]]);
    const run = await o.newRun();
    const runner = runnerOf(fabric, a.ai, seam.seam);
    expect(await runner.advance(run.id, o.userId, null)).toBe('waiting_human');
    expect(a.outputs[0]).toBe('Saved logins are not available right now. Ask the owner to sign in: call request_human with kind "login", input "credentials".');
    expect(seam.outcome).toHaveBeenCalledWith(o.userId, { ok: false, code });
    expect([...fabric.handoffs.values()][0]).toMatchObject({ input: 'credentials' });
    fabric.answer([...fabric.handoffs.values()][0]!, { value: 'oscar', value_withheld: true });
    expect(await runner.advance(run.id, o.userId, null)).toBe('succeeded');
  });

  it('a failure while typing (the vault went away after the lookup) reads the same and types nothing more', async () => {
    const o = await owner('fallback-typing');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    fabric.state.failTyping = ['unavailable'];
    const a = scriptedAi([[lookup, signIn(), credentials()]]);
    const run = await o.newRun();
    expect(await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null)).toBe('waiting_human');
    expect(a.outputs[1]).toContain('Saved logins are not available right now');
    expect(fabric.typed()).toHaveLength(1);
    expect((await prisma.run.findFirstOrThrow({ where: { id: run.id } })).usedSavedLogins).toBeNull();
  });
});

describe('saved logins: the page is not the site (OriginMismatch)', () => {
  it('ends the attempt, asks the owner with a warning, and tells the model not to try another login', async () => {
    const o = await owner('mismatch');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    // The provider refuses the password: the fabric read an origin the login is not saved for.
    fabric.state.failTyping = [];
    const seam = secretsSeam();
    const a = scriptedAi([[lookup, signIn()], [lookup, signIn({ ref: 'login-2' }), finish()]]);
    const run = await o.newRun();
    // The first field is fine; the fabric then reports the mismatch for the second.
    const typing = fabric.request.getMockImplementation()!;
    let calls = 0;
    fabric.request.mockImplementation(async (method: string, path: string, opts: { body?: Record<string, unknown> } = {}) => {
      if (opts.body?.action && (opts.body.action as Record<string, unknown>).type === 'type_from_provider' && ++calls === 2) return { id: 'op', state: 'failed', error: 'origin_mismatch: the page is not the site this login is saved for' };
      return typing(method, path, opts);
    });
    const runner = runnerOf(fabric, a.ai, seam.seam);
    expect(await runner.advance(run.id, o.userId, null)).toBe('waiting_human');
    expect(a.outputs[1]).toContain('Stop. This page is not the site this login is saved for. Do not try another login. Tell the owner.');
    const q = await o.db.question.findFirstOrThrow({ where: { runId: run.id } });
    expect(q).toMatchObject({ kind: 'login', input: 'takeover' });
    expect(q.prompt).toMatch(/^Warning: .*not the site that login is saved for/);
    // Both addresses, so the owner can tell a look-alike from the real site (E37.4).
    expect(q.prompt).toContain('The page is login.example.test.');
    expect(q.prompt).toContain('The login is saved for login.example.test.');
    expect(seam.outcome).toHaveBeenCalledWith(o.userId, { ok: false, code: 'ORIGIN_MISMATCH' });

    // The owner looks, and the next round's input carries the instruction; saved logins are off for the rest of the run.
    fabric.answer([...fabric.handoffs.values()][0]!, {});
    expect(await runner.advance(run.id, o.userId, null)).toBe('succeeded');
    expect(a.inputs[1]).toContain('Do not try another login');
    expect(a.outputs[2]).toContain('Saved logins are switched off for the rest of this run');
    expect(a.outputs[3]).toContain('Saved logins are switched off for the rest of this run');
    // Nothing was typed after the mismatch: the username went in, the password was refused.
    expect(fabric.typed()).toHaveLength(1);
  });

  it('a page that moved to a look-alike address since the lookup types nothing at all', async () => {
    const o = await owner('lookalike');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    const a = scriptedAi([[lookup, ['navigate', { url: 'https://login.example.test.evil.example.net/signin', reason: 'follow the link' }], signIn(), credentials()]]);
    const run = await o.newRun();
    fabric.page.url = 'https://login.example.test.evil.example.net/signin';
    // The lookup is made on the real page; the browser is then on the look-alike.
    const real = fabric.request.getMockImplementation()!;
    let moved = false;
    fabric.request.mockImplementation(async (method: string, path: string, opts: { body?: Record<string, unknown> } = {}) => {
      const type = (opts.body?.action as Record<string, unknown> | undefined)?.type;
      if (type === 'secrets_lookup') {
        moved = true;
        const saved = fabric.page.url;
        fabric.page.url = LOGIN_PAGE;
        try {
          return await real(method, path, opts);
        } finally {
          fabric.page.url = saved;
        }
      }
      return real(method, path, opts);
    });
    expect(await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null)).toBe('waiting_human');
    expect(moved).toBe(true);
    expect(a.outputs[2]).toContain('The page changed since saved_logins looked it up');
    expect(fabric.typed()).toEqual([]);
  });
});

describe('saved logins: the password goes only into a password field (E37.10)', () => {
  it('a plain text box is refused by the fabric: nothing typed, the run asks the owner, and a real password field still works afterwards', async () => {
    const o = await owner('not-password');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    // The model names a visible text box (a comment field, say) for the password: the fabric refuses before the provider is asked.
    fabric.state.notPassword = ['#comment'];
    const seam = secretsSeam();
    const a = scriptedAi([[lookup, signIn({ username_selector: null, password_selector: '#comment' })], [signIn({ username_selector: null, password_selector: '#pw' }), finish()]]);
    const run = await o.newRun();
    const runner = runnerOf(fabric, a.ai, seam.seam);
    expect(await runner.advance(run.id, o.userId, null)).toBe('waiting_human');

    // Nothing was fetched or typed, and the model is told not to type the password itself.
    expect(fabric.typed()).toEqual([]);
    expect(fabric.page.fields['#comment']).toBeUndefined();
    expect(fabric.providerCalls.filter((c) => c.op === 'release')).toEqual([]);
    expect(a.outputs[1]).toContain('not a password field');
    expect(a.outputs[1]).toContain('Do not type the password yourself');
    expect(a.outputs[1]).toContain('The owner has been asked to sign in.');

    // The run asks the owner to sign in (a takeover card, not a warning about a wrong site); saved logins stay on.
    const q = await o.db.question.findFirstOrThrow({ where: { runId: run.id } });
    expect(q).toMatchObject({ kind: 'login', input: 'takeover' });
    expect(q.prompt).toContain('not a password field');
    expect(q.prompt).not.toMatch(/^Warning/);
    // It says nothing against the provider's connection.
    expect(seam.outcome).not.toHaveBeenCalledWith(o.userId, expect.objectContaining({ ok: false }));
    const step = await prisma.runStep.findFirstOrThrow({ where: { runId: run.id, action: 'sign_in_with_saved_login' } });
    expect(step).toMatchObject({ ok: false, summary: 'the field is not a password field: the saved password was not typed' });

    // The owner signs in or looks; the model then names the password field itself and it is typed (the same password is not blocked).
    fabric.answer([...fabric.handoffs.values()][0]!, {});
    expect(await runner.advance(run.id, o.userId, null)).toBe('succeeded');
    expect(a.outputs[2]).toMatch(/Typed (username and )?password of the saved login login-1/);
    expect(fabric.typed().map((c) => c.op)).toEqual(['release']);
    for (const v of PASSWORDS) {
      expect((await everythingAbout(run.id)).stored).not.toContain(v);
      expect(a.outputs.join('\n')).not.toContain(v);
    }
  });
});

describe('saved logins: the authenticator code', () => {
  it('type_saved_code types the code of a login that has one, fresh, and records no value', async () => {
    const o = await owner('code');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    const a = scriptedAi([[lookup, signIn(), ['type_saved_code', { ref: 'login-1', selector: '#otp', submit: true }], finish()]]);
    const run = await o.newRun();
    expect(await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null)).toBe('succeeded');
    expect(fabric.actions.filter((x) => x.type === 'type_code_from_provider')).toEqual([expect.objectContaining({ item_id: FIXTURE.itemId, selector: '#otp', submit: true, run_id: run.id })]);
    expect(fabric.typed().map((c) => c.op)).toEqual(['release', 'release', 'one_time_code']);
    const steps = await prisma.runStep.findMany({ where: { runId: run.id, action: 'type_saved_code' } });
    expect(steps).toEqual([expect.objectContaining({ ok: true, summary: "typed the authenticator code of the saved login 'Example login' (username p•••@example.test)" })]);
    const seen = await everythingAbout(run.id);
    for (const v of PASSWORDS) expect(seen.stored).not.toContain(v);
  });

  it('refuses a login without a code, and a text-message code still asks the owner', async () => {
    const o = await owner('nocode');
    const fabric = fakeSecretsFabric(FIXTURE.siteOrigin + '/login');
    const a = scriptedAi([
      [lookup, ['type_saved_code', { ref: 'login-1', selector: '#otp', submit: true }], ['request_human', { kind: 'code', prompt: 'Enter the code the site texted you', input: 'secret', choices: null, options: null, remember_label: null }]],
    ]);
    const run = await o.newRun();
    expect(await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null)).toBe('waiting_human');
    // The only login for this address is the one without a code.
    expect(a.outputs[0]).toContain('"hasCode":false');
    expect(a.outputs[1]).toContain('That login has no authenticator code saved');
    expect(fabric.typed()).toEqual([]);
    expect([...fabric.handoffs.values()][0]).toMatchObject({ input: 'secret', kind: 'code' });
  });

  it('a code is tried at most three times per login in a run', async () => {
    const o = await owner('codecap');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    const code: Call = ['type_saved_code', { ref: 'login-1', selector: '#otp', submit: true }];
    const a = scriptedAi([[lookup, code, code, code, code]]);
    const run = await o.newRun();
    await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null);
    expect(fabric.typed().filter((c) => c.op === 'one_time_code')).toHaveLength(3);
    expect(a.outputs[4]).toContain('already typed 3 times in this run');
  });
});

describe('saved logins: a password is typed again only into an empty field, on the same address, at most 3 times (E58.22)', () => {
  it('a second request while the field still holds the password is refused and sends the model to the owner', async () => {
    const o = await owner('rejected');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    const a = scriptedAi([[lookup, signIn(), lookup, signIn(), credentials()]]);
    const run = await o.newRun();
    expect(await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null)).toBe('waiting_human');
    expect(a.outputs[3]).toContain('The password field is not empty');
    expect(fabric.typed().filter((c) => c.field === 'password')).toHaveLength(1);
    expect(await prisma.runStep.count({ where: { runId: run.id, ok: false, summary: 'refused: the password field is not empty' } })).toBe(1);
  });

  it('after a reload empties the field it is typed again, up to 3 times in a run; the fourth is refused', async () => {
    const o = await owner('retype');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    // Each call a little different, as a model's would be (the stall detector counts identical calls).
    const reloadAs = (reason: string): Call => ['navigate', { url: LOGIN_PAGE, reason }];
    const a = scriptedAi([[lookup, signIn(), reloadAs('reload')], [signIn({ submit: false }), reloadAs('reload again')], [signIn({ username_selector: null }), reloadAs('one more reload')], [signIn({ username_selector: null, submit: false }), credentials()]]);
    const run = await o.newRun();
    expect(await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null)).toBe('waiting_human');
    expect(fabric.typed().filter((c) => c.field === 'password')).toHaveLength(3);
    // The username field was emptied by the reload too: typed again with the password when the model names it.
    expect(fabric.typed().filter((c) => c.field === 'username')).toHaveLength(2);
    expect(a.outputs[7]).toContain('already typed 3 times in this run');
    expect(await prisma.runStep.count({ where: { runId: run.id, ok: true, action: 'sign_in_with_saved_login' } })).toBe(3);
    expect(await prisma.runStep.count({ where: { runId: run.id, ok: false, summary: 'refused: the password was already typed 3 times in this run' } })).toBe(1);
    const seen = await everythingAbout(run.id);
    for (const v of PASSWORDS) expect(seen.stored).not.toContain(v);
  });

  it('a sign-in that spins forever on the first submit and works on the second: the harness reloads, retypes and clicks, with one note', async () => {
    const o = await owner('busyretry');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    fabric.state.browserRestart = true;
    // The site: the first submit (Enter after the password) spins forever; the retry's real click on the sign-in button works.
    fabric.page.busy = () => (fabric.actions.some((x) => x.type === 'click' && x.selector === '[data-hexactra-submit="1"]') ? null : 'spinner');
    const a = scriptedAi([[lookup, signIn(), finish('Signed in.')]]);
    const run = await o.newRun();
    const runner = runnerOf(fabric, a.ai, secretsSeam().seam);
    let now = Date.now();
    runner.clock = () => now;
    runner.busySleep = async (ms) => {
      now += ms;
    };
    expect(await runner.advance(run.id, o.userId, null)).toBe('succeeded');
    // E59.11: a fresh browser first (the node's restart, the profile kept), then the sign-in page again.
    expect(a.outputs[1]).toContain('The page was still loading after 90 s, so the run restarted the browser and opened the sign-in page again.');
    expect(a.outputs[1]).toContain('clicked the sign-in button');
    // The run's own fresh start (E40.5), then the restart before the retry.
    expect(fabric.restarts).toEqual(['default', 'default']);
    expect(await prisma.runStep.findMany({ where: { runId: run.id, action: 'browser_restart' }, select: { kind: true, ok: true, summary: true } })).toEqual([
      { kind: 'browser', ok: true, summary: 'Restarted the browser to sign in again (the profile and its sign-ins are kept); browser extension 0.2.0.241' },
    ]);
    // Typed twice, by the fabric; the model never saw it. The reload and the real click are actions of the trace.
    expect(fabric.typed().filter((c) => c.field === 'password')).toHaveLength(2);
    expect(fabric.actions.filter((x) => x.type === 'navigate' || (x.type === 'click' && x.selector === '[data-hexactra-submit="1"]')).map((x) => x.type)).toEqual(['navigate', 'click']);
    const notes = await prisma.runStep.findMany({ where: { runId: run.id, action: 'busy_wait' }, orderBy: { seq: 'asc' } });
    expect(notes.map((n) => [n.summary, n.ok])).toEqual([['The page is still loading after 90 s (spinner; 0 changes seen).', false]]);
    expect(await prisma.runStep.count({ where: { runId: run.id, ok: true, summary: { contains: 'again, after reloading the page that kept loading' } } })).toBe(1);
    expect(await prisma.question.count({ where: { runId: run.id } })).toBe(0);
    const seen = await everythingAbout(run.id);
    for (const v of PASSWORDS) expect(seen.stored).not.toContain(v);
  });

  it('spinning forever after the retry too: the run ends failed with site_blocked_signin and the evidence; nobody is asked to take over (E59.11)', async () => {
    const o = await owner('busytakeover');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    fabric.state.browserRestart = true;
    fabric.page.busy = () => 'spinner';
    const a = scriptedAi([[lookup, signIn(), finish('Should never run.')]]);
    const run = await o.newRun();
    const runner = runnerOf(fabric, a.ai, secretsSeam().seam);
    let now = Date.now();
    runner.clock = () => now;
    runner.busySleep = async (ms) => {
      now += ms;
    };
    expect(await runner.advance(run.id, o.userId, null)).toBe('failed');
    expect(fabric.typed().filter((c) => c.field === 'password')).toHaveLength(2);
    expect(await prisma.runStep.count({ where: { runId: run.id, action: 'busy_wait', ok: false } })).toBe(2);
    expect(fabric.handoffs.size).toBe(0);
    expect(await prisma.question.count({ where: { runId: run.id } })).toBe(0);
    const done = await prisma.run.findUniqueOrThrow({ where: { id: run.id } });
    expect(done).toMatchObject({ status: 'failed', stopReason: 'site_blocked_signin' });
    expect(done.result).toMatch(/^The sign-in at [^ ]+ did not complete: after Sign in was submitted, the page kept loading for 90 s\. The run restarted the browser \(same profile\), opened the sign-in page again, typed the saved login again and submitted it again\. After the next submit the page kept loading for 90 s\. The page's title now: "Sign in"\. The site did not let this browser sign in; it was not asked to take over\.$/);
    expect(await prisma.runStep.count({ where: { runId: run.id, action: 'sign_in_blocked_site', ok: false } })).toBe(1);
    const seen = await everythingAbout(run.id);
    for (const v of PASSWORDS) expect(seen.stored).not.toContain(v);
  });

  // E59.11 (#1317): the owner's run 780bf6ed (fixture: its steps from the export). The password was typed with submit false, the model
  // ticked "Keep me signed in" and clicked Sign in itself, and the page spun for 181 s twice; then a takeover question that claimed a
  // reload and retyping no step showed. Replayed on the fake site: the harness retries in a fresh browser, then the run ends with the evidence.
  it("replays run 780bf6ed's shape: no takeover question; one fresh-browser retry; then failed with site_blocked_signin", async () => {
    const o = await owner('att780');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    fabric.state.browserRestart = true;
    fabric.page.busy = () => (fabric.actions.some((x) => x.type === 'click' && x.selector === '#signin') ? 'spinner' : null);
    const exported = JSON.parse(readFileSync(join(__dirname, 'fixtures/run-780bf6ed.steps.json'), 'utf8')) as { takeoverPrompt: string; steps: { kind: string; action: string | null; args: Record<string, unknown> | null }[] };
    // The model's own calls up to the Sign in click (the harness's stay-signed-in clicks and its notes are not model calls). The fake site
    // is one page, so the navigate opens it and the login's fields are named as in the run.
    const calls: Call[] = [];
    for (const st of exported.steps) {
      if (st.kind !== 'action' || !st.action || !st.args) continue;
      if (st.action === 'click' && String(st.args.selector).startsWith('[data-hexactra-')) continue;
      if (st.action === 'navigate') calls.push(['navigate', { url: LOGIN_PAGE, reason: 'open the billing center' }]);
      else if (st.action === 'saved_logins') calls.push(lookup);
      else if (st.action === 'sign_in_with_saved_login') calls.push(['sign_in_with_saved_login', { ref: 'login-1', username_selector: st.args.username_selector, password_selector: st.args.password_selector, submit: false }]);
      else if (st.action === 'click' || st.action === 'click_at') calls.push([st.action, { ...st.args, reason: 'as in the run' }]);
      if (st.action === 'click' && st.args.selector === '#signin') break;
    }
    expect(calls.map((c) => c[0])).toEqual(['navigate', 'saved_logins', 'sign_in_with_saved_login', 'click', 'sign_in_with_saved_login', 'click', 'click']);
    const a = scriptedAi([[...calls, ['request_human', { kind: 'other', prompt: exported.takeoverPrompt, input: 'takeover', choices: null, options: null, remember_label: null }]]]);
    const run = await o.newRun();
    const runner = runnerOf(fabric, a.ai, secretsSeam().seam);
    let now = Date.now();
    runner.clock = () => now;
    runner.busySleep = async (ms) => {
      now += ms;
    };
    expect(await runner.advance(run.id, o.userId, null)).toBe('failed');
    // No takeover question was asked: the run ended inside the Sign in click.
    expect(fabric.handoffs.size).toBe(0);
    expect(await prisma.question.count({ where: { runId: run.id } })).toBe(0);
    // The run's own fresh start (E40.5), then the restart before the retry.
    expect(fabric.restarts).toEqual(['default', 'default']);
    expect(fabric.typed().filter((c) => c.field === 'password')).toHaveLength(2);
    const done = await prisma.run.findUniqueOrThrow({ where: { id: run.id }, include: { steps: { orderBy: { seq: 'asc' } } } });
    expect(done.stopReason).toBe('site_blocked_signin');
    expect(done.error).toMatch(/did not complete the sign-in \(it kept loading after a retry\)/);
    expect(done.result).toMatch(/The run restarted the browser \(same profile\), opened the sign-in page again, typed the saved login again and submitted it again\. After the next submit the page kept loading for 90 s\./);
    const tail = done.steps.filter((st) => st.seq > done.steps.find((x) => x.action === 'click' && JSON.stringify(x.args).includes('#signin'))!.seq).map((st) => st.action);
    expect(tail).toEqual(['busy_wait', 'browser_restart', 'navigate', 'saved_login_phase', 'sign_in_with_saved_login', 'click', 'busy_wait', 'sign_in_blocked_site', null]);
    const seen = await everythingAbout(run.id);
    for (const v of PASSWORDS) expect(seen.stored).not.toContain(v);
  });
});

describe('saved logins: never submitted under a dialog, and no needless card (E58.28, #1287)', () => {
  it('the "Heads up" dialog our tick opened covers Sign in: it is confirmed first, then the saved login signs in without a question', async () => {
    const o = await owner('headsup');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    fabric.page.cover = [{ covered: true, act: 'confirm', title: 'Heads up' }, { covered: false }];
    const a = scriptedAi([[lookup, signIn(), finish('Signed in.')]]);
    const run = await o.newRun();
    expect(await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null)).toBe('succeeded');
    // The confirming click comes before anything is typed.
    const firstType = fabric.actions.findIndex((x) => x.type === 'type' || x.type === 'type_from_provider' || x.type === 'type_secret');
    const confirm = fabric.actions.findIndex((x) => x.type === 'click' && x.selector === '[data-hexactra-cover="1"]');
    expect(confirm).toBeGreaterThanOrEqual(0);
    expect(firstType === -1 || confirm < firstType).toBe(true);
    expect(fabric.typed().filter((c) => c.field === 'password')).toHaveLength(1);
    const clicks = await prisma.runStep.findMany({ where: { runId: run.id, action: 'click' } });
    expect(clicks.filter((c) => JSON.stringify(c.args).includes('data-hexactra-cover'))).toHaveLength(1);
    expect(await prisma.question.count({ where: { runId: run.id } })).toBe(0);
  });

  it('a dialog that cannot be cleared: nothing is typed or submitted, the model is told which, and no credentials card', async () => {
    const o = await owner('headsupstuck');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    fabric.page.cover = [{ covered: true, act: null, title: 'Heads up' }];
    const a = scriptedAi([[lookup, signIn(), credentials('AT&T is still showing its password sign-in page'), finish('Needs me: a dialog covers Sign in')]]);
    const run = await o.newRun();
    await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null);
    expect(a.outputs[1]).toContain('A dialog covers Sign in: Heads up. Nothing was typed or submitted.');
    expect(fabric.typed()).toHaveLength(0);
    expect(await prisma.runStep.count({ where: { runId: run.id, ok: false, action: 'sign_in_with_saved_login', summary: 'not typed: a dialog covers Sign in (Heads up)' } })).toBe(1);
    expect(a.outputs[2]).toContain('Do not ask the owner for them');
    expect(await prisma.runStep.count({ where: { runId: run.id, action: 'sign_in_blocked' } })).toBe(1);
    expect(await prisma.question.count({ where: { runId: run.id } })).toBe(0);
  });
});

describe('saved logins: unattended runs keep asking before a payment', () => {
  const pay: Call = ['click', { selector: '#pay', reason: 'finish' }];

  it('a scheduled run that signed in is stopped at "Pay" although the task has confirmation off', async () => {
    const o = await owner('unattended');
    const a = scriptedAi([[lookup, signIn(), pay]]);
    const run = await o.newRun({ trigger: 'schedule' });
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null);
    expect(a.outputs[2]).toMatch(/^Refused: .*payment step/);
    expect(fabric.actions.filter((x) => x.type === 'click')).toEqual([]);
    expect(a.inputs[0]).not.toContain('nobody is watching');
  });

  it('a run that did not sign in is not asked, with confirmation off', async () => {
    const o = await owner('unattended-nosignin');
    const a = scriptedAi([[pay]]);
    const run = await o.newRun({ trigger: 'schedule' });
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null);
    expect(a.outputs[0]).not.toMatch(/Refused/);
    expect(fabric.actions.filter((x) => x.type === 'click')).toHaveLength(1);
  });

  it("unattendedPayments: 'allow' leaves the task's own setting: not asked", async () => {
    const o = await owner('unattended-allow', { unattendedPayments: 'allow' });
    const a = scriptedAi([[lookup, signIn(), pay]]);
    const run = await o.newRun({ trigger: 'schedule' });
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, o.userId, null);
    expect(a.outputs[2]).not.toMatch(/Refused/);
    expect(fabric.actions.filter((x) => x.type === 'click')).toHaveLength(1);
  });

  it('allow does not turn off a confirmation the task asked for', async () => {
    const o = await owner('unattended-allow-confirm', { unattendedPayments: 'allow', confirmRiskyActions: true });
    const a = scriptedAi([[lookup, signIn(), pay]]);
    const run = await o.newRun({ trigger: 'schedule' });
    await runnerOf(fakeSecretsFabric(LOGIN_PAGE), a.ai, secretsSeam().seam).advance(run.id, o.userId, null);
    expect(a.outputs[2]).toMatch(/^Refused/);
  });

  it('the owner is in the chat: a chat run is not asked more than its own setting says', async () => {
    const { userId } = await login(`saved-chat-pay-${stamp}@example.test`);
    const db = prisma.forUser({ userId });
    const chat = await db.conversation.create({ data: { userId, title: 'Pay', useSavedLogins: true, confirmRiskyActions: false } });
    const run = await db.run.create({ data: { userId, conversationId: chat.id, trigger: 'chat', goal: 'Pay' } });
    const a = scriptedAi([[lookup, signIn(), pay]]);
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    await runnerOf(fabric, a.ai, secretsSeam().seam).advance(run.id, userId, null);
    expect(a.outputs[2]).not.toMatch(/Refused/);
  });

  it('the first use tells the model, once, that the server now asks before a commitment', async () => {
    const o = await owner('unattended-line');
    const a = scriptedAi([[lookup, signIn()], [finish()]]);
    const run = await o.newRun({ trigger: 'api' });
    const runner = runnerOf(fakeSecretsFabric(LOGIN_PAGE), a.ai, secretsSeam().seam);
    await runner.advance(run.id, o.userId, null);
    expect(a.inputs[1] ?? '').toContain('nobody is watching');
  });
});

describe('saved logins: one notification per scheduled run', () => {
  it('a scheduled run that signed in notifies once, by site; a manual run does not', async () => {
    const o = await owner('notify');
    notifier.savedLoginUsed.mockClear();
    const a = scriptedAi([[lookup, signIn(), finish()]]);
    const run = await o.newRun({ trigger: 'schedule' });
    await runnerOf(fakeSecretsFabric(LOGIN_PAGE), a.ai, secretsSeam().seam).advance(run.id, o.userId, null);
    expect(notifier.savedLoginUsed).toHaveBeenCalledTimes(1);
    expect(notifier.savedLoginUsed.mock.calls[0]![2]).toEqual(['login.example.test']);

    notifier.savedLoginUsed.mockClear();
    const b = scriptedAi([[lookup, signIn(), finish()]]);
    const manual = await o.newRun({ trigger: 'manual' });
    await runnerOf(fakeSecretsFabric(LOGIN_PAGE), b.ai, secretsSeam().seam).advance(manual.id, o.userId, null);
    expect(notifier.savedLoginUsed).not.toHaveBeenCalled();
  });
});

describe('saved logins: crash safety', () => {
  it('a crash between the two fields does not type the username again, and a password that may be typed is not typed twice', async () => {
    const o = await owner('crash');
    const fabric = fakeSecretsFabric(LOGIN_PAGE);
    fabric.state.crashOn = 'password';
    const a = scriptedAi([[lookup, signIn()], [lookup, signIn(), credentials()]]);
    const run = await o.newRun();
    const runner = runnerOf(fabric, a.ai, secretsSeam().seam);

    // The process dies while the password is being typed: the job fails and is retried.
    await expect(runner.advance(run.id, o.userId, null)).rejects.toThrow('the process crashed');
    const saved = (await prisma.run.findFirstOrThrow({ where: { id: run.id } })).transcript as { savedLogins?: { attempt?: Record<string, unknown> } };
    expect(saved.savedLogins!.attempt).toMatchObject({ username: 'typed', password: 'typing' });
    // The phases are in the trace: before each field.
    const phases = await prisma.runStep.findMany({ where: { runId: run.id, action: 'saved_login_phase' }, orderBy: { seq: 'asc' } });
    expect(phases.map((s) => s.summary)).toEqual([
      "typing the username of the saved login 'Example login' (username p•••@example.test)",
      "typing the password of the saved login 'Example login' (username p•••@example.test)",
    ]);

    // The retry: the username is not typed again, the password is not typed blindly again, and the model is told.
    expect(await runner.advance(run.id, o.userId, null)).toBe('waiting_human');
    expect(fabric.typed().map((c) => c.field)).toEqual(['username', 'password']);
    expect(a.inputs[1]).toContain('cut off while it was typing');
    expect(a.outputs.at(-2)).toContain('cut off while typing this login');
    expect(a.outputs.at(-1)).toContain('Waiting for the person');
  });
});

describe('saved logins: old clients that send the deprecated fields (API, E58.10)', () => {
  const call = (token: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload === undefined ? {} : { payload: payload as object }) });

  it('a task or chat sent with useSavedLogins/useSavedIdentity off is accepted, the fields are ignored, and they read true; the old user settings are accepted', async () => {
    const { token } = await login(`saved-defaults-${stamp}@example.test`);
    const body = { name: 'Check', goal: 'Check the account' };
    const created = (await call(token, 'POST', '/api/tasks', body)).json<{ data: { id: string; useSavedLogins: boolean; useSavedIdentity: boolean; useSavedCards: boolean; unattendedPayments: string } }>().data;
    expect(created).toMatchObject({ useSavedLogins: true, useSavedIdentity: true, useSavedCards: false, unattendedPayments: 'ask' });
    const old = await call(token, 'POST', '/api/tasks', { ...body, useSavedLogins: false, useSavedIdentity: false });
    expect(old.statusCode).toBe(201);
    expect(old.json<{ data: { useSavedLogins: boolean; useSavedIdentity: boolean } }>().data).toMatchObject({ useSavedLogins: true, useSavedIdentity: true });

    const patched = await call(token, 'PATCH', `/api/tasks/${created.id}`, { useSavedLogins: false, useSavedIdentity: false, unattendedPayments: 'allow' });
    expect(patched.statusCode).toBe(200);
    expect(patched.json<{ data: { useSavedLogins: boolean; unattendedPayments: string } }>().data).toMatchObject({ useSavedLogins: true, useSavedIdentity: true, unattendedPayments: 'allow' });
    expect((await call(token, 'POST', '/api/tasks', { ...body, unattendedPayments: 'sometimes' })).statusCode).toBe(400);

    const chat = await call(token, 'POST', '/api/chats', { useSavedLogins: false, useSavedIdentity: false });
    expect(chat.json<{ data: { id: string; useSavedLogins: boolean; useSavedIdentity: boolean } }>().data).toMatchObject({ useSavedLogins: true, useSavedIdentity: true });
    const chatId = chat.json<{ data: { id: string } }>().data.id;
    const chatPatched = await call(token, 'PATCH', `/api/chats/${chatId}`, { useSavedLogins: false });
    expect(chatPatched.statusCode).toBe(200);
    expect(chatPatched.json<{ data: { useSavedLogins: boolean } }>().data.useSavedLogins).toBe(true);

    // The removed user settings are still accepted from an older client, and change nothing.
    expect((await call(token, 'PATCH', '/api/user-settings', { secrets: { defaultUseSavedLogins: true, agentUse: { enabled: false } } })).statusCode).toBe(200);
    expect((await call(token, 'POST', '/api/tasks', body)).json<{ data: { useSavedLogins: boolean } }>().data.useSavedLogins).toBe(true);
  });
});
