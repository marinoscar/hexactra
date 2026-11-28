// The db tier: short AI titles for runs (E55.2, #1095). The job is queued where a run starts; the writer reads the
// masked goal only, sends the owner's title model, writes once, is off with the switch, and never changes a run when
// it fails. The API returns the title and searches it.
import { UsableModelsService, type AiService } from '@marinoscar/platform-api/ai';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { HelperModels } from '../src/ai-helpers/helper-models';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { RUN_TITLE_JOB } from '../src/run-titles/run-title.enqueue';
import { RUN_TITLE_FEATURE_ID } from '../src/run-titles/run-title.feature';
import { RunTitleService } from '../src/run-titles/run-title.service';
import { GOAL_RUN_JOB } from '../src/runner/goal-run.enqueue';

let app: NestFastifyApplication;
let prisma: PrismaService;
let helpers: HelperModels;
const stamp = `${Date.now()}`;

const workerMode = process.env.JOBS_WORKER_MODE;
beforeAll(async () => {
  // No worker: the specs call the writer themselves, and a queued job stays a row to count.
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  helpers = app.get(HelperModels, { strict: false });
});
afterAll(async () => {
  await app?.close();
});
afterEach(() => jest.restoreAllMocks());

type Session = { token: string; userId: string };
const as = (token: string) => ({ authorization: `Bearer ${token}` });
async function login(name: string): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `titles-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: as(token) });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
const patch = (s: Session, aiHelpers: unknown) => app.inject({ method: 'PATCH', url: '/api/user-settings', headers: as(s.token), payload: { aiHelpers } });
const data = <T,>(res: { json: <U>() => U }): T => res.json<{ data: T }>().data;

/** A title model that answers `answer` (or fails) and remembers what it was asked and for which feature. */
function titleAi(answer: string | Error) {
  const asked: Record<string, unknown>[] = [];
  const features: unknown[] = [];
  const respond = jest.fn(async (req: Record<string, unknown>) => {
    asked.push(req);
    if (answer instanceof Error) throw answer;
    return { outputText: answer };
  });
  return { ai: { forUser: (_u: string, opts: unknown) => (features.push(opts), { respond }) } as unknown as AiService, asked, features, respond };
}
const writer = (ai?: AiService) => new RunTitleService(prisma, helpers, ai);
const newRun = (userId: string, goal: string, extra: Record<string, unknown> = {}) => prisma.forUser({ userId }).run.create({ data: { userId, goal, ...extra } });
/** The run's whole row but its title (and the time of its last write). */
const rowOf = (userId: string, id: string) =>
  prisma
    .forUser({ userId })
    .run.findFirstOrThrow({ where: { id } })
    .then((r) => JSON.stringify({ ...r, title: undefined, updatedAt: undefined }));
const titleOf = async (userId: string, id: string) => (await prisma.forUser({ userId }).run.findFirstOrThrow({ where: { id }, select: { title: true } })).title;

describe('the title writer', () => {
  it('writes a cleaned title from the masked goal and the task name, under its own feature', async () => {
    const s = await login('write');
    const task = await prisma.forUser({ userId: s.userId }).task.create({ data: { userId: s.userId, name: 'Send a Text Message', goal: 'Send ONE text to {{Recipient}}.' } });
    const run = await newRun(s.userId, 'Send ONE text to ⟦Valeria Marin⟧ at ⟦+1 415 555 0134⟧, then email person@example.test.', { taskId: task.id });
    const before = await rowOf(s.userId, run.id);
    const { ai, asked, features } = titleAi('"Text Valeria Marin."\nBecause the goal says so.');
    expect(await writer(ai).write(run.id, s.userId, null)).toBe('written');
    expect(await titleOf(s.userId, run.id)).toBe('Text Valeria Marin');
    expect(features).toEqual([{ feature: RUN_TITLE_FEATURE_ID }]);
    const input = String(asked[0]!.input);
    expect(input).toContain('Saved task: Send a Text Message');
    expect(input).toContain('Valeria Marin');
    // Nothing the sensitive patterns match reaches the model, and no value mark.
    expect(input).not.toContain('415 555 0134');
    expect(input).not.toContain('person@example.test');
    expect(input).not.toMatch(/[⟦⟧]/u);
    expect(asked[0]).not.toHaveProperty('tools');
    // Only the title changed: the goal, the status and every counter are as they were.
    expect(await rowOf(s.userId, run.id)).toBe(before);
  });

  it('sends the title model the owner picked, and no model when none is picked', async () => {
    const s = await login('model');
    jest.spyOn(app.get(UsableModelsService, { strict: false }), 'listForUser').mockResolvedValue([{ provider: 'prov-a', modelId: 'model-small', displayName: null, capabilities: { capabilities: [], inputModalities: ['text'], outputModalities: ['text'] }, keySource: 'org' }] as never);
    const none = titleAi('Read the page');
    await writer(none.ai).write((await newRun(s.userId, 'Read the page')).id, s.userId, null);
    expect(none.asked[0]).not.toHaveProperty('model');
    await patch(s, { titleModel: 'prov-a:model-small', taskModel: null });
    const picked = titleAi('Read the page');
    await writer(picked.ai).write((await newRun(s.userId, 'Read the page')).id, s.userId, 'org-1');
    expect(picked.asked[0]).toMatchObject({ provider: 'prov-a', model: 'model-small' });
    expect(picked.features).toEqual([{ feature: RUN_TITLE_FEATURE_ID, orgId: 'org-1' }]);
  });

  it('writes once: a run that has a title is left alone and no model is called', async () => {
    const s = await login('once');
    const run = await newRun(s.userId, 'Compare three travel strollers', { title: 'Compare strollers' });
    const { ai, respond } = titleAi('Another title');
    expect(await writer(ai).write(run.id, s.userId, null)).toBe('kept');
    expect(respond).not.toHaveBeenCalled();
    expect(await titleOf(s.userId, run.id)).toBe('Compare strollers');
  });

  it('with the switch off, or without the AI slice, calls no model and writes nothing', async () => {
    const s = await login('off');
    const run = await newRun(s.userId, 'Check my electricity bill');
    expect(await writer(undefined).write(run.id, s.userId, null)).toBe('off');
    await patch(s, { runTitles: false });
    const { ai, respond } = titleAi('Check the electricity bill');
    expect(await writer(ai).write(run.id, s.userId, null)).toBe('off');
    expect(respond).not.toHaveBeenCalled();
    expect(await titleOf(s.userId, run.id)).toBe('');
  });

  it('a model error, an empty answer or a run that is gone never throws and never changes the run', async () => {
    const s = await login('fail');
    const run = await newRun(s.userId, 'Check my electricity bill', { status: 'running' });
    const before = await rowOf(s.userId, run.id);
    expect(await writer(titleAi(new Error('provider down')).ai).write(run.id, s.userId, null)).toBe('failed');
    expect(await writer(titleAi('  \n ""').ai).write(run.id, s.userId, null)).toBe('empty');
    expect(await writer(titleAi('A title').ai).write('00000000-0000-4000-8000-000000000000', s.userId, null)).toBe('gone');
    expect(await titleOf(s.userId, run.id)).toBe('');
    expect(await rowOf(s.userId, run.id)).toBe(before);
  });

  it("does not title another owner's run", async () => {
    const owner = await login('owner');
    const other = await login('other');
    const run = await newRun(owner.userId, 'Check my electricity bill');
    const { ai, respond } = titleAi('Not yours');
    expect(await writer(ai).write(run.id, other.userId, null)).toBe('gone');
    expect(respond).not.toHaveBeenCalled();
    expect(await titleOf(owner.userId, run.id)).toBe('');
  });
});

describe('where a run starts', () => {
  const jobsFor = (type: string, runId: string) => prisma.job.count({ where: { type, subjectId: runId } });

  it('a one-off run queues its title job beside its run job', async () => {
    const s = await login('oneoff');
    const res = await app.inject({ method: 'POST', url: '/api/runs', headers: as(s.token), payload: { goal: 'Find the cheapest direct flight to Lisbon' } });
    expect(res.statusCode).toBe(201);
    const run = data<{ id: string; title: string }>(res);
    expect(run.title).toBe('');
    expect(await jobsFor(GOAL_RUN_JOB, run.id)).toBe(1);
    expect(await jobsFor(RUN_TITLE_JOB, run.id)).toBe(1);
  });

  it('a task run queues it at once; a run waiting on its form queues it only when the form is answered', async () => {
    const s = await login('task');
    const made = await app.inject({ method: 'POST', url: '/api/tasks', headers: as(s.token), payload: { name: 'Pay a bill', goal: 'Pay {{Amount}} on the utility site.', parameters: [{ key: 'amount', label: 'Amount', type: 'text', required: true }] } });
    expect(made.statusCode).toBe(201);
    const task = data<{ id: string }>(made);
    const ready = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/runs`, headers: as(s.token), payload: { inputs: { Amount: '25' } } });
    expect(ready.statusCode).toBe(201);
    expect(await jobsFor(RUN_TITLE_JOB, data<{ id: string }>(ready).id)).toBe(1);

    const waiting = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/runs`, headers: as(s.token), payload: {} });
    expect(waiting.statusCode).toBe(201);
    const run = data<{ id: string; status: string }>(waiting);
    expect(run.status).toBe('waiting_human');
    expect(await jobsFor(RUN_TITLE_JOB, run.id)).toBe(0);
  });
});

describe('the API', () => {
  it('returns the title in the list and on the run, and search finds a run by its title or its goal', async () => {
    const s = await login('api');
    const titled = await newRun(s.userId, `Using the messages site, send one text, reading each screen once ${stamp}`, { title: `Text Valeria ${stamp}` });
    const plain = await newRun(s.userId, `Check the electricity bill ${stamp}`);
    const one = await app.inject({ method: 'GET', url: `/api/runs/${titled.id}`, headers: as(s.token) });
    expect(data<{ title: string }>(one).title).toBe(`Text Valeria ${stamp}`);
    const find = async (q: string) => data<{ id: string; title: string }[]>(await app.inject({ method: 'GET', url: `/api/runs?q=${encodeURIComponent(q)}`, headers: as(s.token) }));
    expect(await find(`text valeria ${stamp}`)).toEqual([expect.objectContaining({ id: titled.id, title: `Text Valeria ${stamp}` })]);
    expect((await find('messages site')).map((r) => r.id)).toEqual([titled.id]);
    expect(await find(`electricity bill ${stamp}`)).toEqual([expect.objectContaining({ id: plain.id, title: '' })]);
  });
});
