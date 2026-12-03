// E59.2 (#1293): the health check's pure rules: the default-on rule, the site, the verdict, the notification and the Doctor's outcome.
import { HEXACTRA_NOTIFICATIONS, TASK_HEALTH_CHECK_FAILED_EVENT, hexactraPushPayload } from '../src/platform/notifications/hexactra.notifications';
import { RunNotifier } from '../src/tasks/run-notifier';
import { connectionCode, healthCheckDefault, healthCheckOn, healthVerdict, median, taskSite, type HealthFacts } from '../src/tasks/task-health';
import { taskHealthOutcome } from '../src/tasks/task-health.doctor-check';

const base: HealthFacts = { status: 'succeeded', stopReason: 'finished', error: null, durationMs: 120_000, medianMs: 120_000, history: 5, asks: [], savedLoginTried: false, site: 'marriott.com' };

describe('the default-on rule', () => {
  it.each([
    ['ATT keep-alive', 'Read my balance'],
    ['Marriott - Keep Alive', 'Read my points'],
    ['Bank', 'Keep my AT&T session active. Read only; change nothing.'],
    ['Airline', 'keep alive the session'],
    ['Mail', 'Keepalive for the webmail'],
  ])('is on for %s / %s', (name, goal) => expect(healthCheckDefault({ name, goal })).toBe(true));

  it.each([
    ['Weekly report', 'Download the weekly report'],
    ['Sign in', 'Sign in and tick Keep me signed in, then read the balance'],
    ['Keeper', 'Keep a list alive in my notes'],
  ])('is off for %s / %s', (name, goal) => expect(healthCheckDefault({ name, goal })).toBe(false));

  it("the owner's switch wins over the rule", () => {
    expect(healthCheckOn({ name: 'Marriott keep-alive', goal: '' }, false)).toBe(false);
    expect(healthCheckOn({ name: 'Weekly report', goal: '' }, true)).toBe(true);
    expect(healthCheckOn({ name: 'Marriott keep-alive', goal: '' }, null)).toBe(true);
  });
});

describe('the site', () => {
  it('is the registrable domain of the goal\'s first address, else the allowed sites, else the first page', () => {
    expect(taskSite({ goal: '1. Go to [https://www.marriott.com/loyalty/myAccount/activity.mi](https://www.marriott.com/x)' })).toBe('marriott.com');
    expect(taskSite({ goal: 'Go to https://www.att.com/acctmgmt/billing/mybillingcenter.' })).toBe('att.com');
    expect(taskSite({ goal: 'Read my points', allowedDomains: ['www.hilton.com'] })).toBe('hilton.com');
    expect(taskSite({ goal: 'Read my points' }, 'https://login.example.co.uk/a')).toBe('example.co.uk');
    expect(taskSite({ goal: 'Read my points' })).toBeNull();
  });
});

describe('the verdict', () => {
  it('an ordinary success is ok; a cancel by the owner says nothing', () => {
    expect(healthVerdict(base)).toEqual({ ok: true });
    expect(healthVerdict({ ...base, status: 'cancelled', stopReason: 'cancelled' })).toBeNull();
  });

  it('a password question after a saved login: "asked for the password (saved login rejected)"', () => {
    expect(healthVerdict({ ...base, asks: [{ kind: 'login', source: null }], savedLoginTried: true })).toMatchObject({ ok: false, problem: 'asked', reason: 'marriott.com asked for the password (saved login rejected)' });
    expect(healthVerdict({ ...base, asks: [{ kind: 'login', source: null }] })).toMatchObject({ problem: 'asked', reason: 'marriott.com asked for the password (no saved login was used)' });
    expect(healthVerdict({ ...base, status: 'failed', asks: [{ kind: 'code', source: null }] })).toMatchObject({ problem: 'asked', reason: 'marriott.com asked for a verification code' });
  });

  it('a confirmation is not a sign-in question; a stall (stop reason or takeover request) is a stall', () => {
    expect(healthVerdict({ ...base, asks: [{ kind: 'confirmation', source: null }] })).toEqual({ ok: true });
    expect(healthVerdict({ ...base, status: 'failed', stopReason: 'stalled' })).toMatchObject({ problem: 'stalled' });
    expect(healthVerdict({ ...base, asks: [{ kind: 'other', source: 'stall' }] })).toMatchObject({ problem: 'stalled' });
  });

  it('a failure names its first line; a connection code uses the plain-language table (#1245)', () => {
    expect(healthVerdict({ ...base, status: 'failed', error: 'The agent could not reach the goal' })).toMatchObject({ problem: 'failed', reason: 'The run failed: The agent could not reach the goal' });
    const v = healthVerdict({ ...base, status: 'failed', error: 'gmail_search: TOKEN_REJECTED' });
    expect(v).toMatchObject({ ok: false, problem: 'connection' });
    expect(connectionCode(['The account "Work" must be connected again by the owner.'])).toBe('CONNECTION_NEEDS_RECONNECT');
    expect(connectionCode(['NOTHING_HERE at all'])).toBeNull();
  });

  it('slow: over 3x the median of at least 3 earlier successes', () => {
    expect(healthVerdict({ ...base, durationMs: 7 * 60_000, medianMs: 2 * 60_000 })).toMatchObject({ problem: 'slow', reason: 'It took 7 min, over 3× its usual 2 min' });
    expect(healthVerdict({ ...base, durationMs: 6 * 60_000, medianMs: 2 * 60_000 })).toEqual({ ok: true });
    expect(healthVerdict({ ...base, durationMs: 7 * 60_000, medianMs: 2 * 60_000, history: 2 })).toEqual({ ok: true });
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});

describe('the notification', () => {
  const reg = HEXACTRA_NOTIFICATIONS.find((r) => r.event.key === TASK_HEALTH_CHECK_FAILED_EVENT)!;

  it('is registered on, for the browser and push, and leads to the run', () => {
    expect(reg.event).toMatchObject({ defaultEnabled: true });
    expect(reg.event.channels).toEqual(expect.arrayContaining(['browser', 'push']));
    expect(reg.browserTemplate!({ runId: 'r1', title: 'Marriott keep-alive needs attention', reason: 'marriott.com asked for the password (saved login rejected)', fix: 'Update your saved login.' } as never)).toEqual({
      title: 'Marriott keep-alive needs attention',
      body: 'marriott.com asked for the password (saved login rejected). Update your saved login.',
      link: '/runs/r1',
    });
    expect(hexactraPushPayload(reg.event as never, { taskId: 't1' })).toMatchObject({ tag: 'health-t1', urgency: 'high' });
  });

  it("the notifier sends it with the run's link, and never for a benchmark's run", async () => {
    const sent: unknown[] = [];
    const n = new RunNotifier({ get: () => 'https://console.example.test' } as never, { notify: async (event: string, userId: string, data: unknown) => void sent.push({ event, userId, data }) } as never);
    const e = { taskId: 't1', taskName: 'Marriott keep-alive', title: 'Marriott keep-alive needs attention', problem: 'asked', reason: 'r', fix: 'f', site: 'marriott.com' };
    await n.healthCheckFailed('u1', { id: 'run-1', goal: 'g' }, e);
    await n.healthCheckFailed('u1', { id: 'run-2', goal: 'g', trigger: 'benchmark' }, e);
    expect(sent).toEqual([{ event: TASK_HEALTH_CHECK_FAILED_EVENT, userId: 'u1', data: { runId: 'run-1', ...e, runUrl: 'https://console.example.test/runs/run-1' } }]);
  });
});

describe('the Doctor check tasks.health', () => {
  it('warns with counts when a task failed its last check', () => {
    expect(taskHealthOutcome({ checked: 3, failing: 1 })).toMatchObject({ status: 'warn', data: { checked: 3, failing: 1 } });
    expect(taskHealthOutcome({ checked: 3, failing: 0 })).toMatchObject({ status: 'pass' });
    expect(taskHealthOutcome({ checked: 0, failing: 0 })).toMatchObject({ status: 'pass', detail: 'No task has been health-checked yet.' });
  });
});
