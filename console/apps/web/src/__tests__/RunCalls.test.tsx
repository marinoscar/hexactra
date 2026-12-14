// A run's phone calls on the run page (E64.17, #1520): the Call panel after a call (outcome, transcript, duration and cost), the timeline's
// link to it, nothing for a run without a call, and the phone marker in the runs list. Fake data only: 555 numbers, masked to 4 digits.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost, type TestPlatformHost } from '@marinoscar/platform-web/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../live', () => ({
  subscribeRun: () => () => undefined,
  openRunLiveStream: (_i: string, _m: unknown, close: (w: 'fallback') => void) => (queueMicrotask(() => close('fallback')), () => undefined),
  fetchRunScreenshot: async () => null,
}));

import { OUTCOME_LABEL, OUTCOME_TEXT, callsByStep, formatCallSeconds, turnOffset, type CallOutcome, type RunCallTurn, type RunCallView } from '../components/runCalls';
import { RunCalls, TRANSCRIPT_PREVIEW } from '../components/RunCalls';
import { RunList } from '../components/RunList';
import { RunDetailPage } from '../pages/RunDetailPage';
import type { Run, RunListItem } from '../types/runs';
import { ConfirmProvider } from '../ui';
import { mockViewport } from './matchMedia';

const RUN_ID = '66666666-6666-4666-8666-666666666666';
const CALL_ID = '77777777-7777-4777-8777-777777777771';
const START = '2026-12-10T15:00:00.000Z';
const at = (s: number) => new Date(Date.parse(START) + s * 1000).toISOString();

function call(over: Partial<RunCallView> = {}): RunCallView {
  return {
    id: CALL_ID,
    runId: RUN_ID,
    stepSeq: 3,
    toMasked: '(•••) •••-0199',
    language: 'en',
    status: 'ended',
    outcome: 'completed',
    startedAt: START,
    answeredAt: at(6),
    endedAt: at(206),
    talkSeconds: 150,
    holdSeconds: 50,
    costUsd: 0.42,
    costKnown: true,
    telephonyProvider: 'fake',
    voiceModelProvider: 'fake',
    engineProvider: 'fake',
    voiceModel: 'fake-voice',
    summary: 'Booked a cleaning for Tuesday at 10:00.',
    reported: { 'Confirmation number': 'A-1234', Date: 'Tuesday 10:00' },
    joinedByOwner: false,
    recorded: false,
    turnCount: 3,
    ...over,
  };
}

const speakers = ['agent', 'other'] as const;
const turns = (n: number): RunCallTurn[] => Array.from({ length: n }, (_, i) => ({ seq: i + 1, speaker: speakers[i % 2]!, text: `Turn ${i + 1}: ${'a fairly long sentence that has to wrap on a phone '.repeat(2)}`, masked: 0, at: at(10 + i * 5) }));

const turnsPath = (id = CALL_ID) => `GET /runs/${RUN_ID}/calls/${id}/turns`;

function renderCalls(calls: RunCallView[], responses: Record<string, unknown>) {
  const host = createTestPlatformHost({ permissions: ['runs:read'], responses });
  render(
    <PlatformHostProvider host={host}>
      <MemoryRouter>
        <RunCalls runId={RUN_ID} calls={calls} />
      </MemoryRouter>
    </PlatformHostProvider>,
  );
  return host;
}

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
  window.history.replaceState(null, '', '/');
});

describe('the words of a call', () => {
  it('formats durations and turn times', () => {
    expect(formatCallSeconds(45)).toBe('45 s');
    expect(formatCallSeconds(150)).toBe('2 min 30 s');
    expect(formatCallSeconds(120)).toBe('2 min');
    expect(formatCallSeconds(3_900)).toBe('1 h 5 min');
    expect(turnOffset(START, at(7))).toBe('0:07');
    expect(turnOffset(START, at(760))).toBe('12:40');
    expect(turnOffset(START, at(3_723))).toBe('1:02:03');
  });

  it('maps each phone_call step to its call, by the call\'s step and by the step\'s callId', () => {
    const m = callsByStep([call(), call({ id: 'c2', stepSeq: 9 })], [{ seq: 5, action: 'phone_call', args: { callId: 'c2' } }, { seq: 6, action: 'click', args: { callId: 'c2' } }]);
    expect([...m.entries()]).toEqual([
      [3, CALL_ID],
      [9, 'c2'],
      [5, 'c2'],
    ]);
  });
});

describe('the Call panel (E64.17)', () => {
  it('shows the masked number, language, outcome, talk and hold time, cost, summary, reported facts and the labelled transcript', async () => {
    renderCalls([call()], { [turnsPath()]: { items: [...turns(2), { seq: 3, speaker: 'owner', text: 'Thanks.', masked: 0, at: at(30) }], hasMore: false } });
    const card = await screen.findByTestId('run-call');
    expect(card).toHaveAttribute('id', `call-${CALL_ID}`);
    expect(within(card).getByRole('heading', { name: 'Call to (•••) •••-0199' })).toBeInTheDocument();
    expect(within(card).getByTestId('call-language')).toHaveTextContent('English');
    expect(within(card).getByTestId('call-outcome')).toHaveTextContent('completed');
    expect(within(card).getByTestId('call-times')).toHaveTextContent('Talk 2 min 30 s · on hold 50 s · $0.42');
    expect(within(card).getByTestId('call-summary')).toHaveTextContent('Booked a cleaning for Tuesday at 10:00.');
    const facts = within(card).getByTestId('call-reported');
    expect(within(facts).getByText('Confirmation number')).toBeInTheDocument();
    expect(within(facts).getByText('A-1234')).toBeInTheDocument();
    const rows = await within(card).findAllByTestId('call-turn');
    expect(rows.map((r) => within(r).getAllByText(/./)[0]!.textContent)).toEqual(['Agent', 'Other party', 'You']);
    expect(within(rows[0]!).getByText('0:10')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Transcript of the call to (•••) •••-0199' })).toBeInTheDocument();
  });

  it('renders every outcome with its chip and its sentence; unknown says the agent will not redial without the owner', async () => {
    const outcomes: CallOutcome[] = ['completed', 'no_answer', 'busy', 'voicemail', 'failed', 'transferred', 'stopped', 'unknown'];
    for (const outcome of outcomes) {
      renderCalls([call({ outcome, turnCount: 0 })], {});
      const card = await screen.findByTestId('run-call');
      expect(within(card).getByTestId('call-outcome')).toHaveTextContent(OUTCOME_LABEL[outcome]);
      expect(within(card).getByTestId('call-outcome')).toHaveAttribute('data-outcome', outcome);
      expect(within(card).getByTestId('call-outcome-text')).toHaveTextContent(OUTCOME_TEXT[outcome]);
      cleanup();
    }
    expect(OUTCOME_LABEL.transferred).toBe('transferred to you');
    expect(OUTCOME_LABEL.no_answer).toBe('no answer');
    expect(OUTCOME_TEXT.unknown).toMatch(/may or may not have gone through/);
    expect(OUTCOME_TEXT.unknown).toMatch(/will not call this number again in this run unless you tell it to/);
    renderCalls([call({ outcome: 'unknown', turnCount: 0 })], {});
    expect(within(await screen.findByTestId('call-outcome-text')).getByText(/may or may not/).closest('[role="alert"]')).not.toBeNull();
  });

  it('collapses a 300-turn transcript to its first turns with "Show all", and shows every turn when opened', async () => {
    restore = mockViewport(360);
    renderCalls([call({ turnCount: 300 })], { [turnsPath()]: { items: turns(300), hasMore: false } });
    await waitFor(() => expect(screen.getAllByTestId('call-turn')).toHaveLength(TRANSCRIPT_PREVIEW));
    const all = screen.getByRole('button', { name: 'Show all 300 turns' });
    expect(all).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(all);
    expect(screen.getAllByTestId('call-turn')).toHaveLength(300);
    // Long words wrap: no turn can push the page sideways.
    expect(screen.getAllByTestId('call-turn')[0]!.querySelector('p')).toHaveStyle({ overflowWrap: 'anywhere' });
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(screen.getAllByTestId('call-turn')).toHaveLength(TRANSCRIPT_PREVIEW);
  });

  it('reads a transcript over 500 turns a page at a time', async () => {
    const page1 = turns(500);
    const page2 = turns(520).slice(500);
    const host = renderCalls([call({ turnCount: 520 })], { [turnsPath()]: (r: { path: string }) => (r.path.includes('after=500') ? { items: page2, hasMore: false } : { items: page1, hasMore: true }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Show all 520 turns' }));
    fireEvent.click(screen.getByRole('button', { name: 'Load more turns' }));
    await waitFor(() => expect(screen.getAllByTestId('call-turn')).toHaveLength(520));
    expect(host.requests.map((r) => r.path).filter((p) => p.includes('/turns'))).toEqual([`/runs/${RUN_ID}/calls/${CALL_ID}/turns?after=0&limit=500`, `/runs/${RUN_ID}/calls/${CALL_ID}/turns?after=500&limit=500`]);
    expect(screen.queryByRole('button', { name: 'Load more turns' })).toBeNull();
  });

  it('marks the point where the owner joined: the system turn, or the end of the transcript', async () => {
    renderCalls([call({ outcome: 'transferred', joinedByOwner: true })], { [turnsPath()]: { items: [...turns(2), { seq: 3, speaker: 'system', text: 'You joined the call', masked: 0, at: at(40) }], hasMore: false } });
    const line = await screen.findByTestId('call-joined');
    expect(line).toHaveTextContent('You joined the call');
    expect(screen.getAllByTestId('call-turn')).toHaveLength(2);
    cleanup();
    renderCalls([call({ outcome: 'transferred', joinedByOwner: true, turnCount: 2 })], { [turnsPath()]: { items: turns(2), hasMore: false } });
    expect(await screen.findByTestId('call-joined')).toHaveTextContent('You joined the call here. What was said after this point is not kept.');
  });

  it('says when a call has no transcript, and asks nothing for it', async () => {
    const host = renderCalls([call({ outcome: 'no_answer', turnCount: 0, talkSeconds: 0, holdSeconds: 0, summary: null, reported: {} })], {});
    expect(await screen.findByTestId('call-no-transcript')).toHaveTextContent('Nothing was said on this call');
    expect(screen.getByTestId('call-times')).toHaveTextContent('Talk 0 s · $0.42');
    expect(screen.queryByTestId('call-reported')).toBeNull();
    expect(host.requests.some((r) => r.path.includes('/turns'))).toBe(false);
  });

  it('shows the kit error with Retry when the transcript cannot be read', async () => {
    let fail = true;
    renderCalls([call()], { [turnsPath()]: () => (fail ? Promise.reject(new Error('boom')) : { items: turns(3), hasMore: false }) });
    expect(await screen.findByText('Could not load the transcript of this call.')).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect(screen.getAllByTestId('call-turn')).toHaveLength(3));
  });

  it('offers the recording only for an ended call the owner chose to record (E64.19), never on the live view', async () => {
    cleanup();
    renderCalls([call({ recorded: true, turnCount: 0 })], {});
    expect(await screen.findByTestId('call-recording')).toBeInTheDocument();
    cleanup();
    renderCalls([call({ recorded: false, turnCount: 0 })], {});
    await screen.findByTestId('call-times');
    expect(screen.queryByTestId('call-recording')).toBeNull();
    cleanup();
    renderCalls([call({ recorded: true, status: 'talking', outcome: null, endedAt: null, turnCount: 0 })], {});
    await screen.findByTestId('run-call');
    expect(screen.queryByTestId('call-times')).toBeNull();
    expect(screen.queryByTestId('call-recording')).toBeNull();
  });

  it('shows nothing for no call', () => {
    renderCalls([], {});
    expect(screen.queryByTestId('run-calls')).toBeNull();
  });
});

// ---- On the run page ----

const step = (seq: number, action: string, summary: string, args: Record<string, unknown> | null = null) => ({ id: `s${seq}`, seq, kind: 'action', action, args, ok: true, summary, reasoning: null, durationMs: 100, hasScreenshot: false, createdAt: at(seq) });

function runWith(steps: ReturnType<typeof step>[]): Run {
  return { id: RUN_ID, taskId: null, status: 'succeeded', trigger: 'manual', goal: 'Book a dental cleaning by phone', profile: 'default', result: 'Booked.', error: null, cancelRequested: false, stepCount: steps.length, createdAt: START, finishedAt: at(300), steps: steps as Run['steps'] };
}

function renderPage(run: Run, responses: Record<string, unknown> = {}): TestPlatformHost {
  const host = createTestPlatformHost({ permissions: ['runs:read', 'runs:write'], responses: { [`GET /runs/${RUN_ID}`]: run, ...responses } });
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

describe('the run page with calls', () => {
  it('a run with no call renders as before: no request for calls, no panel, no link', async () => {
    restore = mockViewport(1440);
    const host = renderPage(runWith([step(1, 'navigate', 'Opened the page'), step(2, 'click', 'Clicked "Book"')]), { [`GET /runs/${RUN_ID}/calls`]: { items: [call()] } });
    expect(await screen.findByTestId('step-2')).toBeInTheDocument();
    expect(host.requests.some((r) => r.path.includes('/calls'))).toBe(false);
    expect(screen.queryByTestId('run-calls')).toBeNull();
    expect(screen.queryByTestId('step-call-link')).toBeNull();
  });

  it('shows the panel for a run with a phone_call step, and the step links to its card', async () => {
    restore = mockViewport(390);
    renderPage(runWith([step(1, 'navigate', 'Opened the page'), step(3, 'phone_call', 'called the number: completed (150 s)', { language: 'en', outcome: 'completed', callId: CALL_ID })]), {
      [`GET /runs/${RUN_ID}/calls`]: { items: [call()] },
      [turnsPath()]: { items: turns(3), hasMore: false },
    });
    const panel = await screen.findByTestId('run-calls');
    expect(within(panel).getByRole('heading', { name: 'Phone call' })).toBeInTheDocument();
    const link = within(await screen.findByTestId('step-3')).getByTestId('step-call-link');
    expect(link).toHaveAttribute('href', `#call-${CALL_ID}`);
    const scroll = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      fireEvent.click(link);
      expect(scroll).toHaveBeenCalled();
      expect(window.location.hash).toBe(`#call-${CALL_ID}`);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it('says so with the kit error when the calls cannot be read', async () => {
    restore = mockViewport(1440);
    renderPage(runWith([step(3, 'phone_call', 'called the number: completed (150 s)')]), { [`GET /runs/${RUN_ID}/calls`]: () => Promise.reject(new Error('boom')) });
    expect(await screen.findByText('Could not load the calls of this run.')).toBeInTheDocument();
  });
});

// ---- The runs list ----

function listRun(i: number, over: Partial<RunListItem> = {}): RunListItem {
  return { id: `00000000-0000-4000-8000-00000000000${i}`, taskId: null, taskName: null, status: 'succeeded', trigger: 'manual', goal: `Goal ${i}`, profile: 'default', result: null, error: null, cancelRequested: false, stepCount: 4, createdAt: START, startedAt: START, finishedAt: at(60), ...over };
}

describe('the phone marker in the runs list', () => {
  for (const width of [1440, 390]) {
    it(`marks a run that made a call with a labelled phone icon, and no other run (${width} px)`, async () => {
      restore = mockViewport(width);
      const host = createTestPlatformHost({
        permissions: ['runs:read'],
        responses: { 'GET /runs': { items: [listRun(1, { callCount: 1 }), listRun(2, { callCount: 3 }), listRun(3, { callCount: 0 }), listRun(4)], nextCursor: null }, 'GET /runs/counts': { total: 4, live: 0, byStatus: { queued: 0, running: 0, waiting_human: 0, paused: 0, succeeded: 4, failed: 0, cancelled: 0 }, costUsd: null, costKnown: true } },
      });
      render(
        <PlatformHostProvider host={host}>
          <ConfirmProvider>
            <MemoryRouter initialEntries={['/runs']}>
              <RunList />
            </MemoryRouter>
          </ConfirmProvider>
        </PlatformHostProvider>,
      );
      await screen.findByText('Goal 1');
      const marks = screen.getAllByTestId('run-call-mark');
      expect(marks).toHaveLength(2);
      expect(screen.getByRole('img', { name: 'Made a phone call' })).toBeInTheDocument();
      expect(screen.getByRole('img', { name: 'Made 3 phone calls' })).toBeInTheDocument();
      // One list request: no request per row.
      expect(host.requests.filter((r) => r.path.includes('/calls'))).toHaveLength(0);
    });
  }
});
