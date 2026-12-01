// "Save this login?" (E37.4b) against a real database: after the owner signs in by hand through a `credentials` card, the
// agent offers to save that login; on Save the FABRIC sends the password it still holds to the provider (here the fake Vault,
// contract 1.3), and the console stores none of it.
//
// What this proves: the offer is made once, after a sign-in the owner typed and the model saw succeed (never a failed one,
// never a saved-login one); Save reaches the fake Vault with the typed password and purpose `save_login` while no table of the
// console holds it; after the password's lifetime the card is "too late"; "Never for this site" suppresses later offers for
// that domain only; a taken name asks for another; a hosted app, a webhook, a notification action, the CLI and MCP cannot
// answer it; the run does not wait for it.
//
// E37.16 ("Save this sign-in" on the sign-in card itself): the card offers the choice whenever the owner's provider can save, even for a
// task that does not use saved logins; ticked, the sign-in is saved as soon as it works, before the run ends, with no second card; a
// failed sign-in saves nothing; unticked, nothing is saved and nothing is offered later; only the signed-in web and Android app may tick
// it. The separate card above stays for a sign-in answered where the box cannot be shown (`signedIn` answers on the CLI's channel).
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { AiService } from '@marinoscar/platform-api/ai';
import { UserSettingsService } from '@marinoscar/platform-api/settings';

import { ChatService } from '../src/chat/chat.service';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { WebhookQuestionChannel } from '../src/questions/channels/webhook.channel';
import { QuestionEvents } from '../src/questions/question-events';
import { SAVE_LOGIN_PROMPT, QuestionsService, type QuestionView } from '../src/questions/questions.service';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { RunSecretsService } from '../src/secrets/run-secrets.service';
import { SaveLoginService } from '../src/secrets/save-login.service';
import { SecretsEvents } from '../src/secrets/secrets.events';
import { TasksService } from '../src/tasks/tasks.service';
import { fakeSecretsFabric, type SecretsFabric } from './support/fake-secrets-fabric';
import { startFakeVault, type FakeVault } from './support/fake-vault';

let app: NestFastifyApplication;
let prisma: PrismaService;
let vault: FakeVault;
const stamp = `${Date.now()}`;
// A real top-level domain: the registrable domain of an invented `.test` host is the host itself (it is not on the public suffix list).
const ORIGIN = 'https://login.example.com';
const LOGIN_PAGE = `${ORIGIN}/signin`;
const USERNAME = 'person-a@example.test';
/** The password the owner types: a canary the console must never hold. */
const PASSWORD = `CANARY-typed-by-hand-${stamp}-7c1d9e`;
const WRITE_SCOPES = ['vault:items_read', 'vault:items_fill', 'vault:items_write'];

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  prisma = app.get(PrismaService);
  vault = await startFakeVault();
});
afterAll(async () => {
  await vault?.stop();
  await app?.close();
});

async function login(email: string): Promise<{ userId: string; token: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { userId: me.json<{ data: { id: string } }>().data.id, token };
}

type Call = [name: string, args: Record<string, unknown>];
/** A step of a script: a tool call, or something that happens on the page between two calls. */
type Step = Call | (() => void | Promise<void>);
type Tools = { tool: { name: string }; execute: (a: unknown, c: unknown) => Promise<unknown> }[];

/** A model that makes the scripted tool calls, one script per round. */
function scriptedAi(scripts: Step[][]) {
  const outputs: string[] = [];
  const toolNames: string[][] = [];
  const runTools = jest.fn(async (req: { tools: Tools; onStep?: (s: unknown) => void }) => {
    toolNames.push(req.tools.map((t) => t.tool.name));
    const script = scripts.shift() ?? [];
    let step = 0;
    for (const entry of script) {
      if (typeof entry === 'function') {
        await entry();
        continue;
      }
      const [name, args] = entry;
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
  return { ai: { forUser: () => ({ runTools }) } as unknown as AiService, outputs, toolNames };
}

const credentials: Call = ['request_human', { kind: 'login', prompt: 'Sign in to Example', input: 'credentials', choices: null, options: null, remember_label: null }];
const typeUser: Call = ['type_text', { selector: '#user', text: USERNAME, submit: false }];
const typePassword: Call = ['type_handoff_secret', { selector: '#pw', submit: true, parameter: null }];
const propose = (name = 'Example sign-in'): Call => ['propose_saving_login', { name }];
const finish: Call = ['finish', { success: true, result: 'Done.' }];

const notifier = { finished: jest.fn(), needsYou: jest.fn(), started: jest.fn(), savedLoginUsed: jest.fn(), savedApprovalsUsed: jest.fn() };

/** One owner's world: the in-memory fabric (holding the password as the real one does), the real broker and the Save carried out through them. */
function world(opts: { supported?: boolean; page?: string; provider?: 'vault' | 'builtin'; prepared?: string } = {}) {
  const fabric: SecretsFabric = fakeSecretsFabric(opts.page ?? LOGIN_PAGE);
  // The owner's active provider (#712): their Vault unless a test chose the built-in store.
  const policy: { provider: 'vault' | 'builtin'; activeProvider: jest.Mock } = { provider: opts.provider ?? 'vault', activeProvider: jest.fn(async (): Promise<'vault' | 'builtin'> => policy.provider) };
  fabric.state.vault = { baseUrl: vault.baseUrl, token: vault.directAccessToken(WRITE_SCOPES) };
  const questions = new QuestionsService(prisma, fabric.client, { enqueue: async () => undefined } as never, new QuestionEvents());
  const registrar = { ensureRegistered: jest.fn(async () => 'registered') };
  const connection = { recordOutcome: jest.fn(async () => undefined) };
  const saveLogins = new SaveLoginService(prisma, policy as never, connection as never, undefined as never, undefined as never, registrar as never, fabric.client, app.get(SecretsEvents, { strict: false }), { get: () => questions } as never, app.get(UserSettingsService, { strict: false }));
  saveLogins.onModuleInit();
  const supported = jest.fn(async () => opts.supported ?? true);
  // E58.23: a card that offers "Save this login" saves on entry. The separate "Save this login?" card (still made when a name is taken
  // twice) is exercised by sign-ins whose card offered no save: `cardOffer: false`.
  const state = { cardOffer: true };
  const seam = {
    prepare: async () => opts.prepared ?? 'registered',
    outcome: async () => undefined,
    saveLoginSupported: supported,
    proposeSaveLogin: (userId: string, args: Parameters<SaveLoginService['propose']>[1]) => saveLogins.propose(userId, args),
    saveOfferFor: (userId: string, url: string | null) => (state.cardOffer ? saveLogins.offerFor(userId, url) : Promise.resolve(null)),
    // `cardOffer: false` also stands for a save on entry that could not be made (E58.24: the store was down), so the separate card is offered.
    saveSignIn: (userId: string, args: Parameters<SaveLoginService['saveTicked']>[1]) =>
      state.cardOffer ? saveLogins.saveTicked(userId, args) : Promise.resolve({ outcome: 'failed' as const, site: 'login.example.com', provider: 'vault' as const, reason: 'SAVE_UNAVAILABLE' }),
  } as unknown as RunSecretsService;
  const runnerWith = (ai: AiService) => {
    const r = new GoalRunnerService(prisma, app.get(TasksService), fabric.client, ai, notifier as never, questions);
    r.secrets = seam;
    return r;
  };
  return { fabric, questions, registrar, connection, saveLogins, supported, runnerWith, policy, state };
}
type World = ReturnType<typeof world>;

/** An owner with a task that may use saved logins. */
async function owner(label: string) {
  const { userId, token } = await login(`savelogin-${label}-${stamp}@example.test`);
  const db = prisma.forUser({ userId });
  const task = await db.task.create({ data: { userId, name: `Sign in ${label}`, goal: 'Check the account', useSavedLogins: true, confirmRiskyActions: false } });
  const newRun = (data: Record<string, unknown> = {}) => db.run.create({ data: { userId, taskId: task.id, goal: 'Check the account', ...data } });
  return { userId, token, db, task, newRun };
}
type Owner = Awaited<ReturnType<typeof owner>>;

/**
 * The owner signs in by hand: the agent asks with a `credentials` card, the owner answers it (the password goes to the fabric,
 * which holds it), the agent types it and says it is signed in. Returns the run and the card that was offered, if any.
 */
async function signedIn(o: Owner, w: World, opts: { name?: string; calls?: Step[]; channel?: string } = {}) {
  w.state.cardOffer = false;
  const run = await o.newRun();
  const first = scriptedAi([[credentials]]);
  const runner = w.runnerWith(first.ai);
  expect(await runner.advance(run.id, o.userId, null)).toBe('waiting_human');
  // The CLI cannot show "Save this sign-in" (E37.16): a sign-in answered there is offered on the separate card, as before.
  await w.questions.answerRun({ id: o.userId }, run.id, { outcome: 'completed', value: USERNAME, secret: PASSWORD }, { channel: opts.channel ?? 'cli' });
  const second = scriptedAi([[typeUser, typePassword, ...(opts.calls ?? [propose(opts.name)]), finish]]);
  expect(await w.runnerWith(second.ai).advance(run.id, o.userId, null)).toBe('succeeded');
  const card = await prisma.question.findFirst({ where: { runId: run.id, input: 'save_login' } });
  return { run, card, outputs: second.outputs, first, second };
}

/** Every table of the console that holds `marker` anywhere in a row: a scan of the whole database. */
async function tablesHolding(marker: string): Promise<string[]> {
  const tables = await prisma.$queryRawUnsafe<{ table_name: string }[]>(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`);
  const found: string[] = [];
  for (const { table_name } of tables) {
    const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${table_name}" t WHERE t::text LIKE $1`, `%${marker}%`);
    if ((rows[0]?.n ?? 0) > 0) found.push(table_name);
  }
  return found;
}

const rejected = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    const r = e as { status?: number; getStatus?: () => number; getResponse?: () => { code?: string; message?: string } };
    return { status: r.getStatus?.() ?? r.status, ...(r.getResponse?.() ?? {}) };
  }
  throw new Error('expected a rejection');
};

describe('offering to save a sign-in the owner typed', () => {
  it('offers it once, after the model saw the sign-in succeed; the card names the site, the name and the username, and the run does not wait for it', async () => {
    const o = await owner('offer');
    const w = world();
    const { run, card, outputs, first, second } = await signedIn(o, w, { calls: [propose('Example sign-in'), propose('Again')] });

    // The tool exists only because a Vault with the write scope speaks contract 1.3, and the `credentials` card asked the fabric to keep the password.
    expect(first.toolNames[0]).toContain('request_human');
    expect(second.toolNames[0]).toContain('propose_saving_login');
    expect([...w.fabric.handoffs.values()][0]).toMatchObject({ input: 'credentials', offerSave: true });

    expect(outputs).toEqual(['ok', 'Typed the secret.', 'Offered; the owner decides. The run does not wait for the answer.', 'Already offered for this sign-in.', 'Finished.']);
    // One card, not blocking: the run finished with it still pending.
    expect(await prisma.question.count({ where: { runId: run.id, input: 'save_login' } })).toBe(1);
    expect(card).toMatchObject({ input: 'save_login', kind: 'login', blocking: false, status: 'pending', prompt: SAVE_LOGIN_PROMPT, runId: run.id });
    expect((await prisma.run.findFirstOrThrow({ where: { id: run.id } })).status).toBe('succeeded');
    // What it holds: the site the sign-in page was on as the fabric reported it, the owner's username, the suggested name. Not the password.
    expect(card!.proposal).toMatchObject({ site: 'login.example.com', origin: ORIGIN, domain: 'example.com', name: 'Example sign-in', username: USERNAME, provider: 'vault' });
    expect(JSON.stringify(card)).not.toContain(PASSWORD);
    // It lives while the fabric holds the password: ten minutes after the answer.
    const answered = (await prisma.question.findFirstOrThrow({ where: { runId: run.id, input: 'credentials' } })).answeredAt!;
    expect(card!.expiresAt.getTime() - answered.getTime()).toBeGreaterThan(9 * 60_000);
    expect(card!.expiresAt.getTime() - answered.getTime()).toBeLessThanOrEqual(10 * 60_000 + 5_000);
    // The view the card is drawn from carries the facts and not the fabric's handoff.
    const view = await w.questions.get(o.userId, card!.id);
    expect(view).toMatchObject({ input: 'save_login', blocking: false, saveLogin: { site: 'login.example.com', domain: 'example.com', name: 'Example sign-in', username: USERNAME } });
    expect(JSON.stringify(view)).not.toContain(String((card!.proposal as { handoffId: string }).handoffId));
    // Nothing was saved by offering.
    expect(w.fabric.saves).toEqual([]);
    expect(vault.logins.find((l) => l.name === 'Example sign-in')).toBeUndefined();
  });

  it('never offers a sign-in that failed (the page still asks for a password), and offers it once the page moved on', async () => {
    const o = await owner('failed');
    const w = world();
    w.fabric.page.passwordShown = true;
    const { run, card, outputs } = await signedIn(o, w, {
      calls: [propose(), () => void (w.fabric.page.passwordShown = false), propose()],
    });
    // The first call is refused and is not "the offer": the model may call again once it sees the account.
    expect(outputs[2]).toMatch(/still shows a password field/);
    expect(outputs[3]).toMatch(/^Offered/);
    expect(card).not.toBeNull();
    expect(await prisma.question.count({ where: { runId: run.id, input: 'save_login' } })).toBe(1);

    // A sign-in that never gets past the form is never offered.
    const failed = world();
    failed.fabric.page.passwordShown = true;
    const second = await signedIn(await owner('failed2'), failed);
    expect(second.outputs[2]).toMatch(/still shows a password field/);
    expect(second.card).toBeNull();
  });

  // #1179: the offer no longer depends on the model remembering to make it.
  it('no "Save this login?" card is made by the host at the end of a run (E58.23: the sign-in card decides)', async () => {
    const o = await owner('atend-none');
    const w = world();
    const { card } = await signedIn(o, w, { calls: [] });
    expect(card).toBeNull();
  });

  it('never offers a sign-in the agent did not type from the owner\'s card: a saved-login sign-in, or nothing at all', async () => {
    const o = await owner('saved');
    const w = world();
    const run = await o.newRun();
    const a = scriptedAi([[['saved_logins', {}], ['sign_in_with_saved_login', { ref: 'login-1', username_selector: '#user', password_selector: '#pw', submit: true }], propose(), finish]]);
    expect(await w.runnerWith(a.ai).advance(run.id, o.userId, null)).toBe('succeeded');
    expect(a.outputs[2]).toMatch(/^Nothing to offer/);
    expect(await prisma.question.count({ where: { runId: run.id, input: 'save_login' } })).toBe(0);
    expect(w.fabric.handoffs.size).toBe(0);
  });

  it('is not offered, and the fabric is not asked to keep the password, without a Vault that can save (no write scope, or older than contract 1.3)', async () => {
    const o = await owner('unsupported');
    const w = world({ supported: false });
    const run = await o.newRun();
    const a = scriptedAi([[credentials]]);
    expect(await w.runnerWith(a.ai).advance(run.id, o.userId, null)).toBe('waiting_human');
    expect(a.toolNames[0]).not.toContain('propose_saving_login');
    expect([...w.fabric.handoffs.values()][0]).toMatchObject({ input: 'credentials' });
    expect([...w.fabric.handoffs.values()][0]).not.toHaveProperty('offerSave');
    // No "Save this sign-in" on the card either.
    expect((await prisma.question.findFirstOrThrow({ where: { runId: run.id, input: 'credentials' } })).proposal).toBeNull();
  });

  it('puts the card in the thread of the chat whose run signed in', async () => {
    const { userId } = await login(`savelogin-chat-${stamp}@example.test`);
    const chat = await app.get(ChatService, { strict: false }).create(userId, {});
    await prisma.conversation.update({ where: { id: chat.id }, data: { useSavedLogins: true } });
    const w = world();
    w.state.cardOffer = false;
    const run = await prisma.forUser({ userId }).run.create({ data: { userId, conversationId: chat.id, goal: 'Check the account' } });
    expect(await w.runnerWith(scriptedAi([[credentials]]).ai).advance(run.id, userId, null)).toBe('waiting_human');
    await w.questions.answerRun({ id: userId }, run.id, { outcome: 'completed', value: USERNAME, secret: PASSWORD }, { channel: 'cli' });
    await w.runnerWith(scriptedAi([[typeUser, typePassword, propose(), finish]]).ai).advance(run.id, userId, null);
    const card = await prisma.question.findFirstOrThrow({ where: { runId: run.id, input: 'save_login' } });
    expect(card.conversationId).toBe(chat.id);
    const message = await prisma.chatMessage.findFirstOrThrow({ where: { conversationId: chat.id, kind: 'memory' } });
    expect(message.meta).toEqual({ questionId: card.id, card: 'save_login' });
    expect(message.text).toBe('Offered to save the sign-in for login.example.com');
  });
});

describe('Save', () => {
  it('sends the password the fabric still holds to the provider, and the console stores none of it', async () => {
    const o = await owner('save');
    const w = world();
    const { run, card } = await signedIn(o, w);
    const before = vault.requests.length;

    const view = await w.questions.answer({ id: o.userId }, card!.id, { outcome: 'completed', saveLogin: { name: 'Example sign-in (mine)' } }, { channel: 'web' });
    expect(view).toMatchObject({ status: 'answered', input: 'save_login', response: { outcome: 'completed', savedAs: 'Example sign-in (mine)', channel: 'web', valueWithheld: false } });

    // The registration was renewed first (the run that held it is over), then the fabric was asked: ids and names, never a value.
    expect(w.registrar.ensureRegistered).toHaveBeenCalledWith(o.userId, { force: true });
    expect(w.fabric.saves).toEqual([{ owner: o.userId, provider: 'vault', handoffId: (card!.proposal as { handoffId: string }).handoffId, name: 'Example sign-in (mine)', origin: ORIGIN, runId: run.id, clientLabel: 'Hexactra' }]);
    expect(JSON.stringify(w.fabric.request.mock.calls.filter((c) => String(c[1]).endsWith('/save-login')))).not.toContain(PASSWORD);

    // The fake Vault got the login: the owner's name and username, bound to the sign-in page's origin, the password they typed, opened to agents, with purpose save_login.
    const saved = vault.logins.find((l) => l.name === 'Example sign-in (mine)')!;
    expect(saved).toMatchObject({ username: USERNAME, password: PASSWORD, origins: [ORIGIN], open: true });
    const creates = vault.requests.slice(before).filter((r) => r.method === 'POST' && r.path === '/api/agent/v1/credentials');
    expect(creates).toEqual([expect.objectContaining({ status: 201, params: { origin: ORIGIN, purpose: 'save_login' } })]);

    // The offer was used: pressing Save again is a settled question, and the fabric is not asked again.
    expect((await rejected(w.questions.answer({ id: o.userId }, card!.id, { outcome: 'completed', saveLogin: { name: 'Twice' } }, { channel: 'web' })))).toMatchObject({ status: 409, code: 'ALREADY_ANSWERED' });
    expect(w.fabric.saves).toHaveLength(1);

    // THE scan: no table of the console holds the password, the audit trail says what happened without it.
    expect(await tablesHolding(PASSWORD)).toEqual([]);
    const audit = await prisma.auditEvent.findMany({ where: { actorUserId: o.userId, action: { startsWith: 'secrets.login.' } } });
    expect(audit.map((a) => a.action).sort()).toEqual(['secrets.login.offered', 'secrets.login.saved']);
    expect(JSON.stringify(audit)).not.toMatch(new RegExp(`${PASSWORD}|${USERNAME}|Example sign-in`));
    expect(audit.find((a) => a.action === 'secrets.login.saved')!.meta).toEqual({ provider: 'vault', site: 'login.example.com' });
  });

  it('with the built-in store as the provider (#712): the card says so, Save sends it to the store through the fabric, and Vault is not touched', async () => {
    const o = await owner('builtin');
    const w = world({ provider: 'builtin' });
    const { card } = await signedIn(o, w);
    expect(card!.proposal).toMatchObject({ provider: 'builtin', origin: ORIGIN });
    const before = vault.requests.length;
    const view = await w.questions.answer({ id: o.userId }, card!.id, { outcome: 'completed', saveLogin: { name: 'Example sign-in' } }, { channel: 'web' });
    expect(view).toMatchObject({ status: 'answered', response: { outcome: 'completed', savedAs: 'Example sign-in' } });
    expect(w.fabric.saves).toEqual([expect.objectContaining({ owner: o.userId, provider: 'builtin', origin: ORIGIN, name: 'Example sign-in' })]);
    expect(vault.requests.length).toBe(before);
    expect(w.connection.recordOutcome).not.toHaveBeenCalled();
    expect(await tablesHolding(PASSWORD)).toEqual([]);
    const audit = await prisma.auditEvent.findMany({ where: { actorUserId: o.userId, action: 'secrets.login.saved' } });
    expect(audit.map((a) => a.meta)).toEqual([{ provider: 'builtin', site: 'login.example.com' }]);
  });

  it('the owner switched provider after the card was made: Save is SAVE_DISABLED, nothing goes anywhere, the card stays', async () => {
    const o = await owner('switched');
    const w = world({ provider: 'builtin' });
    const { card } = await signedIn(o, w);
    w.policy.provider = 'vault';
    expect(await rejected(w.questions.answer({ id: o.userId }, card!.id, { outcome: 'completed', saveLogin: { name: 'Example sign-in' } }, { channel: 'web' }))).toMatchObject({ status: 409, code: 'SAVE_DISABLED' });
    expect(w.fabric.saves).toEqual([]);
    expect((await prisma.question.findFirstOrThrow({ where: { id: card!.id } })).status).toBe('pending');
  });

  it('a name the owner already has asks for another name and keeps the card; the password is still held for the second try', async () => {
    const o = await owner('taken');
    const w = world();
    const { card } = await signedIn(o, w);
    const taken = await rejected(w.questions.answer({ id: o.userId }, card!.id, { outcome: 'completed', saveLogin: { name: 'Shop login' } }, { channel: 'web' }));
    expect(taken).toMatchObject({ status: 409, code: 'SAVE_NAME_TAKEN' });
    expect(taken.message).toMatch(/Choose another name/);
    expect(await prisma.question.findFirstOrThrow({ where: { id: card!.id } })).toMatchObject({ status: 'pending', response: null, answeredAt: null });
    expect(vault.logins.filter((l) => l.name === 'Shop login')).toHaveLength(1);
    // Another name works, with the same password.
    const done = await w.questions.answer({ id: o.userId }, card!.id, { outcome: 'completed', saveLogin: { name: `Shop login ${stamp}` } }, { channel: 'web' });
    expect(done.status).toBe('answered');
    expect(vault.logins.find((l) => l.name === `Shop login ${stamp}`)!.password).toBe(PASSWORD);
    expect(w.fabric.saves).toHaveLength(2);
  });

  it('too late once the fabric no longer holds the password: the card says so, nothing is saved, and it is offered at the next sign-in', async () => {
    const o = await owner('late');
    const w = world();
    const { card } = await signedIn(o, w);
    // The fabric dropped it (its ten minutes passed, or it restarted) before the question's own deadline.
    const h = [...w.fabric.handoffs.values()][0]!;
    h.offer!.expiresAt = Date.now() - 1;
    const count = vault.logins.length;
    const late = await rejected(w.questions.answer({ id: o.userId }, card!.id, { outcome: 'completed', saveLogin: { name: 'Too late sign-in' } }, { channel: 'web' }));
    expect(late).toMatchObject({ status: 409, code: 'SAVE_TOO_LATE', message: 'Too late to save this time; it will be offered at the next sign-in.' });
    expect(vault.logins).toHaveLength(count);
    // Settled as expired, so the card reads "too late", not as a question still waiting.
    expect(await prisma.question.findFirstOrThrow({ where: { id: card!.id } })).toMatchObject({ status: 'expired', response: null });
    expect((await w.questions.get(o.userId, card!.id)).status).toBe('expired');

    // And when the question's own deadline passes, a late press is an expired question.
    const o2 = await owner('late2');
    const w2 = world();
    const second = await signedIn(o2, w2);
    await prisma.question.update({ where: { id: second.card!.id }, data: { expiresAt: new Date(Date.now() - 1_000) } });
    expect(await rejected(w2.questions.answer({ id: o2.userId }, second.card!.id, { outcome: 'completed', saveLogin: { name: 'Late' } }, { channel: 'web' }))).toMatchObject({ status: 409, code: 'QUESTION_EXPIRED' });
    expect(w2.fabric.saves).toEqual([]);
    expect((await w2.questions.get(o2.userId, second.card!.id)).status).toBe('expired');
  });

  it('says what to do when the Vault refuses (the connection, the switch, the permission) and keeps the card to try again', async () => {
    const o = await owner('refused');
    const w = world();
    const { card } = await signedIn(o, w);
    const cases: [string, number, string, RegExp][] = [
      ['unauthorized', 502, 'SAVE_RECONNECT', /Reconnect it/],
      ['disabled', 422, 'SAVE_DISABLED', /switched off/],
      ['unavailable', 502, 'SAVE_UNAVAILABLE', /could not be reached/],
      ['refused', 422, 'SAVE_REFUSED', /save and change logins.*1\.3/],
    ];
    for (const [code, status, expected, words] of cases) {
      w.fabric.state.failSave = { status, code };
      const e = await rejected(w.questions.answer({ id: o.userId }, card!.id, { outcome: 'completed', saveLogin: { name: 'Example sign-in' } }, { channel: 'web' }));
      expect(e).toMatchObject({ code: expected });
      expect(e.message).toMatch(words);
      expect((await prisma.question.findFirstOrThrow({ where: { id: card!.id } })).status).toBe('pending');
    }
    // A registration that cannot be renewed: the owner is told to reconnect.
    w.fabric.state.failSave = null;
    w.registrar.ensureRegistered.mockResolvedValueOnce('needs_reconnect');
    expect(await rejected(w.questions.answer({ id: o.userId }, card!.id, { outcome: 'completed', saveLogin: { name: 'Example sign-in' } }, { channel: 'web' }))).toMatchObject({ code: 'SAVE_RECONNECT' });
    // And the sign-in can still be saved once the Vault answers.
    expect((await w.questions.answer({ id: o.userId }, card!.id, { outcome: 'completed', saveLogin: { name: `Recovered ${stamp}` } }, { channel: 'web' })).status).toBe('answered');
    expect(vault.logins.find((l) => l.name === `Recovered ${stamp}`)!.password).toBe(PASSWORD);
    expect(w.connection.recordOutcome).toHaveBeenCalledWith(o.userId, { ok: false, code: 'UNAUTHORIZED' });
  });
});

describe('Not now and "Never for this site"', () => {
  it('Not now declines this offer only: nothing is saved and nothing is remembered', async () => {
    const o = await owner('notnow');
    const w = world();
    const { card } = await signedIn(o, w);
    const view = await w.questions.answer({ id: o.userId }, card!.id, { outcome: 'cancelled' }, { channel: 'web' });
    expect(view).toMatchObject({ status: 'cancelled', response: { outcome: 'cancelled' } });
    expect(view.response).not.toHaveProperty('neverForSite');
    expect(w.fabric.saves).toEqual([]);
    const row = await prisma.userSettings.findUnique({ where: { userId: o.userId } });
    expect(JSON.stringify(row?.value ?? {})).not.toContain('neverSaveLoginSites');
    // The next sign-in on the same site is offered again.
    const again = await signedIn(o, world());
    expect(again.card).not.toBeNull();
  });

  it('"Never for this site" is remembered per owner and registrable domain: no later offer on that domain, any other domain and any other owner still get one', async () => {
    const o = await owner('never');
    const w = world();
    const { card } = await signedIn(o, w);
    const view = await w.questions.answer({ id: o.userId }, card!.id, { outcome: 'cancelled', neverForSite: true }, { channel: 'web' });
    expect(view).toMatchObject({ status: 'cancelled', response: { outcome: 'cancelled', neverForSite: true } });
    expect(w.fabric.saves).toEqual([]);
    expect((await prisma.userSettings.findUniqueOrThrow({ where: { userId: o.userId } })).value).toMatchObject({ secrets: { neverSaveLoginSites: ['example.com'] } });
    expect(await prisma.auditEvent.count({ where: { actorUserId: o.userId, action: 'secrets.login.never_for_site' } })).toBe(1);

    // The same site again (another subdomain of the registrable domain too): the model is told, and no card is made.
    for (const page of [LOGIN_PAGE, 'https://accounts.example.com/login']) {
      const w2 = world({ page });
      const again = await signedIn(o, w2);
      expect(again.outputs[2]).toBe('The owner chose never to be asked to save a login for this site. Do not offer again.');
      expect(again.card).toBeNull();
    }
    // Another registrable domain of the same owner is still offered.
    const other = await signedIn(o, world({ page: 'https://signin.another-site.org/login' }));
    expect(other.card).toMatchObject({ status: 'pending' });
    expect((other.card!.proposal as { domain: string }).domain).toBe('another-site.org');
    // Another owner, the same site: still offered.
    const o2 = await owner('never-other');
    expect((await signedIn(o2, world())).card).not.toBeNull();
    // The owner can take the site off the list in their settings (a plain setting) and be asked again.
    await app.get(UserSettingsService, { strict: false }).patchSettings(o.userId, { secrets: { neverSaveLoginSites: [] } } as never);
    expect((await signedIn(o, world())).card).not.toBeNull();
  });
});

// E37.16: "Save this sign-in for <site>" on the sign-in card itself.
describe('"Save this sign-in" on the sign-in card', () => {
  /** A step between the typed password and `finish`: the run is still going when the sign-in is seen to work. */
  const lookAround: Call = ['type_text', { selector: '#search', text: 'statements', submit: false }];

  /** An owner whose task does NOT use saved logins: saving what the owner types does not depend on it. */
  async function plainOwner(label: string) {
    const o = await owner(label);
    await o.db.task.update({ where: { id: o.task.id }, data: { useSavedLogins: false } });
    return o;
  }

  /** Asks for the sign-in and returns the card the owner sees. */
  async function asked(o: Owner, w: World) {
    const run = await o.newRun();
    const first = scriptedAi([[credentials]]);
    expect(await w.runnerWith(first.ai).advance(run.id, o.userId, null)).toBe('waiting_human');
    const q = await prisma.question.findFirstOrThrow({ where: { runId: run.id, input: 'credentials' } });
    return { run, q, first };
  }

  /** The owner answers the card on `channel` (the web app by default), ticking "Save this sign-in" or not, and the run goes on with `calls`. */
  async function answeredAndRan(o: Owner, w: World, opts: { tick?: boolean | { name: string }; channel?: string; calls?: Step[] } = {}) {
    const { run, q, first } = await asked(o, w);
    await w.questions.answer({ id: o.userId }, q.id, { outcome: 'completed', value: USERNAME, secret: PASSWORD, ...(opts.tick !== undefined ? { saveLogin: opts.tick } : {}) }, { channel: opts.channel ?? 'web' });
    const second = scriptedAi([[typeUser, typePassword, ...(opts.calls ?? [lookAround, finish])]]);
    const status = await w.runnerWith(second.ai).advance(run.id, o.userId, null);
    return { run, q, first, second, status };
  }

  it('is offered whenever the provider can save, even for a task stored with the deprecated saved-logins switch off (the built-in store chosen): the card names the site and the store, the fabric keeps the password and the session is the owner\'s', async () => {
    const o = await plainOwner('card-offer');
    const w = world({ provider: 'builtin' });
    const { q, first } = await asked(o, w);
    expect(w.supported).toHaveBeenCalledWith(o.userId);
    // The saved-login tools are offered too since E58.10 (no task switch); saving what the owner types is possible alongside.
    expect(first.toolNames[0]).toContain('sign_in_with_saved_login');
    expect([...w.fabric.handoffs.values()][0]).toMatchObject({ input: 'credentials', offerSave: true });
    // The fabric gives the kept password only to the owner of the sign-in's session.
    expect(w.fabric.sessions[0]).toMatchObject({ owner_id: o.userId });
    const view = await w.questions.get(o.userId, q.id);
    expect(view).toMatchObject({ input: 'credentials', saveOffer: { site: 'login.example.com', provider: 'builtin' } });
    // The Inbox item carries it too (the console's own card).
    const inbox = await app.inject({ method: 'GET', url: '/api/inbox', headers: { authorization: `Bearer ${o.token}` } });
    expect(inbox.json<{ data: { questionId: string; saveOffer?: unknown }[] }>().data.find((i) => i.questionId === q.id)).toMatchObject({ saveOffer: { site: 'login.example.com', provider: 'builtin' } });
  });

  it('E58.23, the owner\'s Marriott run: the built-in store by default, no saved login, a sign-in on an https page while the fabric refuses every action during the handoff: the card offers Save, and ticked, the login goes to the built-in store once the sign-in works', async () => {
    const o = await plainOwner('card-marriott');
    // Root cause (run 594e8ec7): the card's site was read from the browser AFTER the handoff opened; the fabric refuses `tabs` then
    // (409 handoff_pending, as this fake now does), so the card had no saveOffer and the run fell back to a "Save this login?" card at its end.
    const w = world({ provider: 'builtin', page: 'https://www.marriott.com/loyalty/earn.mi' });
    const { run, q, status } = await answeredAndRan(o, w, { tick: true });
    expect(status).toBe('succeeded');
    expect(await w.questions.get(o.userId, q.id)).toMatchObject({ saveOffer: { site: 'www.marriott.com', provider: 'builtin' } });
    expect(w.fabric.saves).toEqual([expect.objectContaining({ owner: o.userId, provider: 'builtin', handoffId: q.handoffId, origin: 'https://www.marriott.com', name: 'www.marriott.com' })]);
    const steps = await prisma.runStep.findMany({ where: { runId: run.id, action: { in: ['save_sign_in', 'propose_saving_login'] } } });
    expect(steps.map((x) => [x.action, x.summary])).toEqual([['save_sign_in', 'Saved the sign-in for www.marriott.com to the built-in store']]);
    expect(await prisma.question.count({ where: { runId: run.id, input: 'save_login' } })).toBe(0);
  });

  it('ticked, with the built-in store: saved right after the sign-in works, before the run ends, under the site\'s name; no "Save this login?" card; no table holds the password', async () => {
    const o = await plainOwner('card-builtin');
    const w = world({ provider: 'builtin' });
    let savesBeforeEnd = -1;
    const { run, q, status, second } = await answeredAndRan(o, w, { tick: true, calls: [lookAround, () => void (savesBeforeEnd = w.fabric.saves.length), propose(), finish] });
    expect(status).toBe('succeeded');
    // Saved on the step after the sign-in, while the run was still going.
    expect(savesBeforeEnd).toBe(1);
    expect(w.fabric.saves).toEqual([{ owner: o.userId, provider: 'builtin', handoffId: q.handoffId, name: 'login.example.com', origin: ORIGIN, runId: run.id, clientLabel: 'Hexactra' }]);
    // The provider was registered for the save (this run did not use saved logins, so it had not been).
    expect(w.registrar.ensureRegistered).toHaveBeenCalledWith(o.userId, { force: true });
    // The model is told it was decided on the card; no second card, now or at the end.
    expect(second.outputs).toContain('The sign-in was saved as soon as it was typed. Do not offer it again.');
    expect(await prisma.question.count({ where: { runId: run.id, input: 'save_login' } })).toBe(0);
    // One step says so, with the site and the store only.
    const steps = await prisma.runStep.findMany({ where: { runId: run.id, action: 'save_sign_in' } });
    expect(steps).toEqual([expect.objectContaining({ ok: true, summary: 'Saved the sign-in for login.example.com to the built-in store' })]);
    expect(JSON.stringify(steps)).not.toContain(USERNAME);
    // The sign-in's answer says it was ticked and saved; no value.
    expect((await w.questions.get(o.userId, q.id)).response).toMatchObject({ saveRequested: true, savedAs: 'login.example.com', valueWithheld: true });
    const audit = await prisma.auditEvent.findMany({ where: { actorUserId: o.userId, action: { startsWith: 'secrets.login.' } } });
    expect(audit.map((a) => [a.action, a.meta])).toEqual([['secrets.login.saved', { provider: 'builtin', site: 'login.example.com' }]]);
    expect(await tablesHolding(PASSWORD)).toEqual([]);
  });

  it('ticked, with a Vault: the fake Vault gets the login (the typed password, purpose save_login); a taken name is saved as "<name> (2)"', async () => {
    const o = await plainOwner('card-vault');
    const w = world();
    const before = vault.requests.length;
    const { status } = await answeredAndRan(o, w, { tick: { name: 'Shop login' } });
    expect(status).toBe('succeeded');
    // "Shop login" is taken in the Vault: the second try is "Shop login (2)", with the same password.
    expect(w.fabric.saves.map((x) => x.name)).toEqual(['Shop login', 'Shop login (2)']);
    expect(vault.logins.find((l) => l.name === 'Shop login (2)')).toMatchObject({ username: USERNAME, password: PASSWORD, origins: [ORIGIN] });
    expect(vault.requests.slice(before).filter((r) => r.method === 'POST' && r.path === '/api/agent/v1/credentials').map((r) => r.params)).toEqual([
      { origin: ORIGIN, purpose: 'save_login' },
      { origin: ORIGIN, purpose: 'save_login' },
    ]);
    expect(await tablesHolding(PASSWORD)).toEqual([]);
  });

  it('a name taken twice is offered on a "Save this login?" card for the owner to rename (the password is still held)', async () => {
    const o = await plainOwner('card-taken');
    const w = world();
    const name = `Taken ${stamp}`;
    vault.logins.push({ ...vault.logins[0]!, id: '7f1c2e9a-0000-4000-8000-0000000000e1', name }, { ...vault.logins[0]!, id: '7f1c2e9a-0000-4000-8000-0000000000e2', name: `${name} (2)` });
    const { run, status } = await answeredAndRan(o, w, { tick: { name } });
    expect(status).toBe('succeeded');
    const card = await prisma.question.findFirstOrThrow({ where: { runId: run.id, input: 'save_login' } });
    expect(card.proposal).toMatchObject({ site: 'login.example.com', name, username: USERNAME });
    expect((await prisma.runStep.findFirstOrThrow({ where: { runId: run.id, action: 'save_sign_in' } })).summary).toMatch(/offered it on a "Save this login\?" card/);
    expect((await w.questions.answer({ id: o.userId }, card.id, { outcome: 'completed', saveLogin: { name: `Renamed ${stamp}` } }, { channel: 'web' })).status).toBe('answered');
    expect(vault.logins.find((l) => l.name === `Renamed ${stamp}`)!.password).toBe(PASSWORD);
  });

  it('E58.23: saved on entry, before the sign-in is known to work; a sign-in that then fails and asks again saves again from the new card (the store updates the login)', async () => {
    const o = await plainOwner('card-reentry');
    const w = world({ provider: 'builtin' });
    w.fabric.page.passwordShown = true;
    let savesAfterTyping = -1;
    const first = await answeredAndRan(o, w, { tick: true, calls: [() => void (savesAfterTyping = w.fabric.saves.length), ['finish', { success: false, result: 'Wrong password.' }]] });
    expect(first.status).not.toBe('succeeded');
    // Saved right after the typing, with the page still asking for a password.
    expect(savesAfterTyping).toBe(1);
    expect(await prisma.runStep.findMany({ where: { runId: first.run.id, action: 'save_sign_in' } })).toEqual([expect.objectContaining({ ok: true, summary: 'Saved the sign-in for login.example.com to the built-in store', args: { at: 'on_entry' } })]);
    // The next card for the same site, ticked: saved again (the built-in store updates the login of that origin and username:
    // secrets-store.db.spec.ts proves the update).
    w.fabric.page.passwordShown = false;
    const second = await answeredAndRan(o, w, { tick: true });
    expect(second.status).toBe('succeeded');
    expect(w.fabric.saves.map((x) => [x.handoffId, x.origin])).toEqual([
      [first.q.handoffId, ORIGIN],
      [second.q.handoffId, ORIGIN],
    ]);
    expect(await prisma.question.count({ where: { runId: { in: [first.run.id, second.run.id] }, input: 'save_login' } })).toBe(0);
    expect(await tablesHolding(PASSWORD)).toEqual([]);
  });

  it('unticked (saveLogin: false): nothing is saved, the model may not offer it, no card is made at the end, and a step says so (E58.24)', async () => {
    const o = await plainOwner('card-unticked');
    const w = world({ provider: 'builtin' });
    const { run, q, status, second } = await answeredAndRan(o, w, { tick: false, calls: [lookAround, propose(), finish] });
    expect(status).toBe('succeeded');
    expect(second.outputs).toContain('The owner chose on the sign-in card not to save it. Do not offer it.');
    expect(w.fabric.saves).toEqual([]);
    expect(await prisma.question.count({ where: { runId: run.id, input: 'save_login' } })).toBe(0);
    const steps = await prisma.runStep.findMany({ where: { runId: run.id, action: { in: ['save_sign_in', 'propose_saving_login'] } } });
    expect(steps.map((x) => [x.action, x.summary])).toEqual([['save_sign_in', 'Not saved: you unticked Save']]);
    expect((await w.questions.get(o.userId, q.id)).response).toMatchObject({ saveRequested: false });
  });

  it('the box is not a permission (E58.24): a channel that may not answer a sign-in is refused whatever it says about saving; the webhook route takes no sign-in', async () => {
    const o = await plainOwner('card-channels');
    const w = world({ provider: 'builtin' });
    const { q } = await asked(o, w);
    for (const channel of ['mcp-oauth', 'mcp-app', 'mcp-elicitation', 'webhook', 'notification']) {
      for (const saveLogin of [true, false]) {
        const e = await rejected(w.questions.answer({ id: o.userId }, q.id, { outcome: 'completed', value: USERNAME, secret: PASSWORD, saveLogin }, { channel }));
        expect({ channel, ...e }).toMatchObject({ status: 403, code: 'CHANNEL_NOT_ALLOWED' });
      }
    }
    expect(await prisma.question.findFirstOrThrow({ where: { id: q.id } })).toMatchObject({ status: 'pending', response: null });
    // The webhook's public route never takes a sign-in at all.
    const hook = await app.inject({ method: 'POST', url: `/api/questions/${q.id}/answer-by-token`, headers: { 'x-question-token': 'not-a-token' }, payload: { outcome: 'completed', value: USERNAME, secret: PASSWORD, saveLogin: true } });
    expect(hook.statusCode).toBe(401);
    // A sign-in card that offered no box (the provider cannot save) still takes the untick, and records it.
    const w2 = world({ supported: false });
    const other = await asked(await plainOwner('card-none'), w2);
    expect(other.q.proposal).toBeNull();
    const view = await w2.questions.answer({ id: other.q.ownerUserId }, other.q.id, { outcome: 'completed', value: USERNAME, secret: PASSWORD, saveLogin: false }, { channel: 'web' });
    expect(view.response).toMatchObject({ saveRequested: false });
    expect(w.fabric.saves).toEqual([]);
  });

  it('answered on a client that cannot show the box (the CLI): saved by default, on the server (E58.24); no card is made later', async () => {
    const o = await plainOwner('card-cli');
    const w = world({ provider: 'builtin' });
    const { run, status } = await answeredAndRan(o, w, { channel: 'cli' });
    expect(status).toBe('succeeded');
    expect(await prisma.question.count({ where: { runId: run.id, input: 'save_login' } })).toBe(0);
    expect(w.fabric.saves).toEqual([expect.objectContaining({ provider: 'builtin', origin: ORIGIN })]);
    const steps = await prisma.runStep.findMany({ where: { runId: run.id, action: 'save_sign_in' } });
    expect(steps.map((x) => x.summary)).toEqual(['Saved the sign-in for login.example.com to the built-in store']);
  });

  it('too late (the fabric no longer holds the password): nothing is saved, a step says so and the owner is told once', async () => {
    const o = await plainOwner('card-late');
    const w = world({ provider: 'builtin' });
    const { q } = await asked(o, w);
    await w.questions.answer({ id: o.userId }, q.id, { outcome: 'completed', value: USERNAME, secret: PASSWORD, saveLogin: true }, { channel: 'web' });
    // The fabric lost the copy (a restart) right as it was typed: the save on entry finds nothing to save.
    w.fabric.state.offerTtlMs = -1;
    const events = app.get(SecretsEvents, { strict: false });
    const told = jest.spyOn(events, 'signInNotSaved');
    expect(await w.runnerWith(scriptedAi([[typeUser, typePassword, lookAround, finish]]).ai).advance(q.runId!, o.userId, null)).toBe('succeeded');
    expect(told).toHaveBeenCalledTimes(1);
    expect(told).toHaveBeenCalledWith(o.userId, 'login.example.com');
    told.mockRestore();
    const step = await prisma.runStep.findFirstOrThrow({ where: { runId: q.runId!, action: 'save_sign_in' } });
    expect(step).toMatchObject({ ok: false, summary: expect.stringMatching(/^Not saved: too late.*the sign-in for login\.example\.com, the built-in store\); the next sign-in card saves it$/) });
    // The sign-in's answer says why it was not saved (a code, never a value).
    expect((await prisma.question.findFirstOrThrow({ where: { id: q.id } })).response).toMatchObject({ saveFailed: expect.any(String) });
    expect(await prisma.question.count({ where: { runId: q.runId!, input: 'save_login' } })).toBe(0);
  });
});

describe('the real wiring', () => {
  it('the secrets module registers how Save is carried out: a Save from the web app with the saved-logins switch off is a 409 SAVE_DISABLED that keeps the card, over HTTP', async () => {
    const o = await owner('wiring');
    const handoffId = '7f1c2e9a-0000-4000-8000-0000000000b9';
    const real = await app.get(QuestionsService, { strict: false }).createSaveLoginProposal(
      o.userId,
      { site: 'login.example.com', origin: ORIGIN, domain: 'example.com', name: 'Example sign-in', username: USERNAME, handoffId, provider: 'vault', valueExpiresAt: new Date(Date.now() + 9 * 60_000).toISOString() },
      { askedBy: 'run:x', proposalKey: `wiring-${stamp}` },
    );
    const res = await app.inject({ method: 'POST', url: `/api/questions/${real.id}/answer`, headers: { authorization: `Bearer ${o.token}` }, payload: { outcome: 'completed', saveLogin: { name: 'Example sign-in' }, channel: 'web' } });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string; message: string }>()).toMatchObject({ code: 'SAVE_DISABLED', message: expect.stringMatching(/switched off/) });
    expect((await prisma.question.findFirstOrThrow({ where: { id: real.id } })).status).toBe('pending');
    // An MCP-token caller claiming the web channel is recorded as `mcp` and refused; the card does not list for MCP either (the existing rule for owner cards).
    const view = await app.inject({ method: 'GET', url: '/api/questions', headers: { authorization: `Bearer ${o.token}` } });
    expect(view.json<{ data: { id: string; saveLogin: unknown }[] }>().data.find((q) => q.id === real.id)).toMatchObject({ saveLogin: { site: 'login.example.com' } });
  });
});

describe('who may answer the card', () => {
  async function pendingCard(label: string) {
    const o = await owner(label);
    const w = world();
    const { card } = await signedIn(o, w);
    return { o, w, card: card! };
  }

  it('a hosted app, a webhook, a notification action, MCP, the CLI and the REST API under another name cannot save or decline it; the card stays pending', async () => {
    const { o, w, card } = await pendingCard('channels');
    for (const channel of ['mcp-oauth', 'mcp-oauth.claude', 'mcp-app', 'mcp-elicitation', 'mcp', 'webhook', 'notification', 'cli', 'tui', 'api', 'unknown']) {
      for (const outcome of ['completed', 'cancelled'] as const) {
        const e = await rejected(w.questions.answer({ id: o.userId }, card.id, outcome === 'completed' ? { outcome, saveLogin: { name: 'X' } } : { outcome, neverForSite: true }, { channel }));
        expect({ channel, outcome, ...e }).toMatchObject({ status: 403, code: 'CHANNEL_NOT_ALLOWED' });
      }
    }
    expect(await prisma.question.findFirstOrThrow({ where: { id: card.id } })).toMatchObject({ status: 'pending', response: null });
    expect(w.fabric.saves).toEqual([]);
    expect(await prisma.userSettings.findUnique({ where: { userId: o.userId } }).then((r) => JSON.stringify(r?.value ?? {}))).not.toContain('neverSaveLoginSites');
  });

  it('over HTTP: another account cannot see or answer it, a hosted-app token cannot list it, and the web app can decline it; the webhook payload offers no way to answer and names nothing', async () => {
    const { o, w, card } = await pendingCard('http');
    // The owner, signed in, in the web app (the default REST channel is `api`, which is not a signed-in page: the web app says `web`).
    const as = (token: string) => ({ authorization: `Bearer ${token}` });
    const declinedFromApi = await app.inject({ method: 'POST', url: `/api/questions/${card.id}/cancel`, headers: as(o.token), payload: { channel: 'notification' } });
    expect(declinedFromApi.statusCode).toBe(403);
    expect(declinedFromApi.json<{ message: string }>().message).toMatch(/Saving a login is decided only in Hexactra, signed in.*notification button/);
    // The answer-by-token route is public and token-bound: nothing issues a token for this question, and it refuses a guess.
    const guess = await app.inject({ method: 'POST', url: `/api/questions/${card.id}/answer-by-token`, headers: { 'x-question-token': 'not-a-token' }, payload: { outcome: 'cancelled' } });
    expect(guess.statusCode).toBe(401);
    // The webhook and notification payloads carry no answer block, no value, no site and no name.
    const view: QuestionView = await w.questions.get(o.userId, card.id);
    const payload = await app.get(WebhookQuestionChannel, { strict: false }).askedPayload(view);
    expect(payload).not.toHaveProperty('answer');
    expect(JSON.stringify(payload)).not.toMatch(/example|person-a|login\.|username/i);
    // Another account: not found.
    const stranger = await login(`savelogin-stranger-${stamp}@example.test`);
    const read = await app.inject({ method: 'GET', url: `/api/questions/${card.id}`, headers: as(stranger.token) });
    expect(read.statusCode).toBe(404);
    const steal = await app.inject({ method: 'POST', url: `/api/questions/${card.id}/cancel`, headers: as(stranger.token), payload: { channel: 'web' } });
    expect(steal.statusCode).toBe(404);
    // The owner reads it, and declines it from the web app.
    const mine = await app.inject({ method: 'GET', url: `/api/questions/${card.id}`, headers: as(o.token) });
    expect(mine.json<{ data: { input: string; saveLogin: { site: string } } }>().data).toMatchObject({ input: 'save_login', saveLogin: { site: 'login.example.com' } });
    const inbox = await app.inject({ method: 'GET', url: '/api/inbox', headers: as(o.token) });
    expect(inbox.json<{ data: { questionId: string; input: string; blocking: boolean; saveLogin: { username: string } | null }[] }>().data.find((i) => i.questionId === card.id)).toMatchObject({ input: 'save_login', blocking: false, saveLogin: { username: USERNAME } });
    const declined = await app.inject({ method: 'POST', url: `/api/questions/${card.id}/cancel`, headers: as(o.token), payload: { channel: 'web' } });
    expect(declined.statusCode).toBe(200);
    expect(declined.json<{ data: { status: string } }>().data.status).toBe('cancelled');
  });
});
