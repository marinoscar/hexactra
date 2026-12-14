// The play control of a recorded call (E64.19, #1522): nothing for a call that was not recorded and no request for it; for a recorded
// call, the audio is asked for only when the owner presses Play, and plays from the short-lived link; a note says why a recording holds
// nothing. Fake data only.
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestApiError, createTestPlatformHost } from '@marinoscar/platform-web/testing';
import { describe, expect, it } from 'vitest';

import { RunCalls } from '../components/RunCalls';
import type { RunCallView } from '../components/runCalls';

const RUN_ID = '66666666-6666-4666-8666-666666666666';
const CALL_ID = '77777777-7777-4777-8777-777777777771';
const recPath = `GET /runs/${RUN_ID}/calls/${CALL_ID}/recording`;

const call = (recorded: boolean): RunCallView => ({
  id: CALL_ID,
  runId: RUN_ID,
  stepSeq: 3,
  toMasked: '(•••) •••-0199',
  language: 'en',
  status: 'ended',
  outcome: 'completed',
  startedAt: '2026-12-10T15:00:00.000Z',
  answeredAt: null,
  endedAt: null,
  talkSeconds: 10,
  holdSeconds: 0,
  costUsd: 0.1,
  costKnown: true,
  telephonyProvider: 'fake',
  voiceModelProvider: 'fake',
  engineProvider: 'fake',
  voiceModel: 'fake-voice',
  summary: null,
  reported: {},
  joinedByOwner: false,
  recorded,
  turnCount: 0,
});

function mount(recorded: boolean, responses: Record<string, unknown> = {}) {
  const host = createTestPlatformHost({ permissions: ['runs:read'], responses });
  render(
    <PlatformHostProvider host={host}>
      <MemoryRouter>
        <RunCalls runId={RUN_ID} calls={[call(recorded)]} />
      </MemoryRouter>
    </PlatformHostProvider>,
  );
  return host;
}

describe('the call recording player (E64.19)', () => {
  it('shows nothing and asks nothing for a call that was not recorded', async () => {
    const host = mount(false);
    await screen.findByTestId('run-call');
    expect(screen.queryByTestId('call-recording')).toBeNull();
    expect(host.requests.filter((r) => r.path.includes('/recording'))).toEqual([]);
  });

  it('asks for the audio only on Play, then plays it from the signed link', async () => {
    const url = '/api/call-recordings/signed-token-invented';
    const host = mount(true, { [recPath]: { status: 'ready', durationMs: 10_000, note: null, expiresAt: '2027-01-09T15:00:00.000Z', url } });
    const play = await screen.findByRole('button', { name: 'Play recording' });
    expect(host.requests.filter((r) => r.path.includes('/recording'))).toEqual([]);
    fireEvent.click(play);
    const audio = await screen.findByLabelText('Recording of the call');
    expect(audio.tagName).toBe('AUDIO');
    expect(audio).toHaveAttribute('src', url);
    expect(screen.getByText(/Not masked\. Only you can play it\./)).toBeInTheDocument();
  });

  it('says why a recording holds nothing, and when it is gone', async () => {
    mount(true, { [recPath]: { status: 'failed', durationMs: 0, note: 'announcement_failed', expiresAt: null, url: null } });
    fireEvent.click(await screen.findByRole('button', { name: 'Play recording' }));
    expect(await screen.findByTestId('call-recording-note')).toHaveTextContent('could not say that it was recorded');
    expect(screen.queryByLabelText('Recording of the call')).toBeNull();
  });

  it('a deleted recording reads as none', async () => {
    mount(true, { [recPath]: () => Promise.reject(createTestApiError(404, 'This call has no recording')) });
    fireEvent.click(await screen.findByRole('button', { name: 'Play recording' }));
    expect(await screen.findByText('No recording of this call is kept.')).toBeInTheDocument();
  });
});
