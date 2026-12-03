// =============================================================================
// The weekly run review (E59.7, #1298): what the owner and Claude did by hand (read the exports, find the failure patterns, propose the
// fixes), computed every Monday from facts the server recorded.
// =============================================================================
//
// Pure: the weekly job (`run-review.service.ts`) and the tests on the owner's run exports read it from here.
//
// Rules (console docs/runs.md, "The weekly run review"):
// - Only server-recorded facts: run rows (status, stop reason, times, model time), step rows (kind, tool, ok, duration, the step's own
//   summary and redacted arguments), the handoff step's question kind, the notification results (#1274), the recording's frame stats
//   (#1289) and the run findings (E52.6, themselves computed from steps). NEVER `reasoning` (the model's words): it is not in the input.
// - Deterministic: the same runs give the same review. The findings' fixes are fixed sentences per rule, never a model's.
// - Texts are short and masked by the caller (`maskSensitive`); a goal never appears in the review (it is read only to tell a keep-alive).
// =============================================================================

import { addDaysToDateKey, getZonedParts, zonedDateKey, zonedDayStart } from '@marinoscar/platform-contract/timezone';

import { registrableDomain } from '../approvals/approval-match';
import { busyWaitMs, runTiming } from '../tasks/run-timing';

/** The review's format. Bump only for an incompatible change; a reader keeps reading older versions. */
export const RUN_REVIEW_VERSION = 1;
/** A step slower than this is a "slow step" (an action's own time, or the site's loading wait). */
export const SLOW_STEP_MS = 5_000;
/** A recording that stood still longer than this has a gap worth naming (#1289 keeps a frame at least every 2 s). */
export const RECORDING_GAP_MS = 5_000;
/** A health-check run slower than this many times its task's median duration this week is a failed check (E59.2's rule). */
export const HEALTH_SLOW_FACTOR = 3;
/** How many findings the notification carries. */
export const REVIEW_TOP = 3;
/** Rows kept per list in the stored review. */
const LIST_MAX = 10;

/** A keep-alive task (E59.2's default-on rule): its name or goal says so. */
export const KEEP_ALIVE_PATTERN = /keep[\s-]?alive|session[\s-]active/i;

export interface ReviewStep {
  seq: number;
  kind: string;
  action: string | null;
  ok: boolean;
  /** The step's own summary, as recorded (masked by the caller). */
  summary: string | null;
  durationMs: number | null;
  /** When the step was recorded. */
  at: Date | string | null;
  /** The redacted arguments as stored (a handoff step's `{ kind, input }`, a navigation's `url`). */
  args: unknown;
  /** What the handoff's notification did (#1274): `{ channels: { browser, push, email } }`, or null. */
  notified?: unknown;
}

export interface ReviewRun {
  id: string;
  taskId: string | null;
  taskName: string | null;
  /** Read only to tell a keep-alive task (`KEEP_ALIVE_PATTERN`); never copied into the review. */
  goal?: string | null;
  status: string;
  stopReason: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  activeMs: number;
  modelMs: number;
  modelCalls: number;
  models?: string[];
  modelTime?: unknown;
  costUsd: number;
  steps: readonly ReviewStep[];
  /** The run's findings (E52.6), codes and severities. */
  findings: readonly { code: string; severity: string }[];
  /** The recording's stats (#1289), or null without a recording. */
  recording?: { status: string; frames: number; longestGapMs: number } | null;
  /** The task's own Health check setting (E59.2) when it is known; otherwise the keep-alive rule decides. */
  healthCheck?: boolean | null;
}

export type ReviewFindingCode =
  | 'task_failing'
  | 'sign_in_no_saved_login'
  | 'sign_in_rejected'
  | 'sign_in_code_by_text'
  | 'sign_in_code_failed'
  | 'site_slow'
  | 'repeated_cards'
  | 'notification_not_delivered'
  | 'recording_gaps'
  | 'health_check_failed'
  | 'model_time'
  | 'waiting_for_owner'
  | 'agent_loops';

export interface ReviewFinding {
  code: ReviewFindingCode;
  /** One line: what happened, with its numbers. */
  title: string;
  /** One line: the one thing to do. A fixed sentence per rule. */
  fix: string;
  /** Where the fix is done, a console path; null when it is not a page. */
  link: string | null;
  runs: number;
  /** The ranking key: runs affected, times how much the rule matters. */
  weight: number;
  exampleRuns: string[];
}

export interface RunReview {
  version: typeof RUN_REVIEW_VERSION;
  /** The reviewed week: its first day (a Monday, YYYY-MM-DD in `timeZone`) and the instants it covers, [from, to). */
  weekStart: string;
  from: string;
  to: string;
  timeZone: string;
  computedAt: string;
  overall: { runs: number; finished: number; succeeded: number; failed: number; cancelled: number; successRate: number | null; costUsd: number };
  /** Failures and stop reasons by task: only tasks with a run that did not succeed. */
  failures: Array<{ taskId: string | null; task: string; runs: number; failed: number; cancelled: number; stopReasons: Array<{ reason: string; runs: number }>; exampleRuns: string[] }>;
  /** Sign-in problems by site (registrable domain). */
  signIn: Array<{ site: string; runs: number; askedForLogin: number; askedForCode: number; codeByText: number; noSavedLogin: number; savedLoginRejected: number; codeFailed: number; slowAfterSignIn: number; exampleRuns: string[] }>;
  /** The slowest steps of the week: an action's own time or a page's loading wait. */
  slowSteps: Array<{ runId: string; task: string; seq: number; tool: string; ms: number; summary: string }>;
  /** Where the running time went, summed over the finished runs (#1278): model, browser and tools, the site, the owner, the rest. */
  time: { runs: number; totalMs: number; modelMs: number; browserMs: number; siteMs: number; ownerMs: number; otherMs: number; modelUnmeasuredRuns: number };
  /** Runs that showed the owner the same kind of card more than once. */
  repeatedCards: Array<{ runId: string; task: string; kind: string; cards: number }>;
  /** Request notifications that did not reach the owner (#1274). */
  notifications: Array<{ runId: string; task: string; seq: number; channels: Record<string, string> }>;
  /** Recordings that stood still or failed (#1289). */
  recordings: Array<{ runId: string; task: string; status: string; frames: number; longestGapMs: number }>;
  /** Health checks (E59.2) that failed: keep-alive runs that failed, stalled, asked for a sign-in or a code, or were slow. */
  healthChecks: Array<{ taskId: string | null; task: string; runId: string; problem: 'failed' | 'cancelled' | 'stalled' | 'asked_login' | 'asked_code' | 'slow' }>;
  /** The run findings (E52.6) of the week, per code. */
  runFindings: Array<{ code: string; severity: string; runs: number }>;
  /** Ranked: the notification carries the first `REVIEW_TOP`. */
  findings: ReviewFinding[];
  /** An optional paragraph a model wrote from this review only (off when AI is off); null otherwise. */
  summary: string | null;
}

const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const FINISHED = new Set(['succeeded', 'failed', 'cancelled']);
const taskLabel = (r: ReviewRun) => r.taskName ?? 'Runs without a task';
const argsOf = (s: ReviewStep): Record<string, unknown> => (s.args && typeof s.args === 'object' && !Array.isArray(s.args) ? (s.args as Record<string, unknown>) : {});
const short = (s: string | null, n = 160) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const secs = (ms: number) => (ms >= 90_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);

/** A question card the run showed its owner: a handoff step that asked (not the answer). */
function cardKind(s: ReviewStep): string | null {
  if (s.kind !== 'handoff' || s.action) return null;
  const k = argsOf(s).kind;
  return typeof k === 'string' && k ? k : 'other';
}

/** Is it a code that came by text message? From the card's own prompt as recorded in the step summary. */
const BY_TEXT = /\b(text message|by text|sms)\b/i;

interface SignInFacts {
  site: string;
  askedForLogin: number;
  askedForCode: number;
  codeByText: number;
  noSavedLogin: number;
  savedLoginRejected: number;
  codeFailed: number;
  slowAfterSignIn: number;
}

/**
 * The sign-in facts of one run, per site: the site is the registrable domain of the run's last navigation before the step, else
 * `fallbackSite` (the site its task's other runs went to: a run that reused an open tab navigates nowhere). `noSavedLogin` is 1 when a
 * lookup of saved logins found none for the site in this run; the other counts are events.
 */
export function signInFacts(run: ReviewRun, fallbackSite: string | null = null): SignInFacts[] {
  const bySite = new Map<string, SignInFacts>();
  const at = (site: string) => {
    let f = bySite.get(site);
    if (!f) bySite.set(site, (f = { site, askedForLogin: 0, askedForCode: 0, codeByText: 0, noSavedLogin: 0, savedLoginRejected: 0, codeFailed: 0, slowAfterSignIn: 0 }));
    return f;
  };
  let site: string | null = null;
  let signedIn = false;
  let slowCounted = false;
  const ordered = [...run.steps].sort((a, b) => a.seq - b.seq);
  for (const s of ordered) {
    const a = argsOf(s);
    if (s.kind === 'action' && (s.action === 'navigate' || s.action === 'new_tab') && typeof a.url === 'string') {
      const d = registrableDomain(a.url.replace(/\s.*$/, ''));
      if (d && d !== site) {
        site = d;
        signedIn = false;
        slowCounted = false;
      }
    }
    const here = site ?? fallbackSite ?? 'unknown site';
    const card = cardKind(s);
    if (card === 'login') {
      at(here).askedForLogin += 1;
      if (signedIn) at(here).savedLoginRejected += 1;
      signedIn = false;
    } else if (card === 'code') {
      at(here).askedForCode += 1;
      if (BY_TEXT.test(s.summary ?? '')) at(here).codeByText += 1;
    }
    if (s.kind === 'action' && s.action === 'saved_logins' && s.ok && /no match/i.test(s.summary ?? '')) at(here).noSavedLogin += 1;
    if (s.kind === 'action' && s.action === 'sign_in_with_saved_login') {
      if (s.ok && /^signed in\b/i.test(s.summary ?? '')) signedIn = true;
      else if (!s.ok && !/already typed/i.test(s.summary ?? '')) at(here).savedLoginRejected += 1;
    }
    if (s.kind === 'action' && s.action === 'type_email_code' && !s.ok) at(here).codeFailed += 1;
    if (s.kind === 'note' && s.action === 'busy_wait' && !s.ok && signedIn && !slowCounted && /still loading after/i.test(s.summary ?? '')) {
      at(here).slowAfterSignIn += 1;
      slowCounted = true;
    }
  }
  return [...bySite.values()].filter((f) => f.askedForLogin + f.askedForCode + f.noSavedLogin + f.savedLoginRejected + f.codeFailed + f.slowAfterSignIn > 0);
}

/** The time a run took from start to end, or null when it did not run. */
const durationOf = (r: ReviewRun) => (r.startedAt && r.finishedAt ? Math.max(0, r.finishedAt.getTime() - r.startedAt.getTime()) : null);

function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Is the run's task a health check: its own setting when known, else the keep-alive rule on its name and goal. */
export function isHealthCheck(r: ReviewRun): boolean {
  if (typeof r.healthCheck === 'boolean') return r.healthCheck;
  return Boolean(r.taskId) && (KEEP_ALIVE_PATTERN.test(r.taskName ?? '') || KEEP_ALIVE_PATTERN.test(r.goal ?? ''));
}

const STALLED = /stall/i;

/**
 * The review of one week's runs. `runs` are the owner's runs created in [from, to); benchmark runs are left out by the caller.
 * `nowMs` closes a run that is still going (it is not counted as finished).
 */
export function computeRunReview(runs: readonly ReviewRun[], week: { weekStart: string; from: Date; to: Date; timeZone: string }, nowMs = Date.now()): RunReview {
  const finished = runs.filter((r) => FINISHED.has(r.status));
  const succeeded = finished.filter((r) => r.status === 'succeeded').length;
  const failed = finished.filter((r) => r.status === 'failed').length;
  const cancelled = finished.filter((r) => r.status === 'cancelled').length;

  // Failures and stop reasons by task.
  const byTask = new Map<string, ReviewRun[]>();
  for (const r of finished) {
    const k = r.taskId ?? 'none';
    byTask.set(k, [...(byTask.get(k) ?? []), r]);
  }
  const failures = [...byTask.entries()]
    .map(([k, list]) => {
      const bad = list.filter((r) => r.status !== 'succeeded');
      const reasons = new Map<string, number>();
      // A failed run whose stop reason is the plain `finished` (the agent gave up) reads as its status.
      const why = (r: ReviewRun) => (r.stopReason && r.stopReason !== 'finished' ? r.stopReason : r.status);
      for (const r of bad) reasons.set(why(r), (reasons.get(why(r)) ?? 0) + 1);
      return {
        taskId: k === 'none' ? null : k,
        task: taskLabel(list[0]!),
        runs: list.length,
        failed: bad.filter((r) => r.status === 'failed').length,
        cancelled: bad.filter((r) => r.status === 'cancelled').length,
        stopReasons: [...reasons.entries()].map(([reason, n]) => ({ reason, runs: n })).sort((a, b) => b.runs - a.runs || a.reason.localeCompare(b.reason)),
        exampleRuns: bad.slice(0, 3).map((r) => r.id),
      };
    })
    .filter((t) => t.failed + t.cancelled > 0)
    .sort((a, b) => b.failed + b.cancelled - (a.failed + a.cancelled) || b.runs - a.runs || a.task.localeCompare(b.task));

  // Sign-in problems by site. A run that navigated nowhere gets the site its task's other runs went to most.
  const taskSite = new Map<string, Map<string, number>>();
  for (const r of runs) {
    if (!r.taskId) continue;
    for (const s of r.steps) {
      const url = s.kind === 'action' && (s.action === 'navigate' || s.action === 'new_tab') ? argsOf(s).url : null;
      const d = typeof url === 'string' ? registrableDomain(url.replace(/\s.*$/, '')) : null;
      if (!d) continue;
      const m = taskSite.get(r.taskId) ?? new Map<string, number>();
      m.set(d, (m.get(d) ?? 0) + 1);
      taskSite.set(r.taskId, m);
    }
  }
  const siteOfTask = (taskId: string | null) => {
    const m = taskId ? taskSite.get(taskId) : undefined;
    return m ? [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0] : null;
  };
  const sites = new Map<string, RunReview['signIn'][number]>();
  for (const r of runs) {
    for (const f of signInFacts(r, siteOfTask(r.taskId))) {
      const e = sites.get(f.site) ?? { site: f.site, runs: 0, askedForLogin: 0, askedForCode: 0, codeByText: 0, noSavedLogin: 0, savedLoginRejected: 0, codeFailed: 0, slowAfterSignIn: 0, exampleRuns: [] };
      e.runs += 1;
      e.askedForLogin += f.askedForLogin;
      e.askedForCode += f.askedForCode;
      e.codeByText += f.codeByText;
      e.noSavedLogin += f.noSavedLogin;
      e.savedLoginRejected += f.savedLoginRejected;
      e.codeFailed += f.codeFailed;
      e.slowAfterSignIn += f.slowAfterSignIn;
      if (e.exampleRuns.length < 3) e.exampleRuns.push(r.id);
      sites.set(f.site, e);
    }
  }
  const signIn = [...sites.values()].sort((a, b) => b.runs - a.runs || a.site.localeCompare(b.site));

  // The slowest steps: an action's own time, or a page that kept loading.
  const slow: RunReview['slowSteps'] = [];
  for (const r of runs) {
    for (const s of r.steps) {
      const ms = s.kind === 'note' && s.action === 'busy_wait' ? busyWaitMs(s.summary) : s.kind === 'action' ? Math.max(0, s.durationMs ?? 0) : 0;
      if (ms >= SLOW_STEP_MS) slow.push({ runId: r.id, task: taskLabel(r), seq: s.seq, tool: s.kind === 'note' ? 'page_loading' : (s.action ?? s.kind), ms, summary: short(s.summary) });
    }
  }
  const slowSteps = slow.sort((a, b) => b.ms - a.ms || a.runId.localeCompare(b.runId) || a.seq - b.seq).slice(0, LIST_MAX);

  // Where the time went (#1278).
  const time = { runs: 0, totalMs: 0, modelMs: 0, browserMs: 0, siteMs: 0, ownerMs: 0, otherMs: 0, modelUnmeasuredRuns: 0 };
  for (const r of finished) {
    const t = runTiming({ ...r, activeSince: null }, r.steps.map((s) => ({ kind: s.kind, action: s.action, durationMs: s.durationMs, summary: s.summary, createdAt: s.at })), () => [], nowMs);
    if (!t.totalMs) continue;
    time.runs += 1;
    time.totalMs += t.totalMs;
    if (t.parts.modelMs === null) time.modelUnmeasuredRuns += 1;
    time.modelMs += t.parts.modelMs ?? 0;
    time.browserMs += t.parts.toolsMs;
    time.siteMs += t.parts.siteMs;
    time.ownerMs += t.parts.ownerMs;
    time.otherMs += t.parts.otherMs;
  }

  // Cards shown more than once in one run.
  const repeatedCards: RunReview['repeatedCards'] = [];
  for (const r of runs) {
    const kinds = new Map<string, number>();
    for (const s of r.steps) {
      const k = cardKind(s);
      if (k) kinds.set(k, (kinds.get(k) ?? 0) + 1);
    }
    for (const [kind, cards] of kinds) if (cards > 1) repeatedCards.push({ runId: r.id, task: taskLabel(r), kind, cards });
  }
  repeatedCards.sort((a, b) => b.cards - a.cards || a.runId.localeCompare(b.runId));

  // Notifications that did not reach the owner (#1274): a channel that failed or was throttled.
  const notifications: RunReview['notifications'] = [];
  for (const r of runs) {
    for (const s of r.steps) {
      const ch = s.notified && typeof s.notified === 'object' ? (s.notified as { channels?: unknown }).channels : null;
      if (!ch || typeof ch !== 'object') continue;
      const channels: Record<string, string> = {};
      for (const [k, v] of Object.entries(ch as Record<string, unknown>)) if (typeof v === 'string') channels[k] = v;
      if (Object.values(channels).some((v) => v === 'failed' || v === 'throttled')) notifications.push({ runId: r.id, task: taskLabel(r), seq: s.seq, channels });
    }
  }

  // Recordings with gaps or that failed (#1289).
  const recordings = runs
    .filter((r) => r.recording && (r.recording.status === 'failed' || (r.recording.status === 'ready' && r.recording.longestGapMs > RECORDING_GAP_MS)))
    .map((r) => ({ runId: r.id, task: taskLabel(r), status: r.recording!.status, frames: r.recording!.frames, longestGapMs: r.recording!.longestGapMs }))
    .sort((a, b) => b.longestGapMs - a.longestGapMs || a.runId.localeCompare(b.runId));

  // Health checks (E59.2's rule): a keep-alive run that failed, was cancelled, stalled, asked for a sign-in or a code, or was slow.
  const healthChecks: RunReview['healthChecks'] = [];
  const medians = new Map<string, number | null>();
  for (const [k, list] of byTask) medians.set(k, list.length >= 3 ? median(list.map(durationOf).filter((d): d is number => d !== null)) : null);
  for (const r of finished) {
    if (!isHealthCheck(r)) continue;
    const kinds = new Set(r.steps.map(cardKind).filter(Boolean));
    const med = medians.get(r.taskId ?? 'none') ?? null;
    const d = durationOf(r);
    const problem: RunReview['healthChecks'][number]['problem'] | null =
      r.stopReason && STALLED.test(r.stopReason)
        ? 'stalled'
        : r.status === 'failed'
          ? 'failed'
          : r.status === 'cancelled'
            ? 'cancelled'
            : kinds.has('login')
              ? 'asked_login'
              : kinds.has('code')
                ? 'asked_code'
                : med !== null && d !== null && d > HEALTH_SLOW_FACTOR * med
                  ? 'slow'
                  : null;
    if (problem) healthChecks.push({ taskId: r.taskId, task: taskLabel(r), runId: r.id, problem });
  }

  // The run findings (E52.6) of the week, per code.
  const fc = new Map<string, { severity: string; runs: Set<string> }>();
  for (const r of runs) {
    for (const f of r.findings) {
      const e = fc.get(f.code) ?? { severity: f.severity, runs: new Set<string>() };
      e.runs.add(r.id);
      if (f.severity === 'warn') e.severity = 'warn';
      fc.set(f.code, e);
    }
  }
  const runFindings = [...fc.entries()].map(([code, e]) => ({ code, severity: e.severity, runs: e.runs.size })).sort((a, b) => b.runs - a.runs || a.code.localeCompare(b.code));

  const review: RunReview = {
    version: RUN_REVIEW_VERSION,
    weekStart: week.weekStart,
    from: week.from.toISOString(),
    to: week.to.toISOString(),
    timeZone: week.timeZone,
    computedAt: new Date(nowMs).toISOString(),
    overall: {
      runs: runs.length,
      finished: finished.length,
      succeeded,
      failed,
      cancelled,
      successRate: finished.length ? round(succeeded / finished.length) : null,
      costUsd: round(finished.reduce((a, r) => a + (Number.isFinite(r.costUsd) ? r.costUsd : 0), 0), 6),
    },
    failures: failures.slice(0, LIST_MAX),
    signIn: signIn.slice(0, LIST_MAX),
    slowSteps,
    time,
    repeatedCards: repeatedCards.slice(0, LIST_MAX),
    notifications: notifications.slice(0, LIST_MAX),
    recordings: recordings.slice(0, LIST_MAX),
    healthChecks: healthChecks.slice(0, LIST_MAX),
    runFindings,
    findings: [],
    summary: null,
  };
  review.findings = reviewFindings(review, runs);
  return review;
}

/** Codes of run findings (E52.6) that mean the agent went round in circles. */
const LOOP_CODES = new Set(['loop', 'repeated_click', 'selector_miss']);

/**
 * The ranked findings, each with its one-line fix: deterministic rules on the computed review. The weight is the number of runs a rule
 * covers times how much it costs the owner (a failed run or a card that interrupts them weighs more than a slow page).
 */
export function reviewFindings(review: Omit<RunReview, 'findings'>, runs: readonly ReviewRun[]): ReviewFinding[] {
  const out: ReviewFinding[] = [];
  const add = (f: Omit<ReviewFinding, 'weight'> & { factor: number }) => {
    const { factor, ...rest } = f;
    if (rest.runs > 0) out.push({ ...rest, weight: round(rest.runs * factor, 2) });
  };

  for (const t of review.failures) {
    const main = t.stopReasons[0];
    const bad = t.failed + t.cancelled;
    add({
      code: 'task_failing',
      title: `${t.task} did not finish ${bad} of ${t.runs} runs${main ? ` (mostly ${main.reason.replace(/_/g, ' ')})` : ''}.`,
      fix: t.taskId ? 'Open the task and use Improve this task on its last failed run.' : 'Open the failed runs and turn the goal into a task you can improve.',
      link: t.taskId ? `/tasks/${t.taskId}` : '/runs?status=failed',
      runs: bad,
      exampleRuns: t.exampleRuns,
      factor: 3,
    });
  }

  for (const s of review.signIn) {
    const asked = s.askedForLogin ? ` and asked you to sign in ${s.askedForLogin} time${s.askedForLogin === 1 ? '' : 's'}` : '';
    if (s.noSavedLogin > 0)
      add({ code: 'sign_in_no_saved_login', title: `${s.site} had no saved login for agents in ${s.noSavedLogin} run${s.noSavedLogin === 1 ? '' : 's'}${asked}.`, fix: `Save a login for ${s.site} in Secrets, with its address on ${s.site}, and open it to agents.`, link: '/settings/secrets', runs: s.noSavedLogin, exampleRuns: s.exampleRuns, factor: 2.5 });
    if (s.savedLoginRejected > 0)
      add({ code: 'sign_in_rejected', title: `${s.site} did not accept the saved login ${s.savedLoginRejected} time${s.savedLoginRejected === 1 ? '' : 's'}.`, fix: `Update the saved login for ${s.site} in Secrets (password changed?), then sign in once with Keep me signed in.`, link: '/settings/secrets', runs: s.savedLoginRejected, exampleRuns: s.exampleRuns, factor: 2.5 });
    if (s.askedForLogin > 0 && s.noSavedLogin === 0 && s.savedLoginRejected === 0)
      add({ code: 'sign_in_no_saved_login', title: `${s.site} asked you to sign in ${s.askedForLogin} time${s.askedForLogin === 1 ? '' : 's'}.`, fix: `Save a login for ${s.site} in Secrets and open it to agents.`, link: '/settings/secrets', runs: s.runs, exampleRuns: s.exampleRuns, factor: 2 });
    if (s.codeByText > 0)
      add({ code: 'sign_in_code_by_text', title: `${s.site} sent its sign-in code by text message ${s.codeByText} time${s.codeByText === 1 ? '' : 's'}, so a run had to ask you.`, fix: `Switch ${s.site}'s verification to email so the agent reads the code from your mail.`, link: '/settings/connections', runs: s.codeByText, exampleRuns: s.exampleRuns, factor: 2 });
    if (s.codeFailed > 0)
      add({ code: 'sign_in_code_failed', title: `Typing ${s.site}'s emailed code failed ${s.codeFailed} time${s.codeFailed === 1 ? '' : 's'}.`, fix: 'Update the node (hexactra agent update) so the code field is found; report the run if it continues.', link: '/fleet', runs: s.runs, exampleRuns: s.exampleRuns, factor: 1 });
    if (s.slowAfterSignIn > 0)
      add({ code: 'site_slow', title: `${s.site} kept loading for minutes after sign-in in ${s.slowAfterSignIn} run${s.slowAfterSignIn === 1 ? '' : 's'}.`, fix: `Schedule ${s.site} tasks at a quieter hour; the agent waits, but the run gets long.`, link: '/tasks', runs: s.slowAfterSignIn, exampleRuns: s.exampleRuns, factor: 1 });
  }

  if (review.repeatedCards.length) {
    const most = review.repeatedCards[0]!;
    add({
      code: 'repeated_cards',
      title: `${review.repeatedCards.length} run${review.repeatedCards.length === 1 ? '' : 's'} asked you the same thing more than once (up to ${most.cards} ${most.kind} cards in one run).`,
      fix: most.kind === 'login' ? 'Save the login (or update it) so the run signs in by itself.' : 'Open the run and answer once with Remember this; check the task goal says what to do.',
      link: `/runs/${most.runId}`,
      runs: review.repeatedCards.length,
      exampleRuns: review.repeatedCards.slice(0, 3).map((c) => c.runId),
      factor: 2,
    });
  }

  if (review.notifications.length) {
    const channels = new Set<string>();
    for (const n of review.notifications) for (const [k, v] of Object.entries(n.channels)) if (v === 'failed' || v === 'throttled') channels.add(k);
    add({
      code: 'notification_not_delivered',
      title: `${review.notifications.length} request notification${review.notifications.length === 1 ? '' : 's'} did not reach you (${[...channels].sort().join(', ')}).`,
      fix: 'Check Settings → Notifications on your phone and browser, then run the Doctor.',
      link: '/settings/notifications',
      runs: new Set(review.notifications.map((n) => n.runId)).size,
      exampleRuns: [...new Set(review.notifications.map((n) => n.runId))].slice(0, 3),
      factor: 2,
    });
  }

  if (review.recordings.length) {
    const worst = review.recordings[0]!;
    add({
      code: 'recording_gaps',
      title: `${review.recordings.length} recording${review.recordings.length === 1 ? '' : 's'} stood still or failed (longest gap ${secs(worst.longestGapMs)}).`,
      fix: 'Update the node (hexactra agent update) so its extension records a steady video.',
      link: '/fleet',
      runs: review.recordings.length,
      exampleRuns: review.recordings.slice(0, 3).map((r) => r.runId),
      factor: 0.5,
    });
  }

  const checks = new Map<string, RunReview['healthChecks']>();
  for (const h of review.healthChecks) checks.set(h.taskId ?? h.task, [...(checks.get(h.taskId ?? h.task) ?? []), h]);
  for (const list of checks.values()) {
    const first = list[0]!;
    const problems = [...new Set(list.map((h) => HEALTH_PROBLEM[h.problem]))].join(', ');
    add({
      code: 'health_check_failed',
      title: `The health check ${first.task} failed ${list.length} time${list.length === 1 ? '' : 's'} (${problems}).`,
      fix: list.some((h) => h.problem === 'asked_login') ? 'Save or update the login it uses, then run it once and tick Keep me signed in.' : 'Open its last run and fix what stopped it; the session may need one sign-in by hand.',
      link: first.taskId ? `/tasks/${first.taskId}` : `/runs/${first.runId}`,
      runs: list.length,
      exampleRuns: list.slice(0, 3).map((h) => h.runId),
      factor: 2.5,
    });
  }

  const t = review.time;
  const running = t.totalMs - t.ownerMs;
  if (t.runs > 0 && running > 0 && t.modelMs / running >= 0.5)
    add({
      code: 'model_time',
      title: `The model took ${Math.round((100 * t.modelMs) / running)}% of the running time (${secs(t.modelMs)} over ${t.runs} runs).`,
      fix: 'Pick a faster model for the Standard tier in Agent policies.',
      link: '/settings/agent-policies',
      runs: t.runs,
      exampleRuns: [],
      factor: 0.5,
    });
  if (t.runs > 0 && t.totalMs > 0 && t.ownerMs / t.totalMs >= 0.3)
    add({
      code: 'waiting_for_owner',
      title: `Runs waited ${secs(t.ownerMs)} for you (${Math.round((100 * t.ownerMs) / t.totalMs)}% of their time).`,
      fix: 'Answer from the notification, and save logins so runs stop asking.',
      link: '/inbox',
      runs: runs.filter((r) => r.steps.some((s) => cardKind(s) !== null)).length,
      exampleRuns: runs.filter((r) => r.steps.some((s) => cardKind(s) !== null)).slice(0, 3).map((r) => r.id),
      factor: 0.5,
    });

  const looping = runs.filter((r) => r.findings.some((f) => LOOP_CODES.has(f.code)));
  if (looping.length >= 2)
    add({
      code: 'agent_loops',
      title: `The agent repeated itself without progress in ${looping.length} runs.`,
      fix: 'Use Improve this task on the task with the most loops; its goal may leave a step unclear.',
      link: looping[0]!.taskId ? `/tasks/${looping[0]!.taskId}` : `/runs/${looping[0]!.id}`,
      runs: looping.length,
      exampleRuns: looping.slice(0, 3).map((r) => r.id),
      factor: 1,
    });

  return out.sort((a, b) => b.weight - a.weight || a.code.localeCompare(b.code) || a.title.localeCompare(b.title));
}

const HEALTH_PROBLEM: Record<RunReview['healthChecks'][number]['problem'], string> = {
  failed: 'failed',
  cancelled: 'cancelled',
  stalled: 'stalled',
  asked_login: 'asked for the sign-in',
  asked_code: 'asked for a code',
  slow: 'took over 3× its usual time',
};

/** The notification's lines: the top findings with their fixes. */
export function reviewHeadline(review: Pick<RunReview, 'findings' | 'overall'>): { title: string; lines: string[] } {
  const top = review.findings.slice(0, REVIEW_TOP);
  const o = review.overall;
  const title = top.length ? `Weekly run review: ${top.length} thing${top.length === 1 ? '' : 's'} to fix` : 'Weekly run review: nothing to fix';
  const lines = top.length ? top.map((f) => `${f.title} Fix: ${f.fix}`) : [`${o.runs} run${o.runs === 1 ? '' : 's'} this week${o.successRate === null ? '' : `, ${Math.round(o.successRate * 100)}% succeeded`}. Nothing needs your attention.`];
  return { title, lines };
}

/** A stored review as it was written; null for anything else. */
export function readRunReview(value: unknown): RunReview | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Partial<RunReview>;
  return typeof v.version === 'number' && typeof v.weekStart === 'string' && Array.isArray(v.findings) ? (v as RunReview) : null;
}

/** The hour (owner's time) the review is computed on Monday. */
export const REVIEW_HOUR = 8;

export interface ReviewWeek {
  /** The reviewed week's Monday, YYYY-MM-DD in the zone. */
  weekStart: string;
  from: Date;
  to: Date;
  timeZone: string;
  /** When this week's review is due: the next Monday at 08:00 in the zone (the instant `to` plus 8 hours of wall clock). */
  dueAt: Date;
}

/**
 * The last complete week (Monday to Sunday, in the owner's zone) as of `now`, and when its review is due. Before Monday 08:00 the
 * week before is the last one whose review is due; the job computes a week only at or after `dueAt`.
 */
export function reviewWeek(now: Date, timeZone: string): ReviewWeek {
  const today = zonedDateKey(now, timeZone);
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
  let monday = addDaysToDateKey(today, -((dow + 6) % 7));
  const dueOf = (day: string) => new Date(zonedDayStart(day, timeZone).getTime() + REVIEW_HOUR * 3_600_000);
  // Before 08:00 on Monday this Monday's review is not due yet: the last due one is the week before.
  if (dow === 1 && getZonedParts(now, timeZone).hour < REVIEW_HOUR) monday = addDaysToDateKey(monday, -7);
  const weekStart = addDaysToDateKey(monday, -7);
  return { weekStart, from: zonedDayStart(weekStart, timeZone), to: zonedDayStart(monday, timeZone), timeZone, dueAt: dueOf(monday) };
}
