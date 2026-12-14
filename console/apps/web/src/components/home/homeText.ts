// The words the chat's greeting and the Runs page's "Scheduled next" strip use: pure functions, so each is tested alone.
// (They were the Home page's, #430; the Overview page was removed in E63.2, #1495.)
import { zonedDateKey } from '@marinoscar/platform-web/timezone/headless';

import { formatDateTime, formatRelative } from '../../ui';

const DAY = 24 * 60 * 60_000;

/** "Good morning" before noon, "Good afternoon" before 18:00, else "Good evening", by the clock of `timeZone`. */
export function greeting(now: Date | number, timeZone: string): string {
  let hour = new Date(now).getHours();
  try {
    hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone }).format(new Date(now)));
  } catch {
    // A zone the runtime does not know: the browser's clock.
  }
  return hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
}

/** The first word of a display name; null when there is none. */
export function firstName(displayName: string | null | undefined): string | null {
  const first = displayName?.trim().split(/\s+/)[0];
  return first ? first : null;
}

/** "Today 17:00 · in 3 h", "Tomorrow 09:00", "Sat, Nov 21 09:00". */
export function upNextWhen(iso: string, now: Date | number, timeZone: string): string {
  const opts = { timeZone };
  const at = new Date(iso);
  const clock = formatDateTime(at, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...opts });
  const key = (d: Date | number) => zonedDateKey(new Date(d), timeZone);
  const day = key(at);
  const relative = formatRelative(at, now, opts);
  const suffix = relative.startsWith('in ') || relative === 'just now' ? ` · ${relative}` : '';
  if (day !== null && day === key(now)) return `Today ${clock}${suffix}`;
  if (day !== null && day === key(new Date(now).getTime() + DAY)) return `Tomorrow ${clock}${suffix}`;
  const date = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...opts }).format(at);
  return `${date} ${clock}`;
}
