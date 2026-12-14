// Listen in (E64.13, #1516): the console's `/listen` gives the owner's browser a listen-only access to a live call. The access is minted
// by the media (LiveKit: a hidden, subscribe-only room token, `listen-token.ts`), 2 minutes to connect; it is refused once the call ended
// or the owner took it (Join), every listener is dropped at the transfer point, and a listener records nothing.
import { listenVideoGrant, LISTENER_PREFIX, mintListenToken } from '../src/livekit/listen-token';
import { LISTEN_TTL_SECONDS } from '../src/contract';
import { request, startWorker, until, type Harness } from './support';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function live(over: Record<string, unknown> = {}) {
  h = await startWorker({ transferTimeoutMs: 200 });
  expect((await h.post('/calls', request({ brief: over }))).status).toBe(202);
  await until(() => h.media.dials === 1);
  const call = h.media.lastCall;
  call.events.answered();
  await until(() => h.console.statuses().includes('answered'));
  return call;
}

/** The claims of a JWT, read without checking its signature (the test minted it). */
const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;

describe('Listen in: the worker', () => {
  it('gives a listen-only access while the call is live: subscribe, never publish, hidden, 2 minutes to connect', async () => {
    const call = await live();
    const res = await h.post('/calls/call-1/listen', {});
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['expiresAt', 'token', 'url']);
    expect(res.body.url).toBe('wss://media.voice.example.test');
    const ms = Date.parse(String(res.body.expiresAt)) - Date.now();
    expect(ms).toBeGreaterThan(100_000);
    expect(ms).toBeLessThanOrEqual(120_000);
    expect(call.listeners).toHaveLength(1);
    expect(call.listeners[0]).toMatchObject({ ttlSeconds: LISTEN_TTL_SECONDS, canSubscribe: true, canPublish: false, canPublishData: false, hidden: true, dropped: false });
    // Listening records nothing and changes nothing on the line.
    expect(call.recordingStarted).toBe(false);
    expect(call.said).toEqual([]);
    expect(h.console.items().filter((i) => i.kind !== 'event')).toEqual([]);
    // The access is in no log line; the log says only that a listener was let in.
    expect(h.logger.lines.join('\n')).not.toContain(String(res.body.token));
    expect(h.logger.lines.some((l) => l.includes('listen_started'))).toBe(true);
  });

  it('is signed like every console request, and takes an empty body only', async () => {
    await live();
    expect((await h.post('/calls/call-1/listen', {}, { key: 'another-key-invented-0123456789' })).status).toBe(401);
    expect((await h.post('/calls/call-1/listen', { room: 'other' })).status).toBe(400);
    expect((await h.post('/calls/call-9/listen', {})).status).toBe(404);
  });

  it('is refused once the call ended, and the room (with its listeners) goes with the call', async () => {
    const call = await live();
    expect((await h.post('/calls/call-1/listen', {})).status).toBe(200);
    expect((await h.post('/calls/call-1/hangup', { reason: 'owner' })).status).toBe(200);
    await h.console.waitForEnd();
    expect(call.listeners.every((l) => l.dropped)).toBe(true);
    expect(await h.post('/calls/call-1/listen', {})).toEqual({ status: 409, body: { code: 'listen_unavailable' } });
    expect(call.listeners).toHaveLength(1);
  });

  it('stops at the transfer point of a Join: every listener is dropped before the owner is on, and no new one is let in', async () => {
    const call = await live();
    expect((await h.post('/calls/call-1/listen', {})).status).toBe(200);
    expect((await h.post('/calls/call-1/join', { number: '+15555550199' })).status).toBe(200);
    await until(() => h.console.items().some((i) => i.kind === 'owner_joined'));
    expect(call.listeners[0]!.dropped).toBe(true);
    expect(await h.post('/calls/call-1/listen', {})).toEqual({ status: 409, body: { code: 'listen_unavailable' } });
  });

  it('while the owner\'s phone rings (no answer yet) the listener stays; when nobody answers the agent comes back and listening goes on until the end', async () => {
    h = await startWorker({ transferTimeoutMs: 100 });
    h.media.ownerAnswers = 'no_answer';
    expect((await h.post('/calls', request())).status).toBe(202);
    await until(() => h.media.dials === 1);
    const call = h.media.lastCall;
    call.events.answered();
    await until(() => h.console.statuses().includes('answered'));
    expect((await h.post('/calls/call-1/listen', {})).status).toBe(200);
    expect((await h.post('/calls/call-1/join', { number: '+15555550199' })).status).toBe(200);
    await h.console.waitForEnd();
    // Nobody joined: no listener was dropped for a transfer; the end of the call removed it.
    expect(call.left).toBe(false);
    expect(call.listeners[0]!.dropped).toBe(true);
  });
});

describe('Listen in: the LiveKit room token', () => {
  it('joins one room, subscribes, never publishes or sends data, is hidden and expires in 2 minutes', async () => {
    expect(listenVideoGrant('hexactra-call-x')).toEqual({
      room: 'hexactra-call-x',
      roomJoin: true,
      canSubscribe: true,
      canPublish: false,
      canPublishData: false,
      canUpdateOwnMetadata: false,
      hidden: true,
      roomCreate: false,
      roomAdmin: false,
      roomList: false,
      roomRecord: false,
    });
    const { identity, token } = await mintListenToken('APIinventedkey', 'invented-secret-0123456789abcdef0123456789', 'hexactra-call-x', LISTEN_TTL_SECONDS);
    expect(identity.startsWith(LISTENER_PREFIX)).toBe(true);
    const c = claims(token);
    expect(c.sub).toBe(identity);
    expect(c.iss).toBe('APIinventedkey');
    expect(Number(c.exp) - Number(c.nbf ?? c.iat ?? Number(c.exp) - LISTEN_TTL_SECONDS)).toBeLessThanOrEqual(LISTEN_TTL_SECONDS);
    expect(c.video).toMatchObject({ room: 'hexactra-call-x', roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: false, hidden: true });
    // The secret is not in the token.
    expect(token).not.toContain('invented-secret');
  });
});
