// The live call on the run page (E64.18, #1521): the status line and the live transcript update without a reload; Hang up asks once,
// is the run's Stop, and the card then shows `stopped`; Join confirms with the masked number and shows each state (ringing, joined,
// the owner did not answer); a control the engine cannot do is not shown; every control is labelled; on a phone Hang up and Join are in
// the run's bar. Fake data only: 555 numbers, masked to 4 digits.
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestApiError, createTestPlatformHost, type TestPlatformHost } from '@marinoscar/platform-web/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../live', () => ({
  subscribeRun: () => () => undefined,
  openRunLiveStream: (_i: string, _m: unknown, close: (w: 'fallback') => void) => (queueMicrotask(() => close('fallback')), () => undefined),
  fetchRunScreenshot: async () => null,
}));

import { JOIN_PHASE_TEXT, LIVE_STATUS_TEXT, PAUSE_DURING_CALL, joinPath, livePath, type LiveCallStateView } from '../components/liveCall';
import { clock } from '../components/RunCallLive';
import { LIVE_POLL_MS, type RunCallTurn, type RunCallView } from '../components/runCalls';
import { RunDetailPage } from '../pages/RunDetailPage';
import type { Run } from '../types/runs';
import { ConfirmProvider } from '../ui';
import { mockViewport } from './matchMedia';

const RUN_ID = '66666666-6666-4666-8666-666666666666';
const CALL_ID = '77777777-7777-4777-8777-777777777771';
const START = new Date(Date.now() - 95_000).toISOString();
const at = (s: number) => new Date(Date.parse(START) + s * 1000).toISOString();

function liveCall(over: Partial<RunCallView> = {}): RunCallView {
  return {
    id: CALL_ID,
    runId: RUN_ID,
    stepSeq: 2,
    toMasked: '(•••) •••-0199',
    language: 'en',
    status: 'talking',
    outcome: null,
    startedAt: START,
    answeredAt: at(5),
    endedAt: null,
    talkSeconds: 0,
    holdSeconds: 0,
    costUsd: 0.12,
    costKnown: true,
    telephonyProvider: 'fake',
    voiceModelProvider: 'fake',
    engineProvider: 'fake',
    voiceModel: 'fake-voice',
    summary: null,
    reported: {},
    joinedByOwner: false,
    recorded: false,
    turnCount: 0,
    ...over,
  };
}

const turn = (seq: number, speaker: RunCallTurn['speaker'], text: string): RunCallTurn => ({ seq, speaker, text, masked: 0, at: at(10 + seq) });

const run: Run = {
  id: RUN_ID,
  taskId: null,
  status: 'running',
  trigger: 'manual',
  goal: 'Call the dental office and book a cleaning',
  profile: 'default',
  result: null,
  error: null,
  cancelRequested: false,
  stepCount: 2,
  createdAt: START,
  finishedAt: null,
  steps: [
    { id: 's1', seq: 1, kind: 'action', action: 'navigate', args: null, ok: true, summary: 'Opened the page', reasoning: null, durationMs: 100, hasScreenshot: false, createdAt: START },
    { id: 's2', seq: 2, kind: 'action', action: 'phone_call', args: { callId: CALL_ID }, ok: true, summary: 'calling the number', reasoning: null, durationMs: 100, hasScreenshot: false, createdAt: START },
  ] as Run['steps'],
};

const joinOffered = (over: Partial<NonNullable<LiveCallStateView['join']>> = {}): LiveCallStateView => ({
  live: true,
  join: { available: true, reason: null, joining: false, joined: false, to: '(•••) •••-1234', ...over },
  listen: true,
});

/** The fake server: the call row, its turns and its live state, changed by a test as the fake engine would. */
function server(init: { call?: RunCallView; turns?: RunCallTurn[]; live?: LiveCallStateView } = {}) {
  const s = { call: init.call ?? liveCall(), turns: init.turns ?? [], live: init.live ?? joinOffered(), runStatus: 'running' as Run['status'] };
  const responses: Record<string, unknown> = {
    [`GET /runs/${RUN_ID}`]: () => ({ ...run, status: s.runStatus }),
    [`GET /runs/${RUN_ID}/calls`]: () => ({ items: [s.call] }),
    [`GET /runs/${RUN_ID}/calls/${CALL_ID}/turns`]: (r: { path: string }) => {
      const after = Number(new URL(r.path, 'http://x').searchParams.get('after') ?? 0);
      return { items: s.turns.filter((t) => t.seq > after), hasMore: false };
    },
    [`GET ${livePath(RUN_ID, CALL_ID)}`]: () => s.live,
    [`POST ${joinPath(RUN_ID, CALL_ID)}`]: () => {
      s.live = joinOffered({ available: false, joining: true });
      return { status: 'transferring' };
    },
    [`POST /runs/${RUN_ID}/cancel`]: () => {
      // The run's Stop hangs the call up: the fake engine ends it `stopped`.
      s.call = { ...s.call, status: 'ended', outcome: 'stopped', endedAt: new Date().toISOString() };
      s.live = { live: false, join: null, listen: false };
      return {};
    },
    [`GET /runs/${RUN_ID}/viewer`]: () => Promise.reject(createTestApiError(404, 'none')),
  };
  return { s, responses };
}

function renderPage(responses: Record<string, unknown>, permissions = ['runs:read', 'runs:write']): TestPlatformHost {
  const host = createTestPlatformHost({ permissions, responses });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={[`/runs/${RUN_ID}`]}>
          <Routes>
            <Route path="/runs/:id" element={<RunDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return host;
}

/** One poll later. */
const tick = () => act(() => vi.advanceTimersByTimeAsync(LIVE_POLL_MS + 50));

let restore: (() => void) | null = null;
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  restore?.();
  restore = null;
  vi.useRealTimers();
});

describe('the live call (E64.18)', () => {
  it('the status line and the live transcript update without a reload', async () => {
    restore = mockViewport(1440);
    const { s, responses } = server({ turns: [turn(1, 'agent', 'Hello, I am calling to book a cleaning.')] });
    renderPage(responses);
    const status = await screen.findByTestId('live-call-status');
    expect(status).toHaveTextContent(LIVE_STATUS_TEXT.talking);
    expect(screen.getByTestId('live-call-times')).toHaveTextContent('$0.12 so far');
    const log = screen.getByRole('log', { name: 'Live transcript of the call to (•••) •••-0199' });
    expect(await within(log).findByText('Hello, I am calling to book a cleaning.')).toBeInTheDocument();

    s.turns = [...s.turns, turn(2, 'other', 'Please hold while I check.')];
    s.call = { ...s.call, status: 'on_hold', costUsd: 0.2 };
    await tick();
    expect(within(log).getByText('Please hold while I check.')).toBeInTheDocument();
    expect(screen.getByTestId('live-call-status')).toHaveTextContent(/^On hold 0:0\d$/);
    expect(screen.getByTestId('live-call-times')).toHaveTextContent('$0.20 so far');
    // Each turn read once: the next read asks only after the last seq.
    expect(within(log).getAllByTestId('live-call-turn')).toHaveLength(2);
  });

  it('Hang up asks once, is the run’s Stop, and the card then shows stopped; Pause and Cancel are not offered during a call', async () => {
    restore = mockViewport(1440);
    const { responses } = server();
    const host = renderPage(responses);
    await screen.findByTestId('live-call');
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel run' })).toBeNull();
    expect(screen.getByTestId('live-call-pause-note')).toHaveTextContent(PAUSE_DURING_CALL);
    fireEvent.click(screen.getByRole('button', { name: 'Hang up: end the call and stop the run' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('End this call now?')).toBeInTheDocument();
    expect(host.requests.some((r) => r.method === 'POST')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hang up' }));
    await tick();
    expect(host.requests.filter((r) => r.method === 'POST').map((r) => r.path)).toEqual([`/runs/${RUN_ID}/cancel`]);
    await tick();
    expect(screen.queryByTestId('live-call')).toBeNull();
    expect(screen.getByTestId('call-outcome')).toHaveAttribute('data-outcome', 'stopped');
  });

  it('Join: confirms with the masked number, then shows Connecting you, and You’re on the call once the owner answered', async () => {
    restore = mockViewport(1440);
    const { s, responses } = server();
    const host = renderPage(responses);
    fireEvent.click(await screen.findByRole('button', { name: 'Join the call: we call your phone and connect you' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText("We'll call you at (•••) •••-1234 and connect you.")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Call me' }));
    await tick();
    expect(host.requests.filter((r) => r.method === 'POST').map((r) => r.path)).toEqual([joinPath(RUN_ID, CALL_ID)]);
    expect(screen.getByTestId('live-call-join-phase')).toHaveTextContent(JOIN_PHASE_TEXT.ringing);
    expect(screen.queryByRole('button', { name: /^Join the call/ })).toBeNull();

    s.live = { live: true, join: { available: false, reason: 'CALL_ALREADY_JOINED', joining: false, joined: true, to: '(•••) •••-1234' }, listen: false };
    s.call = { ...s.call, status: 'transferring', joinedByOwner: true };
    await tick();
    expect(screen.getByTestId('live-call-join-phase')).toHaveTextContent("You're on the call. The agent has left.");
    expect(screen.getByTestId('live-call-status')).toHaveTextContent("You're on the call");
    // The owner took the call: no Listen in.
    expect(screen.queryByRole('button', { name: 'Listen in to the call' })).toBeNull();
  });

  it('Join: the owner did not answer', async () => {
    restore = mockViewport(1440);
    const { s, responses } = server();
    renderPage(responses);
    fireEvent.click(await screen.findByRole('button', { name: /^Join the call/ }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Call me' }));
    await tick();
    expect(screen.getByTestId('live-call-join-phase')).toHaveAttribute('data-phase', 'ringing');
    // 30 seconds without an answer: the agent says the owner will call back.
    s.live = joinOffered();
    await tick();
    expect(screen.getByTestId('live-call-join-phase')).toHaveTextContent(JOIN_PHASE_TEXT.no_answer);
  });

  it('Join refused by the API reads as plain words', async () => {
    restore = mockViewport(1440);
    const { responses } = server();
    responses[`POST ${joinPath(RUN_ID, CALL_ID)}`] = () => Promise.reject(createTestApiError(409, 'no number', 'CALL_TRANSFER_UNAVAILABLE'));
    renderPage(responses);
    fireEvent.click(await screen.findByRole('button', { name: /^Join the call/ }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Call me' }));
    expect(await screen.findByText('The call could not be passed to you. It goes on with the agent.')).toBeInTheDocument();
  });

  it('controls the engine cannot do are not shown; without a transfer number it points to Settings → Phone', async () => {
    restore = mockViewport(1440);
    const { s, responses } = server({ live: { live: true, join: { available: false, reason: 'CALL_TRANSFER_UNAVAILABLE', joining: false, joined: false, to: null }, listen: false } });
    renderPage(responses);
    await screen.findByTestId('live-call-controls');
    await tick();
    expect(screen.queryByRole('button', { name: /^Join the call/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Listen in to the call' })).toBeNull();
    expect(screen.queryByTestId('live-call-no-transfer')).toBeNull();
    expect(screen.getByRole('button', { name: 'Hang up: end the call and stop the run' })).toBeInTheDocument();

    s.live = { live: true, join: { available: false, reason: 'CALL_NO_TRANSFER_NUMBER', joining: false, joined: false, to: null }, listen: true };
    await tick();
    expect(screen.queryByRole('button', { name: /^Join the call/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Settings → Phone' })).toHaveAttribute('href', '/settings/connections#phone');
    expect(screen.getByRole('button', { name: 'Listen in to the call' })).toBeInTheDocument();
  });

  it('a viewer who cannot control the run sees the call and no control', async () => {
    restore = mockViewport(1440);
    const { responses } = server();
    const host = renderPage(responses, ['runs:read']);
    await screen.findByTestId('live-call-status');
    await tick();
    expect(screen.queryByTestId('live-call-controls')).toBeNull();
    expect(screen.queryByRole('button', { name: /Hang up/ })).toBeNull();
    expect(host.requests.some((r) => r.path.endsWith('/live'))).toBe(false);
  });

  it('on a phone, Hang up and Join are in the run’s bar above the bottom bar; the card keeps Listen in', async () => {
    restore = mockViewport(360);
    const { responses } = server();
    renderPage(responses);
    await screen.findByTestId('live-call');
    await tick();
    const bar = screen.getByRole('toolbar', { name: 'Run actions' });
    expect(within(bar).getByRole('button', { name: 'Hang up' })).toBeInTheDocument();
    expect(within(bar).getByRole('button', { name: 'Join the call' })).toBeInTheDocument();
    expect(within(bar).queryByRole('button', { name: /Cancel/ })).toBeNull();
    expect(within(bar).queryByRole('button', { name: 'Pause' })).toBeNull();
    const card = screen.getByTestId('live-call');
    expect(within(card).queryByRole('button', { name: /Hang up/ })).toBeNull();
    expect(within(card).getByRole('button', { name: 'Listen in to the call' })).toBeInTheDocument();
    fireEvent.click(within(bar).getByRole('button', { name: 'Hang up' }));
    expect(within(await screen.findByRole('dialog')).getByText('End this call now?')).toBeInTheDocument();
  });

  it('formats the call clock', () => {
    expect(clock(7)).toBe('0:07');
    expect(clock(760)).toBe('12:40');
    expect(clock(3_723)).toBe('1:02:03');
  });
});
