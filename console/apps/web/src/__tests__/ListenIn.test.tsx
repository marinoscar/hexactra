// Listen in (E64.13, #1516): the small player the live call controls (E64.18, #1521) place. Proves: no control when Listen in is not
// offered; the button asks the API for a listen-only access and connects with it; no microphone permission is ever asked; Stop leaves;
// the call ending ends listening; the API's refusals read as plain words; the connector loads `livekit-client` only on a press and never
// creates or publishes a local track; it fits at 390 px and 1440 px. Fake data only.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestApiError, createTestPlatformHost } from '@marinoscar/platform-web/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LISTEN_ERRORS, ListenIn, listenPath, type ListenPhase } from '../components/ListenIn';
import type { ListenAccess, ListenConnector, ListenHandlers } from '../components/listenConnector';
import { mockViewport } from './matchMedia';

const RUN_ID = '66666666-6666-4666-8666-666666666666';
const CALL_ID = '77777777-7777-4777-8777-777777777771';
const ACCESS: ListenAccess = { url: 'wss://media.example.test', token: 'invented.listen.token', expiresAt: new Date(Date.now() + 120_000).toISOString() };
const POST = `POST ${listenPath(RUN_ID, CALL_ID)}`;

function fakeConnector() {
  const seen: { access?: ListenAccess; handlers?: ListenHandlers; stops: number } = { stops: 0 };
  const connector: ListenConnector = vi.fn(async (access, _sink, handlers) => {
    seen.access = access;
    seen.handlers = handlers;
    return { resume: async () => undefined, stop: async () => void (seen.stops += 1) };
  });
  return { connector, seen };
}

function renderListen(props: { available: boolean; connector?: ListenConnector; onPhaseChange?: (p: ListenPhase) => void }, responses: Record<string, unknown> = { [POST]: ACCESS }) {
  const host = createTestPlatformHost({ permissions: ['runs:read'], responses });
  const view = render(
    <PlatformHostProvider host={host}>
      <ListenIn runId={RUN_ID} callId={CALL_ID} {...props} />
    </PlatformHostProvider>,
  );
  return { host, view };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ListenIn', () => {
  it('renders nothing when Listen in is not offered (capabilities.listen false, the call not live, the owner joined)', () => {
    const { host } = renderListen({ available: false });
    expect(screen.queryByTestId('listen-in')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(host.requests).toEqual([]);
  });

  it('Listen in: asks the API for the access, connects with it, never asks for the microphone; Stop leaves', async () => {
    const getUserMedia = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
    const { connector, seen } = fakeConnector();
    const phases: ListenPhase[] = [];
    const { host } = renderListen({ available: true, connector, onPhaseChange: (p) => phases.push(p) });
    expect(host.requests).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Listen in to the call' }));
    expect(await screen.findByText('Listening. The other party cannot hear you.')).toBeInTheDocument();
    expect(host.requests.map((r) => `${r.method} ${r.path}`)).toEqual([POST]);
    expect(seen.access).toEqual(ACCESS);
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Stop listening to the call' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Listen in to the call' })).toBeInTheDocument());
    expect(seen.stops).toBe(1);
    expect(phases).toEqual(['connecting', 'listening', 'idle']);
    // The access is kept nowhere in the page.
    expect(document.body.innerHTML).not.toContain(ACCESS.token);
    expect(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })).not.toContain(ACCESS.token);
  });

  it('the call ending (or the owner joining) ends listening by itself', async () => {
    const { connector, seen } = fakeConnector();
    renderListen({ available: true, connector });
    fireEvent.click(screen.getByRole('button', { name: 'Listen in to the call' }));
    await screen.findByText('Listening. The other party cannot hear you.');
    act(() => seen.handlers!.onEnded());
    expect(await screen.findByText('Listening ended.')).toBeInTheDocument();
  });

  it('Listen in no longer offered while listening (the owner joined): it leaves; unmounting leaves too', async () => {
    const { connector, seen } = fakeConnector();
    const { host, view } = renderListen({ available: true, connector });
    fireEvent.click(screen.getByRole('button', { name: 'Listen in to the call' }));
    await screen.findByText('Listening. The other party cannot hear you.');
    view.rerender(
      <PlatformHostProvider host={host}>
        <ListenIn runId={RUN_ID} callId={CALL_ID} available={false} connector={connector} />
      </PlatformHostProvider>,
    );
    expect(await screen.findByText('Listening ended.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(seen.stops).toBe(1);

    const second = fakeConnector();
    cleanup();
    renderListen({ available: true, connector: second.connector });
    fireEvent.click(screen.getByRole('button', { name: 'Listen in to the call' }));
    await screen.findByText('Listening. The other party cannot hear you.');
    cleanup();
    expect(second.seen.stops).toBe(1);
  });

  it.each([
    ['CALL_NOT_LIVE', 409],
    ['CALL_LISTEN_UNAVAILABLE', 409],
    ['RUN_NOT_FOUND', 404],
  ])('the API answers %s: plain words, nothing connected', async (code, status) => {
    const { connector } = fakeConnector();
    renderListen({ available: true, connector }, { [POST]: () => Promise.reject(createTestApiError(status, 'refused', code)) });
    fireEvent.click(screen.getByRole('button', { name: 'Listen in to the call' }));
    expect(await screen.findByText(LISTEN_ERRORS[code]!)).toBeInTheDocument();
    expect(connector).not.toHaveBeenCalled();
  });

  it('an access the media server refuses (expired): says so, and the owner can try again', async () => {
    const connector: ListenConnector = vi.fn(async () => {
      throw new Error('could not connect');
    });
    renderListen({ available: true, connector });
    fireEvent.click(screen.getByRole('button', { name: 'Listen in to the call' }));
    expect(await screen.findByText('Could not connect to the call. Try again.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Listen in to the call' })).toBeEnabled();
  });

  it.each([390, 1440])('fits at %i px', async (width) => {
    const restore = mockViewport(width);
    try {
      const { connector } = fakeConnector();
      renderListen({ available: true, connector });
      fireEvent.click(screen.getByRole('button', { name: 'Listen in to the call' }));
      await screen.findByText('Listening. The other party cannot hear you.');
      expect(screen.getByRole('button', { name: 'Stop listening to the call' })).toBeVisible();
      expect(screen.getByRole('status')).toHaveTextContent('Listening.');
    } finally {
      restore();
    }
  });
});

describe('the connector (the one file that touches the media server)', () => {
  const source = readFileSync(join(__dirname, '../components/listenConnector.ts'), 'utf8');
  const code = source.replace(/\/\/.*$/gm, '');
  it('never asks for the microphone or camera, and never creates or publishes a local track', () => {
    for (const word of ['getUserMedia', 'setMicrophoneEnabled', 'setCameraEnabled', 'createLocalTracks', 'createLocalAudioTrack', 'publishTrack', 'enableCameraAndMicrophone', 'publishData']) expect(code).not.toContain(word);
  });
  it('loads livekit-client only when called, and keeps the access nowhere', () => {
    expect(code).not.toMatch(/^import .*livekit-client/m);
    expect(code).toContain("await import('livekit-client')");
    for (const word of ['localStorage', 'sessionStorage', 'console.', 'history.']) expect(code).not.toContain(word);
  });
});
