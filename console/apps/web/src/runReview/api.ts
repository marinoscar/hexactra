import type { PlatformApiClient } from '@marinoscar/platform-web/core';

// The weekly run review (E59.7, #1298): `GET /runs/reviews`, `GET /runs/reviews/{week}`, `POST /runs/reviews`, the JSON export.

export interface ReviewFinding {
  code: string;
  title: string;
  fix: string;
  link: string | null;
  runs: number;
  weight: number;
  exampleRuns: string[];
}

export interface RunReview {
  version: number;
  weekStart: string;
  from: string;
  to: string;
  timeZone: string;
  computedAt: string;
  overall: { runs: number; finished: number; succeeded: number; failed: number; cancelled: number; successRate: number | null; costUsd: number };
  failures: { taskId: string | null; task: string; runs: number; failed: number; cancelled: number; stopReasons: { reason: string; runs: number }[]; exampleRuns: string[] }[];
  signIn: { site: string; runs: number; askedForLogin: number; askedForCode: number; codeByText: number; noSavedLogin: number; savedLoginRejected: number; codeFailed: number; slowAfterSignIn: number; exampleRuns: string[] }[];
  slowSteps: { runId: string; task: string; seq: number; tool: string; ms: number; summary: string }[];
  time: { runs: number; totalMs: number; modelMs: number; browserMs: number; siteMs: number; ownerMs: number; otherMs: number; modelUnmeasuredRuns: number };
  repeatedCards: { runId: string; task: string; kind: string; cards: number }[];
  notifications: { runId: string; task: string; seq: number; channels: Record<string, string> }[];
  recordings: { runId: string; task: string; status: string; frames: number; longestGapMs: number }[];
  healthChecks: { taskId: string | null; task: string; runId: string; problem: string }[];
  runFindings: { code: string; severity: string; runs: number }[];
  findings: ReviewFinding[];
  summary: string | null;
}

export interface RunReviewListItem {
  weekStart: string;
  computedAt: string;
  notifiedAt: string | null;
  runs: number;
  findings: number;
  top: string | null;
}

export function listReviews(api: PlatformApiClient, signal?: AbortSignal): Promise<{ reviews: RunReviewListItem[] }> {
  return api.get<{ reviews: RunReviewListItem[] }>('/runs/reviews', { signal });
}

export function getReview(api: PlatformApiClient, week: string, signal?: AbortSignal): Promise<RunReview> {
  return api.get<RunReview>(`/runs/reviews/${encodeURIComponent(week)}`, { signal });
}

export function computeReview(api: PlatformApiClient): Promise<RunReview> {
  return api.post<RunReview>('/runs/reviews', {});
}

export function exportReview(api: PlatformApiClient, week: string): Promise<unknown> {
  return api.get<unknown>(`/runs/reviews/${encodeURIComponent(week)}/export`);
}

/** "Mon 30 Nov – Sun 6 Dec 2026" for a week's Monday (YYYY-MM-DD). */
export function weekLabel(weekStart: string): string {
  const start = new Date(`${weekStart}T12:00:00Z`);
  if (Number.isNaN(start.getTime())) return weekStart;
  const end = new Date(start.getTime() + 6 * 86_400_000);
  const day = (d: Date, year: boolean) => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' });
  return `${day(start, false)} – ${day(end, true)}`;
}

/** What a failed health check's code means, for a person. */
export const HEALTH_PROBLEM_LABEL: Record<string, string> = {
  failed: 'Failed',
  cancelled: 'Cancelled',
  stalled: 'Stalled',
  asked_login: 'Asked for the sign-in',
  asked_code: 'Asked for a code',
  slow: 'Over 3× its usual time',
};

/** The time parts in the order the bar draws them. */
export const TIME_PARTS = [
  { key: 'modelMs', label: 'Model' },
  { key: 'browserMs', label: 'Browser and tools' },
  { key: 'siteMs', label: 'Site loading' },
  { key: 'ownerMs', label: 'Waiting for you' },
  { key: 'otherMs', label: 'Other' },
] as const;
