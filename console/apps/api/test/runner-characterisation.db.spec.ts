// Characterisation of the goal runner (E38.5, #586): what the agent does, pinned at the boundary so the runner can be split without
// changing it. Scripted runs against a real database and an in-memory fabric record, as snapshots:
//   (a) the tool names, descriptions and JSON schemas offered to the model, per configuration,
//   (b) the exact model input text of each round (images shortened to a marker),
//   (c) the fabric actions sent,
//   (d) the run_steps rows,
//   (e) the final run row.
// The snapshots in __snapshots__/runner-characterisation.db.spec.ts.snap are committed before the split and must be byte-identical
// after it. A deliberate change to a prompt, a tool or a step text is NOT allowed in a refactor: fix the code, not the snapshot.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { AiService } from '@marinoscar/platform-api/ai';
import { z } from 'zod';

import { createApp } from '../src/main';
import { balancedSpec } from '../src/policies/builtin-policies';
import { PrismaService } from '../src/prisma/prisma.service';
import { QuestionEvents } from '../src/questions/question-events';
import { QuestionsService } from '../src/questions/questions.service';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { PolicyResolver } from '../src/policies/policy.resolver';
import { RunSecretsService } from '../src/secrets/run-secrets.service';
import { TasksService } from '../src/tasks/tasks.service';
import { fakeSecretsFabric, FIXTURE, type SecretsFabric } from './support/fake-secrets-fabric';
import { strictViolations } from './helpers/strict-schema';
import { FakeWebFetch, FakeWebSearch } from '@marinoscar/hexactra-web-agent/testing';
import { AgentFilesService } from '../src/agent-files/agent-files.service';
import { memoryObjects, withFileDownloads } from './support/fake-file-downloads';

let app: NestFastifyApplication;
let prisma: PrismaService;
const stamp = `${Date.now()}`;

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  prisma = app.get(PrismaService);
});
afterAll(async () => {
  await app?.close();
});

async function login(email: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return me.json<{ data: { id: string } }>().data.id;
}

type Call = [name: string, args: Record<string, unknown>];
type Tool = { tool: { name: string; description?: string; parameters?: unknown; strict?: boolean }; execute: (a: unknown, c: unknown) => Promise<unknown> };
type Req = { tools: Tool[]; onStep?: (s: unknown) => void; input: unknown; instructions?: string; [k: string]: unknown };

/** A model that makes the scripted tool calls, one script per round; it keeps what each round was given and what each tool answered. */
function scriptedAi(scripts: Call[][]) {
  const rounds: { request: Record<string, unknown>; tools: unknown[]; input: unknown; outputs: string[] }[] = [];
  const runTools = jest.fn(async (req: Req) => {
    const { tools, onStep, input, instructions, ...rest } = req;
    // The JSON schema the model is offered for each tool (the zod object itself is an implementation detail).
    const offered = tools.map((t) => ({ name: t.tool.name, description: t.tool.description, strict: t.tool.strict, parameters: z.toJSONSchema(t.tool.parameters as z.ZodType) }));
    const round = { request: { ...rest, instructions }, tools: offered, input, outputs: [] as string[] };
    rounds.push(round);
    let step = 0;
    for (const [name, args] of scripts.shift() ?? []) {
      const t = tools.find((x) => x.tool.name === name);
      if (!t) {
        round.outputs.push(`NO TOOL ${name}`);
        continue;
      }
      round.outputs.push(String(await t.execute(args, { userId: 'u' })));
      onStep?.({ step: ++step, response: { usage: { inputTokens: 10, outputTokens: 5 } }, calls: [] });
    }
    return { final: { outputText: '' }, steps: [], stopReason: 'steps_exhausted' };
  });
  return { ai: { forUser: () => ({ runTools }) } as unknown as AiService, rounds };
}

const notifier = { finished: jest.fn(), needsYou: jest.fn(), started: jest.fn(), savedLoginUsed: jest.fn(), savedApprovalsUsed: jest.fn(), overBudget: jest.fn() };

function seamOf(opts: { identity?: boolean; cards?: boolean; saveLogin?: boolean } = {}) {
  return {
    prepare: async () => 'registered',
    outcome: async () => undefined,
    identitySupported: async () => opts.identity ?? false,
    cardsSupported: async () => opts.cards ?? false,
    saveLoginSupported: async () => opts.saveLogin ?? false,
    providerAddress: async () => 'https://vault.example.test',
    proposeSaveLogin: async () => ({ message: 'offered' }),
  } as unknown as RunSecretsService;
}

/**
 * The snapshots pin the runner as it was before plans of actions (E58.27, #1278): the policy's `planActions` is on by default, so every run here
 * resolves its policy as before (the system default, Balanced) with that one field set to false. That a run with it off is byte-identical is
 * what these snapshots prove; `plans: true` runs the policy as it is (the plans case below).
 */
function plansOff(): PolicyResolver {
  const real = app.get(PolicyResolver);
  return {
    forRun: async (input: Parameters<PolicyResolver['forRun']>[0]) => {
      const resolved = await real.forRun(input);
      return { ...resolved, policy: { ...resolved.policy, spec: { ...resolved.policy.spec, context: { ...resolved.policy.spec.context, planActions: false } } } };
    },
    snapshot: (resolved: Parameters<PolicyResolver['snapshot']>[0]) => real.snapshot(resolved),
  } as unknown as PolicyResolver;
}

function runnerOf(fabric: SecretsFabric, ai: AiService, extra: { secrets?: RunSecretsService; proposals?: unknown; plans?: boolean } = {}) {
  const questions = new QuestionsService(prisma, fabric.client, { enqueue: async () => undefined } as never, new QuestionEvents());
  const r = new GoalRunnerService(prisma, app.get(TasksService), fabric.client, ai, notifier as never, questions);
  (r as unknown as { policies: PolicyResolver }).policies = extra.plans ? app.get(PolicyResolver) : plansOff();
  if (extra.secrets) r.secrets = extra.secrets;
  if (extra.proposals) (r as unknown as { proposals: unknown }).proposals = extra.proposals;
  return r;
}

/** Ids, timestamps and the random handoff ids are not part of the behaviour. */
function scrub<T>(value: T): T {
  const text = JSON.stringify(value)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>')
    .replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g, '<image>')
    // A stored file's handle is random, and its time left depends on the millisecond it was read at (E57.12): neither is behaviour.
    .replace(/\bfile_[0-9a-f]{10}\b/g, '<file>')
    .replace(/deleted in (\d+ h \d+ min|\d+ h|\d+ min|less than a minute)/g, 'deleted in <time left>');
  return JSON.parse(text) as T;
}

async function record(runId: string, rounds: ReturnType<typeof scriptedAi>['rounds'], fabric: SecretsFabric, outcomes: string[]) {
  const steps = await prisma.runStep.findMany({ where: { runId }, orderBy: { seq: 'asc' } });
  const run = await prisma.run.findFirstOrThrow({ where: { id: runId } });
  const pick = ({ id: _id, runId: _r, createdAt: _c, startedAt: _s, ...s }: Record<string, unknown>) => ({ ...s, durationMs: typeof s.durationMs === 'number' ? 'ms' : s.durationMs });
  return scrub({
    outcomes,
    // A round's tool list is listed once, and again only when it differs from the round before.
    rounds: rounds.map((r, i) => ({ request: i > 0 && rounds[i - 1]!.request.instructions === r.request.instructions ? { ...r.request, instructions: 'same instructions' } : r.request, tools: i > 0 && JSON.stringify(rounds[i - 1]!.tools) === JSON.stringify(r.tools) ? 'same tools' : r.tools, input: r.input, outputs: r.outputs })),
    actions: fabric.actions,
    steps: steps.map((s) => pick(s as unknown as Record<string, unknown>)),
    run: {
      status: run.status,
      stopReason: run.stopReason,
      result: run.result,
      error: run.error,
      stepCount: run.stepCount,
      modelCalls: run.modelCalls,
      inputTokens: run.inputTokens,
      outputTokens: run.outputTokens,
      currentTier: run.currentTier,
      escalations: run.escalations,
      handoffId: run.handoffId,
      activity: run.activity,
      transcript: run.transcript,
      confirmedActions: run.confirmedActions,
      usedSavedLogins: run.usedSavedLogins,
      usedSavedIdentity: run.usedSavedIdentity,
      memoryIds: run.memoryIds,
    },
  });
}

const finish = (result = 'Done.', success = true): Call => ['finish', { success, result }];

/** The run of the first case: every tool offered, one of each called, a question answered and a second job. `wire` binds what a deployment has. */
async function everyTool(email: string, wire: (r: GoalRunnerService) => void) {
  const userId = await login(email);
  const db = prisma.forUser({ userId });
  const run = await db.run.create({ data: { userId, goal: 'Check every control of the page' } });
  const fabric = fakeSecretsFabric('https://shop.example.test/start');
  fabric.state.screenshots = true;
  fabric.page.inputs = [
    { selector: '#q', tag: 'input' },
    { selector: '#go', tag: 'button' },
  ];
  const s = scriptedAi([
    // Round 1: every action tool once; `look` ends the round and the next one starts with the picture.
    [
      ['observe_elements', {}],
      ['read_text', { selector: null }],
      ['read_text', { selector: '#q' }],
      ['navigate', { url: 'https://shop.example.test/item?ref=abc', reason: 'open the shop' }],
      ['click', { selector: '#go', reason: 'search' }],
      ['type_text', { selector: '#q', text: 'blue pens', submit: false }],
      ['press_key', { key: 'Enter' }],
      ['scroll', { dy: 400 }],
      ['wait_for', { selector: '#results' }],
      ['go_back', {}],
      ['click_mark', { n: 2, double: false, reason: 'the go button' }],
      ['click_mark', { n: 9, double: false, reason: 'no such mark' }],
      ['click_at', { x: 10, y: 20, button: 'left', double: false, modifiers: [], reason: 'canvas' }],
      ['click_at', { x: 11, y: 21, button: 'right', double: true, modifiers: ['ctrl'], reason: 'context menu' }],
      ['hover_at', { x: 30, y: 40 }],
      ['drag', { from_x: 1, from_y: 2, to_x: 3, to_y: 4 }],
      ['scroll_at', { x: 5, y: 6, dy: -200 }],
      ['type_keys', { text: 'hello' }],
      ['key', { key: 'a', modifiers: ['ctrl'] }],
      ['run_javascript', { script: 'document.title', reason: 'read the title' }],
      ['tabs', {}],
      ['switch_tab', { tab_id: 1 }],
      ['new_tab', { url: 'https://shop.example.test/cart' }],
      ['new_tab', { url: null }],
      ['desktop_click', { x: 1, y: 1, button: 'left', double: false }],
      ['desktop_type', { text: 'file.txt' }],
      ['desktop_key', { key: 'Return' }],
      ['desktop_scroll', { x: 9, y: 9, dy: 3 }],
      ['desktop_drag', { from_x: 1, from_y: 1, to_x: 2, to_y: 2 }],
      ['look', { screen: 'page', reason: 'see the result' }],
    ],
    [['look', { screen: 'desktop', reason: 'a native dialog' }]],
    [['request_human', { kind: 'other', prompt: 'Which size?', input: 'choice', choices: ['S', 'M'], options: null, constraints: null, confirm_label: null, deny_label: null, risk: null, remember_label: null, topic: null }]],
  ]);
  const runner = runnerOf(fabric, s.ai);
  wire(runner);
  const outcomes = [await runner.advance(run.id, userId, null)];
  // The owner answers the choice; the run resumes and finishes.
  const h = [...fabric.handoffs.values()][0]!;
  fabric.answer(h, { value: 'M' });
  const s2 = scriptedAi([[finish('Checked every control.')]]);
  const runner2 = runnerOf(fabric, s2.ai);
  wire(runner2);
  outcomes.push(await runner2.advance(run.id, userId, null));
  return record(run.id, [...s.rounds, ...s2.rounds], fabric, outcomes);
}

/**
 * Runs `fn` with the agent file store bound as a deployment has it (objects in memory) and `files.enabled` OFF (E57.24, #1158), then puts
 * the store back as it was.
 */
async function withFilesOff<T>(fn: (files: AgentFilesService) => Promise<T>): Promise<T> {
  type Internals = { objects?: unknown; systemSettings?: unknown };
  const files = app.get(AgentFilesService, { strict: false });
  const internals = files as unknown as Internals;
  const saved = { objects: internals.objects, systemSettings: internals.systemSettings };
  internals.objects = memoryObjects();
  internals.systemSettings = { getNamespace: async (key: string) => (key === 'files' ? { enabled: false } : undefined) };
  try {
    return await fn(files);
  } finally {
    Object.assign(internals, saved);
  }
}

/** The run of the web search case. `wire` binds what a deployment has. */
async function webRun(email: string, wire: (r: GoalRunnerService) => void) {
  const userId = await login(email);
  const db = prisma.forUser({ userId });
  const task = await db.task.create({ data: { userId, name: 'Look up', goal: 'Find the opening year', allowedDomains: ['history.example.test'], confirmRiskyActions: false } });
  const run = await db.run.create({ data: { userId, taskId: task.id, goal: 'Find the opening year of the Example Bridge' } });
  const fabric = fakeSecretsFabric('https://history.example.test/');
  const search = new FakeWebSearch();
  search.provider = 'brave';
  search.results.set('Example Bridge opened', [
    { title: 'Example Bridge', url: 'https://history.example.test/bridge', snippet: 'Opened in 1932.', publishedAt: null },
    { title: 'Elsewhere', url: 'https://elsewhere.example.test/bridge', snippet: 'A copy.', publishedAt: null },
  ]);
  const fetch = new FakeWebFetch();
  fetch.pages.set('https://history.example.test/bridge', { title: 'The bridge', text: 'The Example Bridge opened in 1932.' });
  const s = scriptedAi([
    [
      ['web_search', { query: 'Example Bridge opened', count: null, freshness: null, site: null }],
      ['web_fetch', { url: 'https://elsewhere.example.test/bridge', max_chars: null }],
      ['web_fetch', { url: 'https://history.example.test/bridge', max_chars: null }],
    ],
    [finish('It opened in 1932.')],
  ]);
  const runner = runnerOf(fabric, s.ai);
  runner.webSearch = { system: async () => ({ enabled: true, fetch: { enabled: true } }), userSettings: async () => ({ enabled: true, provider: null }), candidates: async () => [{ provider: { id: 'brave' }, tier: 'user' }], costOf: () => 0.005, forUser: async () => search } as never;
  runner.webFetch = { forRun: async () => fetch } as never;
  wire(runner);
  const outcomes = [await runner.advance(run.id, userId, null)];
  expect(search.calls).toHaveLength(1);
  expect(fetch.calls.map((c) => c.url)).toEqual(['https://history.example.test/bridge']);
  // Every tool sent strict, the web tools included, is a schema OpenAI accepts (#1117: a lookaround in web_search's `site` failed every run).
  const offered = (s.rounds[0]?.tools ?? []) as { name: string; strict?: boolean; parameters: never }[];
  expect(offered.some((t) => t.name === 'web_search')).toBe(true);
  expect(offered.filter((t) => t.strict !== false).flatMap((t) => strictViolations(t.name, t.parameters))).toEqual([]);
  return record(run.id, s.rounds, fabric, outcomes);
}

describe('goal runner characterisation (E38.5)', () => {
  it('offers every tool, one of each is called, and the whole run is pinned', async () => {
    const pinned = await everyTool(`char-all-${stamp}@example.test`, () => undefined);
    expect(pinned).toMatchSnapshot();
    // Agent files switched off (E57.24, #1158; epic #1133): a deployment with the file store and `files.enabled` off runs this case byte for
    // byte as the pinned run above, which is the run every run was before the epic. No new snapshot entry: the stored one is the reference.
    const off = await withFilesOff((files) => everyTool(`char-all-files-off-${stamp}@example.test`, (r) => (r.agentFiles = files)));
    expect(off).toEqual(pinned);
  });

  it('pins the refusals: a site outside the allowed list, a gated click, a confirmation and a typed secret', async () => {
    const userId = await login(`char-gate-${stamp}@example.test`);
    const db = prisma.forUser({ userId });
    const chat = await db.conversation.create({ data: { userId, title: 'Order', allowedDomains: ['shop.example.test'] } });
    const run = await db.run.create({ data: { userId, conversationId: chat.id, trigger: 'chat', goal: 'Buy the item' } });
    const fabric = fakeSecretsFabric('https://shop.example.test/checkout');
    fabric.targets.set('#pay', { tag: 'button', label: 'Pay now', role: null });
    fabric.state.screenshots = true;
    const first = scriptedAi([
      [
        ['navigate', { url: 'https://shop.example.test/item', reason: 'open the shop' }],
        ['navigate', { url: 'https://elsewhere.example.test/', reason: 'detour' }],
        ['navigate', { url: 'javascript:alert(1)', reason: 'script' }],
        ['new_tab', { url: 'https://elsewhere.example.test/' }],
        ['click', { selector: '#pay', reason: 'pay' }],
        ['request_human', { kind: 'confirmation', prompt: 'Pay 10 USD at the shop?', input: 'confirm', choices: null, options: null, constraints: null, confirm_label: 'Pay', deny_label: 'Not now', risk: 'high', remember_label: null, topic: 'purchase' }],
      ],
    ]);
    const outcomes = [await runnerOf(fabric, first.ai).advance(run.id, userId, null)];
    // The owner approves; the same click now goes through, then a code is asked for and typed.
    fabric.answer([...fabric.handoffs.values()][0]!, { value: 'approve' });
    const second = scriptedAi([
      [
        ['click', { selector: '#pay', reason: 'pay again' }],
        ['request_human', { kind: 'code', prompt: 'Enter the code', input: 'secret', choices: null, options: null, constraints: null, confirm_label: null, deny_label: null, risk: null, remember_label: null, topic: null }],
      ],
    ]);
    outcomes.push(await runnerOf(fabric, second.ai).advance(run.id, userId, null));
    const code = [...fabric.handoffs.values()][1]!;
    fabric.answer(code, { value_withheld: true });
    Object.assign(code, { secret: 'otp-424242-zz' });
    const third = scriptedAi([[['type_handoff_secret', { selector: '#otp', submit: true, parameter: null }], ['type_handoff_secret', { selector: '#otp', submit: true, parameter: null }], finish('Paid.')]]);
    outcomes.push(await runnerOf(fabric, third.ai).advance(run.id, userId, null));
    const snap = await record(run.id, [...first.rounds, ...second.rounds, ...third.rounds], fabric, outcomes);
    expect(JSON.stringify(snap)).not.toContain('otp-424242-zz');
    expect(snap).toMatchSnapshot();
  });

  it('pins the saved login and saved identity tools, and the tool list with every switch on', async () => {
    const userId = await login(`char-secrets-${stamp}@example.test`);
    const db = prisma.forUser({ userId });
    const task = await db.task.create({ data: { userId, name: 'Apply', goal: 'Fill the form', useSavedLogins: true, useSavedIdentity: true, useSavedCards: true, confirmRiskyActions: false } });
    const run = await db.run.create({ data: { userId, taskId: task.id, goal: 'Fill the form' } });
    const fabric = fakeSecretsFabric(`${FIXTURE.origin}/signin`);
    fabric.state.screenshots = true;
    fabric.page.inputs = [
      { selector: '#user', tag: 'input' },
      { selector: '#pw', tag: 'input' },
      { selector: '#name', tag: 'input' },
    ];
    const proposals = { propose: async () => ({ message: 'proposed' }) };
    const s = scriptedAi([
      [
        ['saved_logins', {}],
        ['sign_in_with_saved_login', { ref: 'login-1', username_selector: '#user', password_selector: '#pw', submit: true }],
        ['type_saved_code', { ref: 'login-1', selector: '#code', submit: false }],
        ['saved_identity', {}],
        ['fill_from_identity', { ref: 'details-1', field: 'full_name', selector: '#name', part: null }],
        ['read_text', { selector: '#name' }],
        ['observe_elements', {}],
        ['run_javascript', { script: "document.querySelector('#name').value", reason: 'read it back' }],
        ['look', { screen: 'page', reason: 'check' }],
      ],
      [['propose_memory', { kind: 'preference', label: 'Seat', aliases: null, attributes: [{ name: 'seat', value: 'aisle' }], supersedes: null, from_answer: false }], finish('Filled.')],
    ]);
    const runner = runnerOf(fabric, s.ai, { secrets: seamOf({ identity: true, cards: true, saveLogin: true }), proposals });
    const outcomes = [await runner.advance(run.id, userId, null)];
    // Every strict tool the runner offers is a schema OpenAI's strict function calling accepts (#675): one refused tool fails the whole model call, and a run with it.
    const offered = (s.rounds[0]?.tools ?? []) as { name: string; strict?: boolean; parameters: never }[];
    expect(offered.length).toBeGreaterThan(30);
    expect(offered.filter((t) => t.strict !== false).flatMap((t) => strictViolations(t.name, t.parameters))).toEqual([]);
    expect(await record(run.id, s.rounds, fabric, outcomes)).toMatchSnapshot();
  });

  it('pins a budget that ends a run: the wrap-up call with only finish', async () => {
    const userId = await login(`char-budget-${stamp}@example.test`);
    const db = prisma.forUser({ userId });
    const run = await db.run.create({ data: { userId, goal: 'Never finishes' } });
    const fabric = fakeSecretsFabric('https://shop.example.test/start');
    // The default policy allows far more than this; the snapshot's budget is lowered to two actions.
    const spec = balancedSpec();
    const snapshot = { schemaVersion: 1, ref: 'char', name: 'Char', version: 1, builtin: false, source: 'system_default', spec: { ...spec, budget: { ...spec.budget, maxActions: 2 }, context: { ...spec.context, planActions: false } }, tiers: null, takenAt: '2026-11-19T00:00:00.000Z' };
    await db.run.update({ where: { id: run.id }, data: { policySnapshot: snapshot as never } });
    const s = scriptedAi([
      [
        ['navigate', { url: 'https://shop.example.test/a', reason: 'one' }],
        ['navigate', { url: 'https://shop.example.test/b', reason: 'two' }],
        ['navigate', { url: 'https://shop.example.test/c', reason: 'three' }],
      ],
      [finish('Stopped at the limit.', false)],
    ]);
    const outcomes = [await runnerOf(fabric, s.ai).advance(run.id, userId, null)];
    expect(await record(run.id, s.rounds, fabric, outcomes)).toMatchSnapshot();
  });

  // E58.27 (#1278): plans of actions on, as the policy has them by default. A new snapshot; every case above runs with them off and is unchanged.
  it('pins plans of actions: browser_plan offered with its note, a plan that types and clicks, each step its own row', async () => {
    const userId = await login(`char-plan-${stamp}@example.test`);
    const db = prisma.forUser({ userId });
    const run = await db.run.create({ data: { userId, goal: 'Sign in to the shop' } });
    const fabric = fakeSecretsFabric('https://shop.example.test/start');
    const s = scriptedAi([
      [
        [
          'browser_plan',
          {
            steps: [
              { tool: 'type_text', args: { selector: '#email', text: 'person-a@example.test', submit: false } },
              { tool: 'click', args: { selector: '#remember', reason: 'stay signed in' } },
              { tool: 'click', args: { selector: '#sign-in', reason: 'sign in' } },
            ],
            reason: 'sign in',
          },
        ],
        ['browser_plan', { steps: [{ tool: 'request_human', args: {} }, { tool: 'click', args: { selector: '#x', reason: 'x' } }], reason: 'not a plan' }],
        finish('Signed in.'),
      ],
    ]);
    const outcomes = [await runnerOf(fabric, s.ai, { plans: true }).advance(run.id, userId, null)];
    const offered = (s.rounds[0]?.tools ?? []) as { name: string }[];
    expect(offered.map((t) => t.name)).toContain('browser_plan');
    expect(await record(run.id, s.rounds, fabric, outcomes)).toMatchSnapshot();
  });

  // E50.7 (#977): the one fixture with web search set up and switched on. Its snapshot is new; the four above have no provider and are unchanged.
  it('pins a run with web search on: the web family, the two tools, a search, a refused read and a read', async () => {
    const pinned = await webRun(`char-web-${stamp}@example.test`, () => undefined);
    expect(pinned).toMatchSnapshot();
    // Agent files switched off (E57.24, #1158): `web_fetch` has no `save` parameter and the run is the pinned one, byte for byte.
    const off = await withFilesOff((files) => webRun(`char-web-files-off-${stamp}@example.test`, (r) => (r.agentFiles = files)));
    expect(off).toEqual(pinned);
  });
  // E57.12 (#1146): the fixtures with the agent file store wired. The five above build the runner without it, as before, and are unchanged.
  describe('agent files (E57.12)', () => {
    type Internals = { objects?: unknown; systemSettings?: unknown };
    let files: AgentFilesService;
    let saved: Internals;
    let enabled = true;
    beforeAll(() => {
      files = app.get(AgentFilesService, { strict: false });
      const internals = files as unknown as Internals;
      saved = { objects: internals.objects, systemSettings: internals.systemSettings };
      internals.objects = memoryObjects();
      internals.systemSettings = { getNamespace: async (key: string) => (key === 'files' ? { enabled } : undefined) };
    });
    afterAll(() => {
      Object.assign(files as unknown as Internals, saved);
    });

    it('pins a run with agent files on: the files family, the five tools, a click that starts a download, the wait, the list, a refused address and the delete', async () => {
      enabled = true;
      const userId = await login(`char-files-${stamp}@example.test`);
      const db = prisma.forUser({ userId });
      const task = await db.task.create({ data: { userId, name: 'Statement', goal: 'Download the March statement', allowedDomains: ['bank.example.test'], confirmRiskyActions: false } });
      const run = await db.run.create({ data: { userId, taskId: task.id, goal: 'Download the March statement' } });
      const fabric = fakeSecretsFabric('https://bank.example.test/statements');
      const downloads = withFileDownloads(fabric);
      downloads.onClick.set('#march', { name: 'statement-march.pdf', content: '%PDF-1.7 the march statement' });
      downloads.urls.set('https://bank.example.test/statements/terms.pdf?v=3', { name: 'terms.pdf', content: '%PDF-1.7 terms' });
      // The handle is random: the delete names the file the wait stored, as a model reads it from the result.
      const s = scriptedAi([
        [
          ['click', { selector: '#march', reason: 'download the statement' }],
          ['wait_for_download', { timeout_seconds: null }],
          ['files_list', { source: null, from_this_job: true }],
          ['download_url', { url: 'https://elsewhere.example.test/x.pdf' }],
          ['download_url', { url: 'https://bank.example.test/statements/terms.pdf?v=3' }],
          ['file_info', { file: 'file_0000000000' }],
          ['file_delete', { file: 'not a handle' }],
        ],
        [finish('The statement is in agent storage.')],
      ]);
      const runner = runnerOf(fabric, s.ai);
      runner.agentFiles = files;
      const outcomes = [await runner.advance(run.id, userId, null)];
      const stored = await prisma.agentFile.findMany({ where: { userId, state: 'ready' }, orderBy: { createdAt: 'asc' } });
      expect(stored.map((f) => f.name)).toEqual(['statement-march.pdf', 'terms.pdf']);
      const offered = (s.rounds[0]?.tools ?? []) as { name: string; strict?: boolean; parameters: never }[];
      expect(offered.map((t) => t.name).filter((n) => /file|download/.test(n))).toEqual(['files_list', 'file_info', 'file_read', 'file_view', 'wait_for_download', 'download_url', 'upload_file', 'file_delete']);
      // Every file tool is a schema OpenAI's strict function calling accepts.
      expect(offered.filter((t) => t.strict !== false).flatMap((t) => strictViolations(t.name, t.parameters))).toEqual([]);
      const recorded = await record(run.id, s.rounds, fabric, outcomes);
      expect(JSON.stringify(recorded)).not.toContain('the march statement');
      // The stall detector's digests are taken over the steps' arguments, which name the stored files by their random handles: in this
      // fixture alone they differ from run to run, so they are shown as a marker (a digest is 12 hex characters, and nothing else here is).
      const snap = JSON.parse(JSON.stringify(recorded).replace(/"[0-9a-f]{12}"/g, '"<digest>"')) as typeof recorded;
      expect(snap).toMatchSnapshot();
    });

    it('with files.enabled off a run is byte-identical to a run of a deployment without the file store', async () => {
      const once = async (name: string, wire: (r: GoalRunnerService) => void) => {
        const userId = await login(`char-files-off-${name}-${stamp}@example.test`);
        const db = prisma.forUser({ userId });
        const run = await db.run.create({ data: { userId, goal: 'Download the March statement' } });
        const fabric = fakeSecretsFabric('https://bank.example.test/statements');
        fabric.state.screenshots = true;
        const downloads = withFileDownloads(fabric);
        downloads.onClick.set('#march', { name: 'statement-march.pdf', content: '%PDF-1.7 the march statement' });
        const s = scriptedAi([[['observe_elements', {}], ['click', { selector: '#march', reason: 'download the statement' }], ['read_text', { selector: null }], ['look', { screen: 'page', reason: 'check' }]], [finish('Clicked the link.')]]);
        const runner = runnerOf(fabric, s.ai);
        wire(runner);
        const outcomes = [await runner.advance(run.id, userId, null)];
        return record(run.id, s.rounds, fabric, outcomes);
      };
      enabled = false;
      const without = await once('none', () => undefined);
      const switchedOff = await once('off', (r) => (r.agentFiles = files));
      expect(switchedOff).toEqual(without);
      // And it is the run every run was before agent files: no file tool, no family, no note, no download call.
      const text = JSON.stringify(switchedOff);
      for (const word of ['files_list', 'wait_for_download', 'downloads_poll', 'A download started', 'How to work with files', 'agent storage']) expect(text).not.toContain(word);
      enabled = true;
      const on = await once('on', (r) => (r.agentFiles = files));
      expect(JSON.stringify(on)).toContain('A download started');
      expect(on).not.toEqual(without);
    });
  });
});
