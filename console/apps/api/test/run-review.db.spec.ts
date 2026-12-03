// E59.7: the weekly run review against a real database: the Monday job computes last week's review from the runs' recorded facts,
// stores it once per owner and week, tells the owner once (runs.weekly_review), and the routes serve it and its JSON export.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { RUN_WEEKLY_REVIEW_EVENT } from '../src/platform/notifications/hexactra.notifications';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { RunReviewService } from '../src/run-insights/run-review.service';
import { reviewWeek } from '../src/run-insights/run-review';

let app: NestFastifyApplication;
let prisma: PrismaService;
let reviews: RunReviewService;

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  prisma = app.get(PrismaService);
  reviews = app.get(RunReviewService, { strict: false });
});
afterAll(async () => {
  await app?.close();
});

async function user(email: string): Promise<{ id: string; token: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { id: me.json<{ data: { id: string } }>().data.id, token };
}

/** A Marriott keep-alive week like the owner's: one run asked for the sign-in twice, its push failed, its recording stood still. */
async function marriottWeek(uid: string, weekFrom: Date) {
  const task = await prisma.task.create({ data: { userId: uid, name: 'Marriott - Keep Alive', goal: 'Keep my Marriott session active and read my points.' } });
  const at = (h: number) => new Date(weekFrom.getTime() + h * 3_600_000);
  const asked = await prisma.run.create({
    data: { userId: uid, taskId: task.id, goal: task.goal, trigger: 'schedule', status: 'succeeded', stopReason: 'finished', createdAt: at(30), startedAt: at(30), finishedAt: new Date(at(30).getTime() + 20 * 60_000), activeMs: 4 * 60_000, modelMs: 3 * 60_000, modelCalls: 40 },
  });
  const steps = [
    { seq: 1, kind: 'action', action: 'navigate', args: { url: 'https://www.marriott.com/loyalty/myAccount/activity.mi' }, ok: true, summary: 'navigated', durationMs: 6000 },
    { seq: 2, kind: 'action', action: 'saved_logins', args: {}, ok: true, summary: 'looked up saved logins: no match (no match for origin)', durationMs: 300 },
    { seq: 3, kind: 'handoff', action: null, args: { kind: 'login', input: 'credentials' }, ok: true, summary: 'asked a person (login): Please sign in', durationMs: 100, reasoning: 'SECRET-REASONING the password is hunter2' },
    { seq: 4, kind: 'handoff', action: 'answered', args: {}, ok: true, summary: 'The owner provided the sign-in', durationMs: 0 },
    { seq: 5, kind: 'handoff', action: null, args: { kind: 'login', input: 'credentials' }, ok: true, summary: 'asked a person (login): Marriott did not accept the sign-in', durationMs: 100 },
    { seq: 6, kind: 'handoff', action: 'answered', args: {}, ok: true, summary: 'The owner provided the sign-in', durationMs: 0 },
    { seq: 7, kind: 'action', action: 'wait_for', args: { selector: 'button' }, ok: false, summary: 'timed out waiting for button', durationMs: 15_389 },
  ];
  for (const s of steps) await prisma.runStep.create({ data: { runId: asked.id, ...(s as Omit<typeof s, 'args'>), args: s.args as object, createdAt: new Date(asked.startedAt!.getTime() + s.seq * 30_000) } });
  const handoff = await prisma.runStep.findFirstOrThrow({ where: { runId: asked.id, seq: 3 } });
  await prisma.runStepNotified.create({ data: { stepId: handoff.id, notified: { at: at(30).toISOString(), channels: { browser: 'sent', push: 'failed', email: 'sent' } } } });
  await prisma.runRecording.create({ data: { runId: asked.id, userId: uid, status: 'ready', frames: 900, longestGapMs: 42_000 } });
  const failed = await prisma.run.create({
    data: { userId: uid, taskId: task.id, goal: task.goal, trigger: 'schedule', status: 'failed', stopReason: 'stalled', createdAt: at(60), startedAt: at(60), finishedAt: new Date(at(60).getTime() + 5 * 60_000), activeMs: 5 * 60_000, modelMs: 60_000, modelCalls: 10 },
  });
  // Outside the week (after it): not reviewed.
  await prisma.run.create({ data: { userId: uid, taskId: task.id, goal: task.goal, trigger: 'manual', status: 'failed', createdAt: at(24 * 7 + 1) } });
  // A benchmark trial in the week: not the owner's work, left out.
  await prisma.run.create({ data: { userId: uid, goal: 'trial', trigger: 'benchmark', status: 'failed', createdAt: at(10) } });
  return { task, asked, failed };
}

describe('the weekly run review (E59.7)', () => {
  it('computes last week on Monday 08:00, stores it once, notifies once, and serves it and its export', async () => {
    const owner = await user(`review-${Date.now()}@example.test`);
    const tz = await reviews.timeZoneOf(owner.id);
    const monday9 = new Date(reviewWeek(new Date('2026-12-10T12:00:00Z'), tz).dueAt.getTime() + 3_600_000);
    const week = reviewWeek(monday9, tz);
    const { asked, failed, task } = await marriottWeek(owner.id, week.from);

    // Before Monday 08:00 this week's review is not due.
    const early = new Date(week.dueAt.getTime() - 60_000);
    await reviews.sweep(early);
    expect(await prisma.runReview.count({ where: { userId: owner.id, weekStart: week.weekStart } })).toBe(0);

    const since = new Date();
    expect(await reviews.sweep(monday9)).toBeGreaterThanOrEqual(1);
    const row = await prisma.runReview.findUniqueOrThrow({ where: { userId_weekStart: { userId: owner.id, weekStart: week.weekStart } } });
    expect(row.notifiedAt).not.toBeNull();
    const deliveries = await prisma.notificationDelivery.findMany({ where: { userId: owner.id, eventKey: RUN_WEEKLY_REVIEW_EVENT, createdAt: { gte: since } } });
    expect(deliveries.some((d) => d.channel === 'browser' && d.status === 'sent')).toBe(true);

    // A second sweep does nothing: once per owner and week.
    await reviews.sweep(new Date(monday9.getTime() + 3_600_000));
    expect(await prisma.notificationDelivery.count({ where: { userId: owner.id, eventKey: RUN_WEEKLY_REVIEW_EVENT } })).toBe(deliveries.length);

    const auth = { authorization: `Bearer ${owner.token}` };
    const got = await app.inject({ method: 'GET', url: `/api/runs/reviews/${week.weekStart}`, headers: auth });
    expect(got.statusCode).toBe(200);
    const review = got.json<{ data: Record<string, any> }>().data;
    expect(review.overall).toMatchObject({ runs: 2, finished: 2, succeeded: 1, failed: 1 });
    expect(review.failures).toEqual([expect.objectContaining({ taskId: task.id, failed: 1, stopReasons: [{ reason: 'stalled', runs: 1 }] })]);
    expect(review.signIn).toEqual([expect.objectContaining({ site: 'marriott.com', askedForLogin: 2, noSavedLogin: 1 })]);
    expect(review.repeatedCards).toEqual([{ runId: asked.id, task: 'Marriott - Keep Alive', kind: 'login', cards: 2 }]);
    expect(review.notifications).toEqual([expect.objectContaining({ runId: asked.id, channels: { browser: 'sent', push: 'failed', email: 'sent' } })]);
    expect(review.recordings).toEqual([expect.objectContaining({ runId: asked.id, longestGapMs: 42_000 })]);
    expect(review.healthChecks.map((h: { runId: string; problem: string }) => [h.runId, h.problem]).sort()).toEqual([[asked.id, 'asked_login'], [failed.id, 'stalled']].sort());
    expect(review.slowSteps[0]).toMatchObject({ runId: asked.id, tool: 'wait_for', ms: 15_389 });
    expect(review.findings.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(review)).not.toContain('SECRET-REASONING');

    const list = (await app.inject({ method: 'GET', url: '/api/runs/reviews', headers: auth })).json<{ data: { reviews: { weekStart: string; runs: number }[] } }>().data.reviews;
    expect(list[0]).toMatchObject({ weekStart: week.weekStart, runs: 2 });
    expect((await app.inject({ method: 'GET', url: '/api/runs/reviews/latest', headers: auth })).json<{ data: { weekStart: string } }>().data.weekStart).toBe(week.weekStart);

    const exp = (await app.inject({ method: 'GET', url: `/api/runs/reviews/${week.weekStart}/export`, headers: auth })).json<{ data: Record<string, any> }>().data;
    expect(exp.type).toBe('hexactra.run-review');
    expect(exp.review.weekStart).toBe(week.weekStart);
    // The run dataset's shape (scripts/runs/analyze-dataset.mjs reads datasets.runs.rows and datasets.findings.rows).
    expect(exp.datasets.runs.rows.map((r: { run_id: string }) => r.run_id).sort()).toEqual([asked.id, failed.id].sort());
    expect(exp.datasets.runs.rows[0]).toEqual(expect.objectContaining({ status: expect.any(String), task_name: 'Marriott - Keep Alive', cost_usd: expect.any(Number) }));
    expect(Array.isArray(exp.datasets.findings.rows)).toBe(true);
    expect(JSON.stringify(exp)).not.toContain('SECRET-REASONING');

    // Not another user's: 404.
    const other = await user(`review-other-${Date.now()}@example.test`);
    expect((await app.inject({ method: 'GET', url: `/api/runs/reviews/${week.weekStart}`, headers: { authorization: `Bearer ${other.token}` } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/runs/reviews/not-a-week', headers: auth })).statusCode).toBe(400);
  });

  it('"Compute now" stores last week without a notification', async () => {
    const owner = await user(`review-now-${Date.now()}@example.test`);
    const res = await app.inject({ method: 'POST', url: '/api/runs/reviews', headers: { authorization: `Bearer ${owner.token}` } });
    expect(res.statusCode).toBe(200);
    const review = res.json<{ data: { weekStart: string; overall: { runs: number }; findings: unknown[]; summary: string | null } }>().data;
    expect(review.overall.runs).toBe(0);
    expect(review.findings).toEqual([]);
    expect(review.summary).toBeNull();
    expect(await prisma.runReview.count({ where: { userId: owner.id, weekStart: review.weekStart } })).toBe(1);
    expect(await prisma.notificationDelivery.count({ where: { userId: owner.id, eventKey: RUN_WEEKLY_REVIEW_EVENT } })).toBe(0);
  });
});
