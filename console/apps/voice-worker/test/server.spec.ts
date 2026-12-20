// The worker's routes (E64.9, #1512): health, the signature, the call routes and their refusals.
import { request, startWorker, until, type Harness } from './support';

let h: Harness;
beforeEach(async () => {
  h = await startWorker();
});
afterEach(async () => {
  await h.close();
});

describe('the voice worker routes', () => {
  it('answers /health without a signature, and nothing else', async () => {
    expect(await h.get('/health', false)).toEqual({ status: 200, body: { status: 'ok' } });
    expect((await h.get('/status', false)).status).toBe(401);
  });

  it('/status reports readiness and the calls in progress when signed', async () => {
    expect(await h.get('/status')).toEqual({ status: 200, body: { status: 'ok', ready: true, calls: 0, maxCalls: 4 } });
  });

  it('refuses a wrong key, a stale signature and a malformed brief', async () => {
    expect((await h.post('/calls', request(), { key: 'another-key-0123456789' })).status).toBe(401);
    expect((await h.post('/calls', request(), { time: Date.now() - 10 * 60_000 })).status).toBe(401);
    expect((await h.post('/calls', { ...request(), extra: 1 })).status).toBe(400);
    const bad = request();
    (bad.brief as Record<string, unknown>).to = '911';
    expect((await h.post('/calls', bad)).status).toBe(400);
    expect(h.media.dials).toBe(0);
  });

  it('refuses a tool outside the fixed list', async () => {
    const r = request();
    (r.model as { tools: unknown[] }).tools.push({ name: 'open_page', description: 'x', parameters: {} });
    expect((await h.post('/calls', r)).status).toBe(400);
    expect(h.media.dials).toBe(0);
  });

  it('accepts a call at once and dials it', async () => {
    const res = await h.post('/calls', request());
    expect(res).toEqual({ status: 202, body: { callId: 'call-1' } });
    await until(() => h.media.dials === 1);
    expect(h.media.lastCall.request.to).toBe('+15555550123');
    expect(h.media.lastCall.request.tools.map((t) => t.name)).toEqual(['send_dtmf', 'send_dtmf_secret', 'transfer_to_owner', 'end_call', 'report']);
  });

  it('answers 404 for a call it does not hold', async () => {
    for (const p of ['hangup', 'join', 'secret']) expect((await h.post(`/calls/nope/${p}`, {})).status).toBe(404);
  });

  it('refuses a call over its capacity', async () => {
    await h.close();
    h = await startWorker({}, { maxCalls: 1 });
    expect((await h.post('/calls', request({ callId: 'a' }))).status).toBe(202);
    expect(await h.post('/calls', request({ callId: 'b' }))).toEqual({ status: 503, body: { code: 'busy' } });
  });

  it('refuses a call when LiveKit is not configured, dialling nothing', async () => {
    h.media.configured = false;
    expect(await h.post('/calls', request())).toEqual({ status: 503, body: { code: 'not_configured' } });
    expect(h.media.dials).toBe(0);
  });

  it('dials with the LiveKit project the console sent, even when its own environment has none (#1591)', async () => {
    h.media.configured = false;
    const project = { url: 'wss://example-project.livekit.cloud', apiKey: 'APIinvented0123', apiSecret: 'invented-secret-0123456789' };
    expect((await h.post('/calls', { ...request(), livekit: project })).status).toBe(202);
    await until(() => h.media.dials === 1);
    expect(h.media.lastCall.request.livekit).toEqual(project);
    // The project's secret is never logged.
    expect(JSON.stringify(h.logger.lines)).not.toContain('invented-secret-0123456789');
  });

  it('refuses a LiveKit project with a malformed address', async () => {
    const r = { ...request(), livekit: { url: 'ftp://x', apiKey: 'k', apiSecret: 's' } };
    expect((await h.post('/calls', r)).status).toBe(400);
    expect(h.media.dials).toBe(0);
  });

  it('/check asks LiveKit with the given project and answers a closed code, signed only (#1591)', async () => {
    const project = { url: 'wss://example-project.livekit.cloud', apiKey: 'APIinvented0123', apiSecret: 'invented-secret-0123456789' };
    expect((await h.post('/check', { livekit: project }, { key: 'another-key-0123456789' })).status).toBe(401);
    expect(await h.post('/check', { livekit: project })).toEqual({ status: 200, body: { livekit: 'ok' } });
    expect(h.media.checked).toEqual([project]);
    h.media.checkResult = 'auth_refused';
    expect(await h.post('/check', { livekit: project })).toEqual({ status: 200, body: { livekit: 'auth_refused' } });
    expect((await h.post('/check', {})).status).toBe(400);
    expect(h.media.dials).toBe(0);
    expect(JSON.stringify(h.logger.lines)).not.toContain('invented-secret-0123456789');
  });

  it('sends the events to the console in order, numbered from 1, with the per-call token', async () => {
    await h.post('/calls', request());
    await until(() => h.media.dials === 1);
    h.media.lastCall.events.answered();
    h.media.lastCall.events.turn('other', 'Hello?');
    await h.post('/calls/call-1/hangup', { reason: 'owner' });
    await h.console.waitForEnd();
    await until(() => h.console.statuses().includes('ended'));
    const seqs = h.console.seqs();
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    expect(new Set(h.console.tokens)).toEqual(new Set(['per-call-token-invented-0123456789abcdef']));
    expect(h.console.statuses()).toEqual(['dialing', 'answered', 'talking', 'ended']);
    expect(h.console.ended()?.outcome).toBe('completed');
  });
});
