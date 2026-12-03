// Health checks (E59.2, #1293): the pure rules. A task's keep-alive runs double as health checks: when a run of a task with the
// check on fails, is stopped by a stall, has to ask the owner for a sign-in or a code, or takes over three times its usual time, the
// owner is told that day with what broke and the one thing to do. Everything here is computed from server-recorded facts (the run's
// status, stop reason and error, its questions' kinds, its steps' action names): never from the model's words.
import { CONNECTION_PROBLEMS, connectionProblem } from '@app/shared/connection-problems';

import { registrableDomain } from '../approvals/approval-match';

/** A run that takes over this many times the task's median duration is slow. */
export const HEALTH_SLOW_FACTOR = 3;
/** How many earlier successful runs the median needs before "slow" is judged. */
export const HEALTH_MIN_HISTORY = 3;
/** How many earlier successful runs the median reads. */
export const HEALTH_HISTORY = 20;

/** What broke, as a code. */
export const HEALTH_PROBLEMS = ['asked', 'stalled', 'failed', 'slow', 'connection'] as const;
export type HealthProblem = (typeof HEALTH_PROBLEMS)[number];

/** The question kinds that mean the site wanted the owner to sign in or prove it is them. */
export const HEALTH_ASK_KINDS = ['login', 'code', 'passkey', 'captcha', 'verification'] as const;

const KEEP_ALIVE = /\bkeep[\s-]*alive\b|\bsessions?\s+(?:is\s+|are\s+)?active\b/i;

/** The default rule: on for a task whose name or goal says keep-alive (keep alive, keep-alive, session active). */
export function healthCheckDefault(task: { name: string; goal: string }): boolean {
  return KEEP_ALIVE.test(task.name) || KEEP_ALIVE.test(task.goal);
}

/** Whether a task's runs are health checks: the owner's switch, else the default rule. */
export function healthCheckOn(task: { name: string; goal: string }, enabled: boolean | null | undefined): boolean {
  return typeof enabled === 'boolean' ? enabled : healthCheckDefault(task);
}

const URL_IN_TEXT = /https?:\/\/[^\s)\]>"'`]+/i;

/**
 * The site a task keeps signed in, as a registrable domain (marriott.com): the first address in its goal, else its first allowed
 * site, else the first page a run of it opened. Null when none is known.
 */
export function taskSite(task: { goal: string; allowedDomains?: readonly string[] | null }, firstPage?: string | null): string | null {
  const inGoal = task.goal.match(URL_IN_TEXT)?.[0] ?? null;
  const allowed = (task.allowedDomains ?? []).find((d) => d.trim().length > 0) ?? null;
  for (const candidate of [inGoal, allowed ? `https://${allowed.replace(/^\*?\.+/, '').replace(/^https?:\/\//i, '')}` : null, firstPage ?? null]) {
    const site = registrableDomain(candidate);
    if (site) return site;
  }
  return null;
}

/** The median of a list of durations, or null for an empty one. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** The facts of one finished run that the verdict reads (all server-recorded). */
export interface HealthFacts {
  status: 'succeeded' | 'failed' | 'cancelled';
  stopReason: string | null;
  /** The run's error, first line only. */
  error: string | null;
  /** Failed steps' summaries (a connection's code may be named there). */
  failedSummaries?: readonly string[];
  durationMs: number | null;
  /** The median duration of the task's earlier successful runs, with how many there were. */
  medianMs: number | null;
  history: number;
  /** The run's questions to the owner: kind and source (`stall` for a stall's takeover request). */
  asks: readonly { kind: string; source: string | null }[];
  /** Whether the run typed a saved login before it asked (the saved login was rejected). */
  savedLoginTried: boolean;
  site: string | null;
}

export type HealthVerdict = { ok: true } | { ok: false; problem: HealthProblem; reason: string; fix: string } | null;

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));
const CODE_TOKEN = /\b[A-Z][A-Z0-9_]{3,}\b/g;

/** The code of a connection problem the run's error or a failed step names, from the shared table (#1245); null when none. */
export function connectionCode(texts: readonly (string | null | undefined)[]): string | null {
  for (const t of texts) {
    for (const token of t?.match(CODE_TOKEN) ?? []) if (Object.prototype.hasOwnProperty.call(CONNECTION_PROBLEMS, token) && token !== 'UNKNOWN') return token;
    if (t && /must be connected again/i.test(t)) return 'CONNECTION_NEEDS_RECONNECT';
  }
  return null;
}

/**
 * The verdict of one finished run of a task with the check on (pure). `null`: the run says nothing about the task's health (the owner
 * stopped it before anything went wrong). In order: the site asked for a sign-in or a code, the run got stuck, a connection's problem,
 * the run failed, the run was slow.
 */
export function healthVerdict(f: HealthFacts): HealthVerdict {
  const where = f.site ?? 'The site';
  const ask = f.asks.find((a) => a.source !== 'stall' && (HEALTH_ASK_KINDS as readonly string[]).includes(a.kind));
  if (ask) {
    if (ask.kind === 'login') {
      return f.savedLoginTried
        ? { ok: false, problem: 'asked', reason: `${where} asked for the password (saved login rejected)`, fix: `Update your saved login for ${f.site ?? 'the site'} with the password that works now, then run the task again.` }
        : { ok: false, problem: 'asked', reason: `${where} asked for the password (no saved login was used)`, fix: `Save a login for ${f.site ?? 'the site'} so the check can sign in by itself.` };
    }
    if (ask.kind === 'code') return { ok: false, problem: 'asked', reason: `${where} asked for a verification code`, fix: 'Run the task once while you are there to type the code, and tick "Keep me signed in" or "Remember this device" if the site offers it.' };
    return { ok: false, problem: 'asked', reason: `${where} asked you to prove it is you (${ask.kind})`, fix: 'Run the task once while you are there to answer it.' };
  }
  if (f.stopReason === 'stalled' || f.asks.some((a) => a.source === 'stall')) {
    return { ok: false, problem: 'stalled', reason: 'The run got stuck on the same page', fix: 'Open the run to see where it got stuck; the site may have changed.' };
  }
  if (f.status === 'failed') {
    const code = connectionCode([f.error, ...(f.failedSummaries ?? [])]);
    if (code) {
      const p = connectionProblem(code);
      return { ok: false, problem: 'connection', reason: p.headline.replace(/\.$/, '').slice(0, 300), fix: p.fix.slice(0, 300) };
    }
    return { ok: false, problem: 'failed', reason: `The run failed${f.error ? `: ${f.error.split('\n')[0]!.slice(0, 240)}` : ''}`, fix: 'Open the run to see what went wrong.' };
  }
  if (f.status === 'cancelled') return null;
  if (f.durationMs !== null && f.medianMs !== null && f.history >= HEALTH_MIN_HISTORY && f.durationMs > HEALTH_SLOW_FACTOR * f.medianMs) {
    return { ok: false, problem: 'slow', reason: `It took ${minutes(f.durationMs)} min, over ${HEALTH_SLOW_FACTOR}× its usual ${minutes(f.medianMs)} min`, fix: 'Open the run to see where the time went.' };
  }
  return { ok: true };
}

/** The notification's title: "Marriott keep-alive needs attention". */
export const healthTitle = (taskName: string): string => `${taskName.slice(0, 80)} needs attention`;
