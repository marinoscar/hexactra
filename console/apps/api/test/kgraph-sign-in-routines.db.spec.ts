// Site sign-in routines, learning and storage (E59.1, #1292), against a real database. A saved task's run that signed in cleanly with a saved
// login (the owner's AT&T and Marriott sign-ins, modelled on their run exports: the package's fixtures) teaches its site's routine at the end
// of the run, from the run's own step rows; it is stored in `kg_sign_in_routines` with selectors and the login's label only. A run that asked
// a person, a run with the Knowledge Graph off and a benchmark trial learn nothing. An active routine is kept; three misses in a row retire it
// and the next clean run learns it again. Delete everything learned removes it, and its response keeps its shape.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { RecordedStep } from '@marinoscar/hexactra-kgraph/sign-in';

import { KgraphAfterRun } from '../src/kgraph/kgraph-compile.job';
import { KgraphSignInRoutines, ROUTINE_RETIRE_AFTER_MISSES } from '../src/kgraph/sign-in-routines.service';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';

let app: NestFastifyApplication;
let prisma: PrismaService;
let routines: KgraphSignInRoutines;
const stamp = `${Date.now()}`;
const workerMode = process.env.JOBS_WORKER_MODE;

interface Fixture {
  site: string;
  login: string;
  steps: RecordedStep[];
}
const fixture = (name: string): Fixture => JSON.parse(readFileSync(join(__dirname, '../../../packages/hexactra-kgraph/test/fixtures/sign-in', name), 'utf8')) as Fixture;
const ATT = fixture('att.steps.json');
const MARRIOTT = fixture('marriott.steps.json');

type Session = { userId: string; token: string };
async function login(email: string, role: 'contributor' | 'admin' = 'contributor'): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { userId: me.json<{ data: { id: string } }>().data.id, token };
}
const call = (token: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });

let admin: Session;
beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  routines = app.get(KgraphSignInRoutines);
  admin = await login(`kg-signin-admin-${stamp}@example.test`, 'admin');
  expect((await call(admin.token, 'PATCH', '/system-settings', { kgraph: { enabled: true } })).statusCode).toBe(200);
});
afterAll(async () => {
  // The db tier shares one database: the deployment switch goes back to its default.
  if (admin) await call(admin.token, 'PATCH', '/system-settings', { kgraph: { enabled: false } });
  await app?.close();
});

async function owner(label: string, kgraph = true): Promise<Session> {
  const o = await login(`kg-signin-${label}-${stamp}@example.test`);
  expect((await call(o.token, 'PATCH', '/user-settings', { kgraph: { enabled: kgraph } })).statusCode).toBe(200);
  return o;
}

/** A finished saved-task run with the fixture's step rows and the saved login it used (as the runner writes them). */
async function finishedRun(o: Session, f: Fixture, opts: { origin: string; trigger?: 'manual' | 'benchmark'; steps?: RecordedStep[]; status?: 'succeeded' | 'failed' } = { origin: 'https://signin.att.com' }) {
  const db = prisma.forUser({ userId: o.userId });
  const task = await db.task.create({ data: { userId: o.userId, name: `Sign in ${f.site} ${stamp}`, goal: `Keep my ${f.site} account active.`, useSavedLogins: true } });
  const run = await db.run.create({
    data: {
      userId: o.userId,
      taskId: task.id,
      goal: task.goal,
      status: opts.status ?? 'succeeded',
      trigger: opts.trigger ?? 'manual',
      usedSavedLogins: [{ provider: 'builtin', itemName: f.login, origin: opts.origin, at: new Date().toISOString() }],
    },
  });
  for (const s of opts.steps ?? f.steps) {
    await prisma.runStep.create({ data: { runId: run.id, seq: s.seq, kind: s.kind as never, action: s.action, args: (s.args ?? undefined) as never, ok: s.ok, summary: s.summary ?? '' } });
  }
  return run;
}

const stored = (userId: string) => prisma.forUser({ userId }).kgSignInRoutine.findMany({ where: { userId }, orderBy: { site: 'asc' } });

describe('learning a site sign-in routine (E59.1)', () => {
  it('a clean AT&T sign-in and a clean Marriott sign-in each teach their site, at the end of the run, from its step rows only', async () => {
    const o = await owner('learn');
    const att = await finishedRun(o, ATT, { origin: 'https://signin.att.com' });
    await app.get(KgraphAfterRun).finished(o.userId, att.id, 'succeeded');
    const mar = await finishedRun(o, MARRIOTT, { origin: 'https://www.marriott.com' });
    expect(await routines.learnFromRun(o.userId, mar.id)).toEqual({ outcome: 'learned', site: 'marriott.com', routineId: expect.any(String), replaced: false });

    const rows = await stored(o.userId);
    expect(rows.map((r) => [r.site, r.state, r.sourceRunId])).toEqual([
      ['att.com', 'active', att.id],
      ['marriott.com', 'active', mar.id],
    ]);
    const attRoutine = rows[0]!.routine as { login: string; code: string; steps: { kind: string; selectors: string[] }[] };
    expect(attRoutine.login).toBe('AT&T');
    expect(attRoutine.code).toBe('none');
    expect(attRoutine.steps.map((s) => [s.kind, s.selectors[0]])).toEqual([
      ['username', '#userID'],
      ['password', '#password'],
    ]);
    const marRoutine = rows[1]!.routine as { code: string; steps: { kind: string; role?: string }[] };
    expect(marRoutine.code).toBe('email');
    expect(marRoutine.steps.map((s) => s.role ?? s.kind)).toEqual(['login', 'submit', 'code_method', 'send_code', 'email_code', 'skip', 'verify']);
    // Selectors, roles and the login's label: no reference of the run, no masked username, no page text.
    expect(JSON.stringify(rows.map((r) => r.routine))).not.toMatch(/login-1|o•••|example\.test|Waited|characters/);
    // An audit row says what was learned (ids and counts).
    const audit = await prisma.auditEvent.findMany({ where: { actorUserId: o.userId, action: 'kgraph.sign_in_routine.learned' } });
    expect(audit.map((a) => (a.meta as { site: string }).site).sort()).toEqual(['att.com', 'marriott.com']);
  });

  it('an active routine is kept; three replays in a row that did not match retire it, and the next clean run learns it again', async () => {
    const o = await owner('keep');
    const first = await finishedRun(o, ATT, { origin: 'https://signin.att.com' });
    const learned = await routines.learnFromRun(o.userId, first.id);
    expect(learned.outcome).toBe('learned');
    const id = (learned as { routineId: string }).routineId;
    const second = await finishedRun(o, ATT, { origin: 'https://signin.att.com' });
    expect(await routines.learnFromRun(o.userId, second.id)).toEqual({ outcome: 'kept', site: 'att.com' });
    expect((await routines.active(o.userId)).map((r) => r.site)).toEqual(['att.com']);

    await routines.recordReplay(o.userId, id, true);
    for (let i = 0; i < ROUTINE_RETIRE_AFTER_MISSES; i += 1) await routines.recordReplay(o.userId, id, false);
    const [row] = await stored(o.userId);
    expect([row!.state, row!.replays, row!.misses]).toEqual(['retired', 4, 3]);
    expect(await routines.active(o.userId)).toEqual([]);

    const third = await finishedRun(o, ATT, { origin: 'https://signin.att.com' });
    expect(await routines.learnFromRun(o.userId, third.id)).toEqual({ outcome: 'learned', site: 'att.com', routineId: id, replaced: true });
    expect((await stored(o.userId)).map((r) => [r.state, r.sourceRunId, r.misses])).toEqual([['active', third.id, 0]]);
  });

  it('a run that asked a person to sign in, a failed run, a run with the Knowledge Graph off and a benchmark trial learn nothing', async () => {
    const asked = await owner('asked');
    const withHandoff = [...ATT.steps.slice(0, 6), { seq: 6.5, kind: 'handoff', action: null, args: { kind: 'login', input: 'credentials' }, ok: true }, ...ATT.steps.slice(5)].map((s, i) => ({ ...s, seq: i + 1 }));
    const r1 = await finishedRun(asked, ATT, { origin: 'https://signin.att.com', steps: withHandoff });
    expect(await routines.learnFromRun(asked.userId, r1.id)).toEqual({ outcome: 'not_learned', site: 'att.com', reason: 'the run asked a person during the sign-in' });
    const r2 = await finishedRun(asked, ATT, { origin: 'https://signin.att.com', status: 'failed' });
    await app.get(KgraphAfterRun).finished(asked.userId, r2.id, 'failed');
    expect(await stored(asked.userId)).toEqual([]);

    const off = await owner('off', false);
    const r3 = await finishedRun(off, ATT, { origin: 'https://signin.att.com' });
    await app.get(KgraphAfterRun).finished(off.userId, r3.id, 'succeeded');
    expect(await routines.learnFromRun(off.userId, r3.id)).toEqual({ outcome: 'off' });
    expect(await stored(off.userId)).toEqual([]);

    const bench = await owner('bench');
    const r4 = await finishedRun(bench, ATT, { origin: 'https://signin.att.com', trigger: 'benchmark' });
    expect(await routines.learnFromRun(bench.userId, r4.id)).toEqual({ outcome: 'off' });
    expect(await stored(bench.userId)).toEqual([]);
  });

  it('Delete everything learned removes the routines; the response keeps its shape', async () => {
    const o = await owner('purge');
    const run = await finishedRun(o, MARRIOTT, { origin: 'https://www.marriott.com' });
    await routines.learnFromRun(o.userId, run.id);
    expect(await stored(o.userId)).toHaveLength(1);
    const r = await call(o.token, 'DELETE', '/kgraph');
    expect(r.statusCode).toBe(200);
    expect(Object.keys(r.json<{ data: { deleted: Record<string, number> } }>().data.deleted).sort()).toEqual(['edges', 'evidence', 'ledger', 'nodes', 'procedures', 'reviews', 'runs', 'siteFacts', 'tasks', 'traces', 'versions']);
    expect(await stored(o.userId)).toEqual([]);
  });
});
