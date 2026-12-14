// The live call on the run page (E64.18, #1521; epic E64 #1503): what the owner follows and controls while a call is under way. Its words,
// the shape of `GET /api/runs/{id}/calls/{callId}/live` (E64.12, apps/api/src/voice/calls/calls.controller.ts), and two hooks:
//   - `useLiveCall`: the call's controls (Join, and whether Listen in is offered), read every 2 seconds while the call lasts;
//   - `useLiveTurns`: the call transcript as it is spoken, `GET …/turns?after=<seq>` every 2 seconds, until the call ends.
// Both stop by themselves when the call ends (the call's card then shows the call after it, E64.17). Hang up is the run's Stop: the page
// holds it (`RunDetailPage`), with its confirmation. Every turn was masked by the server before it was stored.
import { useCallback, useEffect, useRef, useState } from 'react';
import { isPlatformApiError, usePlatformHost } from '@marinoscar/platform-web/core';

import { LIVE_POLL_MS, TURNS_PAGE, type CallStatus, type RunCallTurn, type RunCallTurnPage, type RunCallView } from './runCalls';

/** Why Join is not offered, as the API says it. `CALL_TRANSFER_UNAVAILABLE` in the live state: the call engine cannot transfer at all. */
export type JoinRefusal = 'CALL_NOT_LIVE' | 'CALL_NO_TRANSFER_NUMBER' | 'CALL_TRANSFER_UNAVAILABLE' | 'CALL_ALREADY_JOINED';

/** The `join` of `GET …/calls/{callId}/live`. */
export interface JoinStateView {
  available: boolean;
  reason: JoinRefusal | null;
  /** The owner's phone is ringing. */
  joining: boolean;
  /** The owner answered: the call is his. */
  joined: boolean;
  /** The owner's transfer number, only its last 4 digits; null when none is set. */
  to: string | null;
}

/** `GET /api/runs/{id}/calls/{callId}/live`. */
export interface LiveCallStateView {
  live: boolean;
  join: JoinStateView | null;
  listen: boolean;
}

/** Where a call under way is, in the status line's words. */
export const LIVE_STATUS_TEXT: Record<CallStatus, string> = {
  dialing: 'Dialling',
  ringing: 'Ringing',
  answered: 'Talking',
  talking: 'Talking',
  menu: 'In a phone menu',
  on_hold: 'On hold',
  voicemail: 'Voicemail',
  transferring: 'Connecting you',
  ended: 'Ended',
};

/** Where the owner sets the number Join calls (Settings → Phone). */
export const PHONE_SETTINGS_PATH = '/settings/connections#phone';

/** What the owner reads when Join could not start, by the API's code. */
export const JOIN_ERRORS: Record<string, string> = {
  CALL_NOT_LIVE: 'The call has ended.',
  CALL_NO_TRANSFER_NUMBER: 'No number to call you at is set. Add one in Settings → Phone.',
  CALL_TRANSFER_UNAVAILABLE: 'The call could not be passed to you. It goes on with the agent.',
  CALL_ALREADY_JOINED: 'You already joined this call.',
};
const JOIN_FAILED = 'Could not join the call. Try again.';

/**
 * Where the owner's Join is: `starting` (the request is on its way), `ringing` (his phone rings), `joined` (he answered and the agent left),
 * `no_answer` (it rang out: the agent tells the other party he will call back), or `none`.
 */
export type JoinPhase = 'none' | 'starting' | 'ringing' | 'joined' | 'no_answer';

/** The words of each Join phase under the status line. */
export const JOIN_PHASE_TEXT: Record<Exclude<JoinPhase, 'none'>, string> = {
  starting: 'Connecting you…',
  ringing: 'Connecting you: your phone is ringing. Answer it to take the call.',
  joined: "You're on the call. The agent has left.",
  no_answer: "You did not answer, so the agent will tell them you'll call back.",
};

/** The confirmation of Hang up: it is the run's Stop. */
export const HANG_UP_CONFIRM = {
  title: 'End this call now?',
  body: 'The call is hung up at once and the run stops: Hang up is the run’s Stop.',
  confirmLabel: 'Hang up',
  destructive: true,
} as const;

/** The confirmation of Join, with the owner's masked number. */
export function joinConfirm(to: string | null) {
  return {
    title: 'Join the call?',
    body: to ? `We'll call you at ${to} and connect you.` : "We'll call your phone and connect you.",
    confirmLabel: 'Call me',
  };
}

/** Why Pause is not offered while a call is live. */
export const PAUSE_DURING_CALL = 'Pause is off during a call: a call cannot wait. Hang up to stop the run.';

/** The call under way, when the run has one (the newest). */
export const liveCallOf = (calls: readonly RunCallView[], isLive: (c: RunCallView) => boolean): RunCallView | null => calls.filter(isLive).at(-1) ?? null;

export const livePath = (runId: string, callId: string): string => `/runs/${runId}/calls/${callId}/live`;
export const joinPath = (runId: string, callId: string): string => `/runs/${runId}/calls/${callId}/join`;

export interface LiveCallControls {
  /** The call under way, or null. */
  callId: string | null;
  /** What the API offers now; null until read. */
  state: LiveCallStateView | null;
  /** Join is shown: a transfer number is set and the engine can transfer (and the owner has not taken the call yet). */
  joinShown: boolean;
  /** No number to call the owner at: the panel points to Settings → Phone instead of offering Join. */
  noTransferNumber: boolean;
  phase: JoinPhase;
  joinError: string | null;
  /** Asks first ("We'll call you at …"), then starts the transfer. */
  join: () => Promise<void>;
}

/**
 * The controls of the run's call under way: the API's live state every 2 seconds while the call lasts, and Join. `confirm` is the page
 * kit's `useConfirm()`. Nothing is asked for a run without a live call, or for a viewer who cannot control the run.
 */
export function useLiveCall(runId: string, call: Pick<RunCallView, 'id' | 'joinedByOwner'> | null, confirm: (o: ReturnType<typeof joinConfirm>) => Promise<boolean>, canControl: boolean): LiveCallControls {
  const { api } = usePlatformHost();
  const callId = call?.id ?? null;
  const [state, setState] = useState<LiveCallStateView | null>(null);
  const [starting, setStarting] = useState(false);
  const [rang, setRang] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setState(null);
    setRang(false);
    setJoinError(null);
  }, [callId]);

  useEffect(() => {
    if (!callId || !canControl) return;
    let live = true;
    const read = () =>
      api
        .get<LiveCallStateView>(livePath(runId, callId))
        .then((s) => {
          if (!live) return;
          setState(s);
          if (s.join?.joining) setRang(true);
        })
        .catch(() => undefined);
    void read();
    const t = setInterval(() => void read(), LIVE_POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [api, runId, callId, canControl, attempt]);

  const join = useCallback(async () => {
    if (!callId || starting) return;
    if (!(await confirm(joinConfirm(state?.join?.to ?? null)))) return;
    setJoinError(null);
    setStarting(true);
    try {
      await api.post(joinPath(runId, callId), {});
      setRang(true);
    } catch (e) {
      setJoinError((isPlatformApiError(e) && e.code && JOIN_ERRORS[e.code]) || JOIN_FAILED);
    } finally {
      setStarting(false);
      setAttempt((n) => n + 1);
    }
  }, [api, runId, callId, starting, confirm, state]);

  const j = state?.join ?? null;
  const joined = Boolean(j?.joined || call?.joinedByOwner);
  const phase: JoinPhase = joined ? 'joined' : j?.joining ? 'ringing' : starting ? 'starting' : rang && j ? 'no_answer' : 'none';
  const engineCannot = j?.reason === 'CALL_TRANSFER_UNAVAILABLE';
  const noTransferNumber = j?.reason === 'CALL_NO_TRANSFER_NUMBER';
  const joinShown = Boolean(canControl && j && !engineCannot && !noTransferNumber && !joined && j.reason !== 'CALL_NOT_LIVE' && phase !== 'ringing' && phase !== 'starting');
  return { callId, state, joinShown, noTransferNumber: canControl && noTransferNumber, phase, joinError, join };
}

/** The most turns the live view holds: the newest ones (the whole transcript is the call's card once the call ended). */
export const LIVE_TURNS_MAX = 500;

export interface LiveTurnsState {
  turns: RunCallTurn[];
  /** Earlier turns were dropped from the live view (it holds the newest `LIVE_TURNS_MAX`). */
  trimmed: boolean;
  error: boolean;
}

/** The call transcript as it is spoken: the new turns every 2 seconds, while `live`. */
export function useLiveTurns(runId: string, callId: string, live: boolean): LiveTurnsState {
  const { api } = usePlatformHost();
  const [turns, setTurns] = useState<RunCallTurn[]>([]);
  const [trimmed, setTrimmed] = useState(false);
  const [error, setError] = useState(false);
  const last = useRef(0);
  useEffect(() => {
    if (!live) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        // At most a few pages a tick: a page that opens on a long call catches up, then each tick reads only what is new.
        for (let i = 0; i < 4; i++) {
          const page = await api.get<RunCallTurnPage>(`/runs/${runId}/calls/${callId}/turns?after=${last.current}&limit=${TURNS_PAGE}`);
          if (stopped) return;
          const fresh = (page.items ?? []).filter((t) => t.seq > last.current);
          if (fresh.length) {
            last.current = fresh[fresh.length - 1]!.seq;
            setTurns((prev) => {
              const all = [...prev, ...fresh];
              if (all.length <= LIVE_TURNS_MAX) return all;
              setTrimmed(true);
              return all.slice(-LIVE_TURNS_MAX);
            });
          }
          if (!page.hasMore || !fresh.length) break;
        }
        setError(false);
      } catch {
        if (!stopped) setError(true);
      }
      if (!stopped) timer = setTimeout(() => void tick(), LIVE_POLL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [api, runId, callId, live]);
  return { turns, trimmed, error };
}
