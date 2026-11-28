// The db tier: short AI titles for chats (E55.3, #1096). A chat keeps the name its first message gave it until the
// job replaces it; the owner's own title always wins; the model reads the masked first message; off, or on a failure,
// the chat is named exactly as before.
import type { AiService } from '@marinoscar/platform-api/ai';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { HelperModels } from '../src/ai-helpers/helper-models';
import { CHAT_TITLE_JOB } from '../src/chat/chat-title.enqueue';
import { CHAT_TITLE_FEATURE_ID } from '../src/chat/chat-title.feature';
import { ChatTitleService } from '../src/chat/chat-title.service';
import { titleFromMessage } from '../src/chat/chat.service';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { TaskBuilderService } from '../src/task-builder/task-builder.service';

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

type Session = { token: string; userId: string };
const as = (token: string) => ({ authorization: `Bearer ${token}` });
async function login(name: string): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `ctitle-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: as(token) });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
const data = <T,>(res: { json: <U>() => U }): T => res.json<{ data: T }>().data;
async function newChat(s: Session, payload: Record<string, unknown> = {}): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/chats', headers: as(s.token), payload });
  expect(res.statusCode).toBe(201);
  return data<{ id: string }>(res).id;
}
async function say(s: Session, id: string, text: string) {
  const res = await app.inject({ method: 'POST', url: `/api/chats/${id}/messages`, headers: as(s.token), payload: { text } });
  expect(res.statusCode).toBe(201);
}
const titleOf = async (id: string) => (await prisma.conversation.findUniqueOrThrow({ where: { id }, select: { title: true } })).title;
const jobsFor = (id: string) => prisma.job.count({ where: { type: CHAT_TITLE_JOB, subjectId: id } });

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
const writer = (ai?: AiService) => new ChatTitleService(prisma, helpers, ai);

const FIRST = 'Using the messages site, text Valeria that I hope she feels better soon, and tell me when it is sent. Read each screen once before acting.';

describe('a chat title', () => {
  it('is the first message cut short at once, then the model\'s short title; only the first message queues the job', async () => {
    const s = await login('write');
    const id = await newChat(s);
    await say(s, id, FIRST);
    expect(await titleOf(id)).toBe(titleFromMessage(FIRST));
    expect(await jobsFor(id)).toBe(1);
    const { ai, asked, features } = titleAi('"Text Valeria: feel better soon."');
    expect(await writer(ai).write(id, s.userId, null)).toBe('written');
    expect(await titleOf(id)).toBe('Text Valeria: feel better soon');
    expect(features).toEqual([{ feature: CHAT_TITLE_FEATURE_ID }]);
    expect(String(asked[0]!.input)).toContain('text Valeria');
    // A second message queues nothing and changes nothing.
    await say(s, id, 'Thanks');
    expect(await jobsFor(id)).toBe(1);
    expect(await titleOf(id)).toBe('Text Valeria: feel better soon');
    // Run again, the job finds a title that is no longer the first name and leaves it.
    const again = titleAi('Something else');
    expect(await writer(again.ai).write(id, s.userId, null)).toBe('kept');
    expect(again.respond).not.toHaveBeenCalled();
  });

  it("keeps the owner's title: a rename before the job runs, and a chat created with a title", async () => {
    const s = await login('rename');
    const renamed = await newChat(s);
    await say(s, renamed, FIRST);
    expect((await app.inject({ method: 'PATCH', url: `/api/chats/${renamed}`, headers: as(s.token), payload: { title: 'Get well, Valeria' } })).statusCode).toBe(200);
    const created = await newChat(s, { title: 'My own name' });
    await say(s, created, FIRST);
    for (const id of [renamed, created]) {
      const { ai, respond } = titleAi('A model title');
      expect(await writer(ai).write(id, s.userId, null)).toBe('kept');
      expect(respond).not.toHaveBeenCalled();
    }
    expect(await titleOf(renamed)).toBe('Get well, Valeria');
    expect(await titleOf(created)).toBe('My own name');
  });

  it('a rename made while the model answers wins', async () => {
    const s = await login('race');
    const id = await newChat(s);
    await say(s, id, FIRST);
    const respond = jest.fn(async () => {
      await prisma.conversation.update({ where: { id }, data: { title: 'Renamed meanwhile' } });
      return { outputText: 'A model title' };
    });
    const ai = { forUser: () => ({ respond }) } as unknown as AiService;
    expect(await writer(ai).write(id, s.userId, null)).toBe('kept');
    expect(await titleOf(id)).toBe('Renamed meanwhile');
  });

  it('the model reads the first message masked, and a copied value is masked in the title', async () => {
    const s = await login('mask');
    const id = await newChat(s);
    await say(s, id, 'Email person@example.test and pay with card 4111 1111 1111 1111 for the trip to Lisbon');
    const { ai, asked } = titleAi('Email person@example.test about Lisbon');
    expect(await writer(ai).write(id, s.userId, null)).toBe('written');
    const input = String(asked[0]!.input);
    expect(input).toContain('Lisbon');
    expect(input).not.toContain('person@example.test');
    expect(input).not.toContain('4111 1111 1111 1111');
    expect(await titleOf(id)).not.toContain('person@example.test');
  });

  it('with the switch off, without the AI slice, on a model error or an empty answer, the chat keeps its first name', async () => {
    const s = await login('off');
    const id = await newChat(s);
    await say(s, id, FIRST);
    const first = titleFromMessage(FIRST);
    expect(await writer(undefined).write(id, s.userId, null)).toBe('off');
    expect(await writer(titleAi(new Error('provider down')).ai).write(id, s.userId, null)).toBe('failed');
    expect(await writer(titleAi(' \n ""').ai).write(id, s.userId, null)).toBe('empty');
    await app.inject({ method: 'PATCH', url: '/api/user-settings', headers: as(s.token), payload: { aiHelpers: { chatTitles: false } } });
    const off = titleAi('A model title');
    expect(await writer(off.ai).write(id, s.userId, null)).toBe('off');
    expect(off.respond).not.toHaveBeenCalled();
    expect(await titleOf(id)).toBe(first);
  });

  it("does not title another owner's chat, nor a task builder's conversation", async () => {
    const owner = await login('owner');
    const other = await login('other');
    const id = await newChat(owner);
    await say(owner, id, FIRST);
    const { ai, respond } = titleAi('Not yours');
    expect(await writer(ai).write(id, other.userId, null)).toBe('gone');
    const builder = await app.get(TaskBuilderService, { strict: false }).create({ id: owner.userId }, { seed: 'Pay my water bill every month' });
    expect(await writer(ai).write(builder.id, owner.userId, null)).toBe('gone');
    expect(respond).not.toHaveBeenCalled();
    expect(await jobsFor(builder.id)).toBe(0);
  });
});
