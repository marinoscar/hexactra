import { Injectable, type OnModuleInit } from '@nestjs/common';
import { DoctorCheckRegistry, type DoctorCheck, type DoctorCheckOutcome } from '@marinoscar/platform-api/doctor';

import { RUN_NEEDS_YOU_EVENT } from '../platform/notifications/hexactra.notifications';
import { PrismaService } from '../prisma/prisma.service';

const DAY_MS = 24 * 60 * 60_000;
const THROTTLED = /rate.?limit|throttl|too many|\b429\b/i;

/** The counts the check reports (pure input of {@link runNotificationsOutcome}). */
export interface RunNotificationsFacts {
  /** `runs.needs_you` push deliveries (Web Push or the Android app) in the last 24 h. */
  pushSent: number;
  pushFailed: number;
  pushThrottled: number;
  /** Active push subscriptions of each user who was sent `runs.needs_you` in the last 24 h, as counts (no user). */
  subscriptionsPerUser: number[];
}

/** The verdict (pure): a failed or throttled push, or a notified user with no device, warns. */
export function runNotificationsOutcome(f: RunNotificationsFacts): DoctorCheckOutcome {
  const perUser = [...f.subscriptionsPerUser].sort((a, b) => b - a);
  const none = perUser.filter((n) => n === 0).length;
  const data = { pushSent: f.pushSent, pushFailed: f.pushFailed, pushThrottled: f.pushThrottled, usersNotified: perUser.length, usersWithoutPush: none, subscriptionsPerUser: perUser.join(',') || null };
  const counts = `${f.pushSent} sent, ${f.pushFailed} failed, ${f.pushThrottled} throttled; push subscriptions per notified user: ${perUser.length ? perUser.join(', ') : 'none notified'}`;
  if (f.pushFailed || f.pushThrottled || none) {
    return {
      status: 'warn',
      detail: `"An agent needs you" over push in the last 24 h: ${counts}.`,
      remedy: 'Each handoff step of a run export shows its notification per channel (`notified`). Re-enable notifications on the device (Settings → Notifications) and check Web Push in Administration → Browser notifications.',
      data,
    };
  }
  return { status: 'pass', detail: `"An agent needs you" over push in the last 24 h: ${counts}.`, data };
}

/**
 * `runs.notifications` in the admin Doctor (E58.26): what the owner's "An agent needs you" notifications did over push in the last
 * 24 h (sent, failed, throttled) and how many push subscriptions each notified user has. Counts only: no user, address, endpoint or
 * error text. Read-only; sends nothing.
 */
@Injectable()
export class RunNotificationsDoctorCheck implements DoctorCheck, OnModuleInit {
  readonly id = 'runs.notifications';
  readonly category = 'runs';
  readonly label = 'Run notifications';

  constructor(
    private readonly registry: DoctorCheckRegistry,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async facts(now = new Date()): Promise<RunNotificationsFacts> {
    const since = new Date(now.getTime() - DAY_MS);
    const rows = await this.prisma.notificationDelivery.findMany({
      where: { eventKey: RUN_NEEDS_YOU_EVENT, createdAt: { gte: since } },
      select: { userId: true, channel: true, status: true, error: true },
      take: 10_000,
    });
    // A user with no device gets a failed "No push subscriptions" row: counted as a user without push, not as a failed push.
    const push = rows.filter((r) => (r.channel === 'push' || r.channel === 'android_app') && !/^No push subscriptions/i.test(r.error ?? ''));
    const users = [...new Set(rows.map((r) => r.userId).filter((u): u is string => !!u))];
    const subs = users.length ? await this.prisma.pushSubscription.groupBy({ by: ['userId'], where: { userId: { in: users } }, _count: { _all: true } }) : [];
    const byUser = new Map(subs.map((s) => [s.userId, s._count._all]));
    return {
      pushSent: push.filter((r) => r.status === 'sent').length,
      pushFailed: push.filter((r) => r.status === 'failed' && !THROTTLED.test(r.error ?? '')).length,
      pushThrottled: push.filter((r) => r.status === 'failed' && THROTTLED.test(r.error ?? '')).length,
      subscriptionsPerUser: users.map((u) => byUser.get(u) ?? 0),
    };
  }

  async run(): Promise<DoctorCheckOutcome> {
    try {
      return runNotificationsOutcome(await this.facts());
    } catch (e) {
      return { status: 'skip', detail: 'Could not read the notification deliveries.', error: e instanceof Error ? e.message.slice(0, 200) : 'unknown' };
    }
  }
}
