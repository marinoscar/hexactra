// A run's phone calls on the run page (E64.17, #1520; epic E64, #1503): the wire shapes of `GET /api/runs/{id}/calls` and
// `/calls/{callId}/turns` (E64.6, apps/api/src/voice/calls/calls.controller.ts), their words, and the hook that reads them.
// Every text here was masked by the server before it was stored; the number is only its last 4 digits. No audio (E64.19).
import { useCallback, useEffect, useState } from 'react';
import { usePlatformHost } from '@marinoscar/platform-web/core';

/** Where a call is; `ended` is final. */
export type CallStatus = 'dialing' | 'ringing' | 'answered' | 'menu' | 'on_hold' | 'talking' | 'voicemail' | 'transferring' | 'ended';
/** How a call ended. `unknown`: it may or may not have gone through, and it is never redialled without the owner. */
export type CallOutcome = 'completed' | 'no_answer' | 'busy' | 'voicemail' | 'failed' | 'transferred' | 'stopped' | 'unknown';
/** Who spoke a turn. `system` marks a point in the call (the owner joined), never a person's words. */
export type CallSpeaker = 'agent' | 'other' | 'owner' | 'system';

/** One call of `GET /api/runs/{id}/calls`. */
export interface RunCallView {
  id: string;
  runId: string;
  /** The run step that placed the call: its `phone_call` step links here. */
  stepSeq: number;
  /** `(•••) •••-0199`: never the full number. */
  toMasked: string;
  language: string;
  status: CallStatus;
  /** Null until the call ended. */
  outcome: CallOutcome | null;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  talkSeconds: number;
  holdSeconds: number;
  costUsd: number;
  costKnown: boolean;
  telephonyProvider: string;
  voiceModelProvider: string;
  engineProvider: string;
  voiceModel: string;
  summary: string | null;
  reported: Record<string, string>;
  /** The owner joined the call: nothing the people said after that point is in the transcript. */
  joinedByOwner: boolean;
  recorded: boolean;
  turnCount: number;
}

/** One turn of `GET /api/runs/{id}/calls/{callId}/turns`. */
export interface RunCallTurn {
  seq: number;
  speaker: CallSpeaker;
  text: string;
  /** How many sensitive values were masked in this turn. */
  masked: number;
  at: string;
}

export interface RunCallTurnPage {
  items: RunCallTurn[];
  hasMore: boolean;
}

/** The most turns one page holds (the route's cap). */
export const TURNS_PAGE = 500;

/** Each outcome's chip word: lower case, like the run status chip. */
export const OUTCOME_LABEL: Record<CallOutcome, string> = {
  completed: 'completed',
  no_answer: 'no answer',
  busy: 'busy',
  voicemail: 'voicemail',
  failed: 'failed',
  transferred: 'transferred to you',
  stopped: 'stopped',
  unknown: 'unknown',
};

/** Each outcome in one plain sentence, under the call's header. */
export const OUTCOME_TEXT: Record<CallOutcome, string> = {
  completed: 'The call is over.',
  no_answer: 'Nobody answered.',
  busy: 'The line was busy, so the call did not connect.',
  voicemail: 'The call reached voicemail.',
  failed: 'The call did not connect.',
  transferred: 'The call was passed to you.',
  stopped: 'The run was stopped during the call, so the call was hung up.',
  unknown:
    'The outcome of this call is not known: it may or may not have gone through, and the other party may have heard it. The agent will not call this number again in this run unless you tell it to.',
};

/** While the call is not over (the live view is E64.18): where it is, in words. */
export const STATUS_LABEL: Record<CallStatus, string> = {
  dialing: 'dialing',
  ringing: 'ringing',
  answered: 'answered',
  menu: 'in a phone menu',
  on_hold: 'on hold',
  talking: 'talking',
  voicemail: 'voicemail',
  transferring: 'passing to you',
  ended: 'ended',
};

/** The speaker of a turn, as the transcript names it. */
export const SPEAKER_LABEL: Record<Exclude<CallSpeaker, 'system'>, string> = { agent: 'Agent', other: 'Other party', owner: 'You' };

const LANGUAGES: Record<string, string> = { en: 'English', es: 'Spanish' };
/** `en` → "English"; a language this build does not know reads as its code. */
export const languageLabel = (code: string): string => LANGUAGES[code] ?? code;

/** "45 s", "2 min 30 s", "1 h 5 min". */
export function formatCallSeconds(s: number): string {
  const t = Math.max(0, Math.round(s));
  if (t < 60) return `${t} s`;
  if (t < 3600) return `${Math.floor(t / 60)} min${t % 60 ? ` ${t % 60} s` : ''}`;
  const m = Math.floor((t % 3600) / 60);
  return `${Math.floor(t / 3600)} h${m ? ` ${m} min` : ''}`;
}

/** A turn's time from the start of the call: "0:07", "12:40", "1:02:03". */
export function turnOffset(startedAt: string, at: string): string {
  const s = Math.max(0, Math.round((Date.parse(at) - Date.parse(startedAt)) / 1000));
  if (!Number.isFinite(s)) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** The anchor of a call's card: `/runs/:id#call-<id>` opens the run page at it. */
export const callAnchor = (callId: string): string => `call-${callId}`;

/** A step that placed a call (`phone_call`, E64.5). */
export const isCallStep = (s: { action: string | null }): boolean => s.action === 'phone_call';

/**
 * Which call each `phone_call` step placed: by the call's `stepSeq`, and by the step's own `args.callId` when it has one. The run
 * timeline links those steps to their cards.
 */
export function callsByStep(calls: readonly RunCallView[], steps: readonly { seq: number; action: string | null; args?: Record<string, unknown> | null }[] = []): Map<number, string> {
  const out = new Map<number, string>();
  for (const c of calls) out.set(c.stepSeq, c.id);
  const ids = new Set(calls.map((c) => c.id));
  for (const s of steps) {
    const id = isCallStep(s) ? s.args?.callId : undefined;
    if (typeof id === 'string' && ids.has(id)) out.set(s.seq, id);
  }
  return out;
}

export interface RunCallsState {
  /** The run's calls, oldest first; empty for a run without a call (nothing is shown). */
  calls: RunCallView[];
  error: string | null;
  reload: () => void;
}

/** A call that has not ended: the live panel (E64.18) shows it. */
export const isCallLive = (c: Pick<RunCallView, 'outcome' | 'status'>): boolean => c.outcome === null && c.status !== 'ended';

/** How often the live panel reads a call under way (its row, its new turns, its controls): new turns show within 2 seconds. */
export const LIVE_POLL_MS = 2_000;

/**
 * The run's calls. Asked only when the run has a `phone_call` step, so a run without one makes no request and its page is the one it
 * always was; asked again when another such step arrives or the run's status changes (`refreshKey`), and every 2 seconds while a call
 * is under way (E64.18: its status, time and cost), until it ended.
 */
export function useRunCalls(runId: string, steps: readonly { action: string | null }[] | undefined, refreshKey?: string): RunCallsState {
  const { api, viewer } = usePlatformHost();
  const canRead = viewer.hasPermission('runs:read');
  const callSteps = (steps ?? []).filter(isCallStep).length;
  const [calls, setCalls] = useState<RunCallView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!canRead || callSteps === 0) {
      setCalls([]);
      setError(null);
      return;
    }
    let live = true;
    api
      .get<{ items: RunCallView[] }>(`/runs/${runId}/calls`)
      .then((page) => {
        if (!live) return;
        setCalls(page.items ?? []);
        setError(null);
      })
      .catch(() => live && setError('Could not load the calls of this run.'));
    return () => {
      live = false;
    };
  }, [api, runId, canRead, callSteps, refreshKey, attempt]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const anyLive = calls.some(isCallLive);
  useEffect(() => {
    if (!anyLive) return;
    const t = setInterval(reload, LIVE_POLL_MS);
    return () => clearInterval(t);
  }, [anyLive, reload]);
  return { calls, error, reload };
}

export interface CallTurnsState {
  turns: RunCallTurn[];
  hasMore: boolean;
  loading: boolean;
  error: boolean;
  /** The next page (after the last turn held). */
  more: () => void;
  retry: () => void;
}

/** A call's transcript, one page of 500 at a time. Nothing is asked for a call with no turn. */
export function useCallTurns(runId: string, call: Pick<RunCallView, 'id' | 'turnCount'>): CallTurnsState {
  const { api } = usePlatformHost();
  const [turns, setTurns] = useState<RunCallTurn[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(call.turnCount > 0);
  const [error, setError] = useState(false);
  const [after, setAfter] = useState(0);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (call.turnCount === 0) return;
    let live = true;
    setLoading(true);
    api
      .get<RunCallTurnPage>(`/runs/${runId}/calls/${call.id}/turns?after=${after}&limit=${TURNS_PAGE}`)
      .then((page) => {
        if (!live) return;
        setTurns((prev) => [...prev.filter((t) => t.seq <= after), ...page.items]);
        setHasMore(page.hasMore);
        setError(false);
      })
      .catch(() => live && setError(true))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [api, runId, call.id, call.turnCount, after, attempt]);
  const last = turns.at(-1)?.seq ?? 0;
  const more = useCallback(() => setAfter(last), [last]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { turns, hasMore, loading, error, more, retry };
}
