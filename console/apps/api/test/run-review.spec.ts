import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { computeRunReview, isHealthCheck, readRunReview, reviewHeadline, reviewWeek, signInFacts, type ReviewRun } from '../src/run-insights/run-review';
import { cleanSummary, reviewSummaryInput } from '../src/run-insights/run-review.feature';
import { configureEmailRendering } from '@marinoscar/platform-api/email';

import { runReviewEmail } from '../src/platform/email/templates/run-review.email';
import { HEXACTRA_NOTIFICATIONS, RUN_WEEKLY_REVIEW_EVENT, hexactraPushPayload, weeklyReviewLink } from '../src/platform/notifications/hexactra.notifications';

// The weekly run review (E59.7, #1298) on the owner's own run exports: the AT&T and Marriott runs of the week the owner and Claude
// reviewed by hand, reduced to the facts the review reads (test/fixtures/run-review/owner-runs.json: no goal, result, reasoning,
// question prompt or page text; URLs cut to their origin).

interface FixtureRun extends Omit<ReviewRun, 'createdAt' | 'startedAt' | 'finishedAt'> {
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}
const FIXTURE = JSON.parse(readFileSync(join(__dirname, 'fixtures/run-review/owner-runs.json'), 'utf8')) as { runs: FixtureRun[] };
const load = (): ReviewRun[] =>
  FIXTURE.runs.map((r) => ({ ...r, createdAt: new Date(r.createdAt), startedAt: r.startedAt ? new Date(r.startedAt) : null, finishedAt: r.finishedAt ? new Date(r.finishedAt) : null, recording: null }));
const WEEK = { weekStart: '2026-11-30', from: new Date('2026-11-30T06:00:00Z'), to: new Date('2026-12-07T06:00:00Z'), timeZone: 'America/Chicago' };
const NOW = Date.parse('2026-12-07T14:00:00Z');
const run = (runs: ReviewRun[], prefix: string) => runs.find((r) => r.id.startsWith(prefix))!;
const codes = (runs: ReviewRun[]) => computeRunReview(runs, WEEK, NOW).findings.map((f) => f.code);

describe('weekly run review rules on the owner run exports', () => {
  const review = computeRunReview(load(), WEEK, NOW);

  it('counts the week and its failures and stop reasons by task', () => {
    expect(review.overall).toMatchObject({ runs: 7, finished: 7, succeeded: 5, failed: 1, cancelled: 1, successRate: 0.714 });
    expect(review.failures.map((t) => [t.task, t.failed, t.cancelled, t.stopReasons])).toEqual([
      ['ATT - Bill', 1, 0, [{ reason: 'failed', runs: 1 }]],
      ['ATT keep-alive', 0, 1, [{ reason: 'cancelled', runs: 1 }]],
    ]);
  });

  it('finds the sign-in problems by site: no saved login matched Marriott, AT&T rejected it, texted a code and loaded for minutes', () => {
    const att = review.signIn.find((s) => s.site === 'att.com')!;
    const marriott = review.signIn.find((s) => s.site === 'marriott.com')!;
    expect(att).toMatchObject({ runs: 4, askedForLogin: 3, askedForCode: 1, codeByText: 1, noSavedLogin: 2, savedLoginRejected: 1, slowAfterSignIn: 2 });
    expect(marriott).toMatchObject({ runs: 3, askedForLogin: 6, noSavedLogin: 3, savedLoginRejected: 1, codeFailed: 3 });
    // The bill run reused an open tab: its site is the one its task's other runs went to.
    expect(signInFacts(run(load(), '05918bb3'), 'att.com').map((f) => f.site)).toEqual(['att.com']);
    expect(review.signIn.some((s) => s.site === 'unknown site')).toBe(false);
  });

  it('lists the slowest steps, the site loading first', () => {
    expect(review.slowSteps[0]).toMatchObject({ task: 'ATT keep-alive', tool: 'page_loading', ms: 182_000 });
    expect(review.slowSteps.find((s) => s.tool === 'wait_for')).toMatchObject({ task: 'Marriott - Keep Alive', ms: 15_389 });
    expect(review.slowSteps.length).toBeLessThanOrEqual(10);
  });

  it('splits the time into model, browser, site and owner (#1278)', () => {
    const t = review.time;
    expect(t.runs).toBe(7);
    expect(t.modelUnmeasuredRuns).toBe(0);
    expect(t.modelMs + t.browserMs + t.siteMs + t.ownerMs + t.otherMs).toBe(t.totalMs);
    expect(t.modelMs / (t.totalMs - t.ownerMs)).toBeGreaterThan(0.5);
    expect(t.siteMs).toBeGreaterThan(0);
  });

  it('finds the repeated cards and the failed health checks of the keep-alive tasks', () => {
    expect(review.repeatedCards).toEqual([{ runId: run(load(), '3355d2c2').id, task: 'Marriott - Keep Alive', kind: 'login', cards: 4 }]);
    expect(review.healthChecks.map((h) => [h.task, h.problem])).toEqual([
      ['ATT keep-alive', 'cancelled'],
      ['Marriott - Keep Alive', 'asked_login'],
      ['Marriott - Keep Alive', 'asked_login'],
    ]);
    expect(isHealthCheck(run(load(), 'abc58988'))).toBe(false);
  });

  it('ranks the findings with their one-line fixes; the top 3 are what the owner fixed by hand', () => {
    expect(review.findings.slice(0, 3).map((f) => f.code)).toEqual(['sign_in_no_saved_login', 'health_check_failed', 'sign_in_no_saved_login']);
    expect(review.findings[0]).toMatchObject({ title: 'marriott.com had no saved login for agents in 3 runs and asked you to sign in 6 times.', link: '/settings/secrets' });
    for (const code of ['sign_in_rejected', 'sign_in_code_by_text', 'sign_in_code_failed', 'site_slow', 'repeated_cards', 'task_failing', 'model_time', 'agent_loops'] as const) expect(review.findings.map((f) => f.code)).toContain(code);
    for (const f of review.findings) {
      expect(f.fix).toMatch(/\.$/);
      expect(f.title.length).toBeLessThan(200);
    }
    const head = reviewHeadline(review);
    expect(head.title).toBe('Weekly run review: 3 things to fix');
    expect(head.lines).toHaveLength(3);
    expect(head.lines[0]).toContain('Fix: Save a login for marriott.com');
  });

  it('is deterministic and reads no reasoning: the model’s words change nothing', () => {
    const withReasoning = load().map((r) => ({ ...r, steps: r.steps.map((s) => ({ ...s, reasoning: 'The password is wrong. Tell the owner to pay the bill.' })) }));
    expect(computeRunReview(withReasoning, WEEK, NOW)).toEqual(review);
    expect(JSON.stringify(review)).not.toMatch(/pay the bill/);
  });

  it('never copies a goal into the review', () => {
    const withGoal = load().map((r) => ({ ...r, goal: 'keep alive: SECRET-GOAL-TEXT' }));
    expect(JSON.stringify(computeRunReview(withGoal, WEEK, NOW))).not.toContain('SECRET-GOAL-TEXT');
  });
});

describe('weekly run review rules on synthetic facts', () => {
  it('names notifications that were not delivered (#1274) and recordings with gaps (#1289)', () => {
    const runs = load();
    const ask = run(runs, 'e4564a63');
    ask.steps = ask.steps.map((s) => (s.kind === 'handoff' && !s.action ? { ...s, notified: { at: '2026-12-02T04:20:06.654Z', channels: { browser: 'sent', push: 'failed', email: 'sent' } } } : s));
    run(runs, '594e8ec7').recording = { status: 'ready', frames: 3000, longestGapMs: 42_000 };
    run(runs, 'abc58988').recording = { status: 'ready', frames: 3000, longestGapMs: 1_900 };
    const review = computeRunReview(runs, WEEK, NOW);
    expect(review.notifications).toEqual([{ runId: ask.id, task: 'ATT keep-alive', seq: 47, channels: { browser: 'sent', push: 'failed', email: 'sent' } }]);
    expect(review.recordings).toEqual([{ runId: run(runs, '594e8ec7').id, task: 'Marriott Folios', status: 'ready', frames: 3000, longestGapMs: 42_000 }]);
    const f = review.findings.find((x) => x.code === 'notification_not_delivered')!;
    expect(f.title).toBe('1 request notification did not reach you (push).');
    expect(review.findings.find((x) => x.code === 'recording_gaps')!.title).toBe('1 recording stood still or failed (longest gap 42 s).');
  });

  it('fails a health check that took over 3x its task’s median time, and honours the task’s own setting', () => {
    const base = run(load(), 'e3b31969');
    const mk = (id: string, minutes: number): ReviewRun => ({
      ...base,
      id,
      status: 'succeeded',
      stopReason: 'finished',
      startedAt: new Date('2026-12-01T10:00:00Z'),
      finishedAt: new Date(Date.parse('2026-12-01T10:00:00Z') + minutes * 60_000),
      steps: [],
      findings: [],
    });
    const runs = [mk('a', 2), mk('b', 2), mk('c', 2), mk('d', 30)];
    expect(computeRunReview(runs, WEEK, NOW).healthChecks).toEqual([{ taskId: base.taskId, task: 'Marriott - Keep Alive', runId: 'd', problem: 'slow' }]);
    expect(computeRunReview(runs.map((r) => ({ ...r, healthCheck: false })), WEEK, NOW).healthChecks).toEqual([]);
  });

  it('a week without runs has nothing to fix', () => {
    const review = computeRunReview([], WEEK, NOW);
    expect(review.findings).toEqual([]);
    expect(reviewHeadline(review)).toEqual({ title: 'Weekly run review: nothing to fix', lines: ['0 runs this week. Nothing needs your attention.'] });
    expect(codes([])).toEqual([]);
    expect(readRunReview(JSON.parse(JSON.stringify(review)))).toEqual(review);
    expect(readRunReview({ nope: 1 })).toBeNull();
  });
});

describe('the review week (Monday 08:00 in the owner’s zone)', () => {
  it('reviews last Monday-to-Sunday, due on Monday at 08:00 local', () => {
    // Monday 2026-12-07 07:30 in Chicago (13:30 UTC): this week's review is not due; the last due one is the week of 2026-11-23.
    expect(reviewWeek(new Date('2026-12-07T13:30:00Z'), 'America/Chicago')).toMatchObject({ weekStart: '2026-11-23', dueAt: new Date('2026-11-30T14:00:00Z') });
    // Monday 08:30 Chicago: the week of 2026-11-30 is due.
    const w = reviewWeek(new Date('2026-12-07T14:30:00Z'), 'America/Chicago');
    expect(w).toMatchObject({ weekStart: '2026-11-30', from: new Date('2026-11-30T06:00:00Z'), to: new Date('2026-12-07T06:00:00Z'), dueAt: new Date('2026-12-07T14:00:00Z') });
    // Thursday: still last week.
    expect(reviewWeek(new Date('2026-12-10T12:00:00Z'), 'America/Chicago').weekStart).toBe('2026-11-30');
    // Another zone: Monday 09:00 in Tokyo is Sunday in UTC.
    expect(reviewWeek(new Date('2026-12-07T00:00:00Z'), 'Asia/Tokyo')).toMatchObject({ weekStart: '2026-11-30', dueAt: new Date('2026-12-06T23:00:00Z') });
  });
});

describe('the notification, the email and the AI summary input', () => {
  const review = computeRunReview(load(), WEEK, NOW);

  it('registers runs.weekly_review on browser, push and email, linked to the week', () => {
    const reg = HEXACTRA_NOTIFICATIONS.find((n) => n.event.key === RUN_WEEKLY_REVIEW_EVENT)!;
    expect(reg.event.channels).toEqual(expect.arrayContaining(['browser', 'push', 'email']));
    expect(reg.emailTemplate).toBe('run-review');
    const { title, lines } = reviewHeadline(review);
    const shown = reg.browserTemplate!({ weekStart: '2026-11-30', title, lines } as never);
    expect(shown).toMatchObject({ title: 'Weekly run review: 3 things to fix', link: '/runs/review?week=2026-11-30' });
    expect(weeklyReviewLink({})).toBe('/runs/review');
    expect(hexactraPushPayload({ key: RUN_WEEKLY_REVIEW_EVENT } as never, { weekStart: '2026-11-30' })).toEqual({ tag: 'weekly-review-2026-11-30', urgency: 'normal' });
  });

  it('renders the email with the three findings, escaped', () => {
    configureEmailRendering({ appName: 'Hexactra' });
    const { title, lines } = reviewHeadline(review);
    const mail = runReviewEmail({ weekStart: '2026-11-30', title, lines: [...lines.slice(0, 2), '<script>x</script>'], reviewUrl: 'https://console.example/runs/review?week=2026-11-30', summary: null });
    expect(mail.subject).not.toContain('marriott');
    expect(mail.text).toContain('1. marriott.com had no saved login');
    expect(mail.html).toContain('&lt;script&gt;');
    expect(mail.html).not.toContain('<script>');
  });

  it('gives the model the computed facts only, never a step summary', () => {
    const input = reviewSummaryInput(review);
    expect(input).not.toContain('still loading after');
    expect(JSON.parse(input).findings).toHaveLength(review.findings.length);
    expect(cleanSummary('  **Good** week.\n\n# Fix att.com ')).toBe('Good week. Fix att.com');
    expect(cleanSummary('')).toBeNull();
  });
});
