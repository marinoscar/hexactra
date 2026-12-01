// E58.26: what a request's notification did, from the platform's delivery rows (codes only), never silent when a channel fails,
// and the Doctor's verdict on the last 24 h.
import { runNotificationsOutcome } from '../src/tasks/run-notifications.doctor-check';
import { RunNotifier, notifiedFrom } from '../src/tasks/run-notifier';

const AT = new Date('2026-12-01T18:04:34Z');
const row = (channel: string, status: string, error: string | null = null) => ({ channel, status, error });

describe('notifiedFrom', () => {
  it('reads each channel from its rows; a channel with no row is off', () => {
    expect(notifiedFrom([row('browser', 'sent'), row('push', 'sent')], AT)).toEqual({ at: AT.toISOString(), channels: { browser: 'sent', push: 'sent', email: 'off' } });
  });
  it('a failed push is failed, a rate limit is throttled, a row still queued is failed', () => {
    expect(notifiedFrom([row('push', 'failed', 'Push failed for all 1 subscription(s) (0 pruned).')], AT).channels.push).toBe('failed');
    expect(notifiedFrom([row('email', 'failed', 'Provider rate limit: 429 Too Many Requests')], AT).channels.email).toBe('throttled');
    expect(notifiedFrom([row('email', 'failed', 'refused')], AT, true).channels.email).toBe('throttled');
    expect(notifiedFrom([row('browser', 'queued')], AT).channels.browser).toBe('failed');
  });
  it('no device is off, the Android app counts as push, and one device that got it is enough', () => {
    expect(notifiedFrom([row('push', 'failed', 'No push subscriptions for this user')], AT).channels.push).toBe('off');
    expect(notifiedFrom([row('android_app', 'sent')], AT).channels.push).toBe('sent');
    expect(notifiedFrom([row('push', 'failed', 'x'), row('android_app', 'sent')], AT).channels.push).toBe('sent');
  });
});

describe('RunNotifier: a request notification is never silent', () => {
  const config = { get: () => 'https://console.example.test' } as never;
  const run = { id: 'run-1', goal: 'Sign in' };

  function fakes(opts: { notifyNow: () => Promise<unknown>; rows?: ReturnType<typeof row>[] }) {
    const updates: unknown[] = [];
    const counted: [string, string][] = [];
    const prisma = {
      notificationDelivery: { findMany: async () => opts.rows ?? [] },
      runStep: { findFirst: async () => ({ id: 'step-5' }) },
      runStepNotified: { create: async (a: unknown) => void updates.push(a) },
    };
    const metrics = { notificationFailed: (e: string, c: string) => void counted.push([e, c]) };
    const notifier = new RunNotifier(config, { notify: async () => undefined, notifyNow: opts.notifyNow } as never, undefined, undefined, undefined, prisma as never, metrics as never);
    return { notifier, updates, counted };
  }

  it('records the channels on the handoff step and counts a failed push', async () => {
    const f = fakes({ notifyNow: async () => ({ rateLimited: false, retryAfterMs: null }), rows: [row('browser', 'sent'), row('push', 'failed', 'Push failed for all 1 subscription(s)')] });
    await f.notifier.needsYou('u1', run, 'Please sign in', 'login', 'credentials', null);
    await f.notifier.settled();
    expect(f.updates).toEqual([{ data: { stepId: 'step-5', notified: expect.objectContaining({ channels: { browser: 'sent', push: 'failed', email: 'off' } }) } }]);
    expect(f.counted).toEqual([['runs.needs_you', 'push']]);
  });

  it('a dispatch that throws never fails the run: the result is still recorded', async () => {
    const f = fakes({ notifyNow: async () => { throw new Error('boom'); } });
    await expect(f.notifier.needsYou('u1', run, 'Please sign in', 'login', 'credentials', null)).resolves.toBeUndefined();
    await f.notifier.settled();
    expect(f.updates).toHaveLength(1);
    expect(f.counted).toEqual([['runs.needs_you', 'all']]);
  });

  it('a benchmark trial sends nothing', async () => {
    let sent = 0;
    const f = fakes({ notifyNow: async () => void sent++ });
    await f.notifier.needsYou('u1', { ...run, trigger: 'benchmark' }, 'p', 'login', 'credentials', null);
    await f.notifier.settled();
    expect(sent).toBe(0);
    expect(f.updates).toHaveLength(0);
  });
});

describe('runNotificationsOutcome (Doctor)', () => {
  it('passes when every push went out and every notified user has a device', () => {
    expect(runNotificationsOutcome({ pushSent: 3, pushFailed: 0, pushThrottled: 0, subscriptionsPerUser: [2, 1] })).toMatchObject({ status: 'pass', data: { subscriptionsPerUser: '2,1' } });
  });
  it('warns on a failed or throttled push, or a notified user with no device, with a remedy', () => {
    for (const f of [
      { pushSent: 1, pushFailed: 1, pushThrottled: 0, subscriptionsPerUser: [1] },
      { pushSent: 1, pushFailed: 0, pushThrottled: 1, subscriptionsPerUser: [1] },
      { pushSent: 0, pushFailed: 0, pushThrottled: 0, subscriptionsPerUser: [0] },
    ]) {
      const o = runNotificationsOutcome(f);
      expect(o.status).toBe('warn');
      expect(o.remedy).toBeTruthy();
    }
  });
});
