// Call audio recording in the worker (E64.19, #1522): off unless the brief says `record`, announced first, uploaded in parts by the
// recording handle only (never on an event envelope), stopped at the transfer point of a Join, and a recorder error never changes the
// call.
import { CallRecorder, FakeRecordingStore, FIXED_LINES, MemoryLogger } from '../src/testing';
import { RECORDING_PART_BYTES } from '../src/contract';
import { RECORDING_TOKEN, RECORDING_URL, request, startWorker, TOKEN, tick, until, type Harness } from './support';

const RECORDING_LINE = { en: FIXED_LINES.en.recording, es: FIXED_LINES.es.recording };

let h: Harness;
const FAST = { recorder: { retryMs: 1, attempts: 2 } };
afterEach(async () => {
  await h?.close();
});

async function answered(brief: Record<string, unknown> = {}, over: { recording?: null } = {}, transferTimeoutMs = 200) {
  h = await startWorker({ ...FAST, transferTimeoutMs });
  expect((await h.post('/calls', request({ brief, ...over }))).status).toBe(202);
  await until(() => h.media.dials === 1);
  const call = h.media.lastCall;
  call.events.answered();
  await until(() => h.console.statuses().includes('answered'));
  return call;
}

const agentTurns = () => h.console.events().flatMap((e) => (e.type === 'turn' && e.speaker === 'agent' ? [e.text] : []));
const pcm = (n: number, fill = 7) => Buffer.alloc(n, fill);

describe('with record off', () => {
  it('captures nothing: no sink, no part, no complete, no announcement', async () => {
    const call = await answered({ record: false });
    call.audio(pcm(RECORDING_PART_BYTES * 2));
    call.events.turn('agent', 'Hello, I am calling about the opening hours.');
    call.events.closed('remote_hangup');
    await h.console.waitForEnd();
    await tick(30);
    expect(call.recordingActs).toEqual([]);
    expect(h.recordings.parts).toEqual([]);
    expect(h.recordings.completes).toEqual([]);
    expect(call.said).toEqual([]);
    expect(agentTurns()).toEqual(['Hello, I am calling about the opening hours.']);
  });
});

describe('with record on', () => {
  it('the announcement is the first agent turn and is said before the recording starts', async () => {
    const call = await answered({ record: true });
    await until(() => call.recordingStarted);
    expect(call.said[0]).toBe(RECORDING_LINE.en);
    expect(agentTurns()[0]).toBe(RECORDING_LINE.en);
    call.events.turn('agent', 'I am calling about the opening hours.');
    await until(() => agentTurns().length === 2);
    expect(agentTurns()).toEqual([RECORDING_LINE.en, 'I am calling about the opening hours.']);
  });

  it('says it in the call language', async () => {
    const call = await answered({ record: true, language: 'es' });
    await until(() => call.recordingStarted);
    expect(call.said[0]).toBe(RECORDING_LINE.es);
  });

  it('uploads whole parts in order by the recording handle, then the rest, then complete; never on an envelope', async () => {
    const call = await answered({ record: true });
    await until(() => call.recordingStarted);
    const audio = Buffer.concat([pcm(RECORDING_PART_BYTES, 1), pcm(RECORDING_PART_BYTES, 2), pcm(1000, 3)]);
    // In odd-sized writes, as a real stream delivers them.
    for (let i = 0; i < audio.length; i += 3_200) call.audio(audio.subarray(i, i + 3_200));
    call.events.closed('remote_hangup');
    expect((await h.console.waitForEnd()).outcome).toBe('completed');
    expect(await h.recordings.waitForComplete()).toEqual({ note: null });
    expect(h.recordings.parts.map((p) => [p.index, p.bytes.length])).toEqual([
      [0, RECORDING_PART_BYTES],
      [1, RECORDING_PART_BYTES],
      [2, 1000],
    ]);
    expect(h.recordings.bytes().equals(audio)).toBe(true);
    expect(new Set(h.recordings.tokens)).toEqual(new Set([RECORDING_TOKEN]));
    expect(h.recordings.urls.every((u) => u.startsWith(`${RECORDING_URL}/`))).toBe(true);
    // The event line carries no audio and not the handle; the handle never goes with the event token.
    expect(h.console.raw.join('\n')).not.toContain(RECORDING_TOKEN);
    expect(h.console.raw.every((b) => b.length < 4_000)).toBe(true);
    expect(h.recordings.tokens).not.toContain(TOKEN);
    expect(call.recordingActs).toEqual(['start', 'stop']);
  });

  it('nothing is recorded without a recording handle', async () => {
    const call = await answered({ record: true }, { recording: null });
    await tick(30);
    expect(call.recordingActs).toEqual([]);
    expect(call.said).toEqual([]);
    expect(h.logger.lines.join('\n')).toContain('recording_no_handle');
  });

  it('stops at the transfer point of a Join: the owner is never recorded', async () => {
    const call = await answered({ record: true });
    await until(() => call.recordingStarted);
    call.audio(pcm(2000));
    expect((await h.post('/calls/call-1/join', { number: '+15555550199' })).status).toBe(200);
    await until(() => call.left);
    expect(call.recordingActs).toEqual(['start', 'stop']);
    // The owner and the other party talk after the agent left: nothing of it reaches the recording.
    call.audio(pcm(RECORDING_PART_BYTES * 2, 9));
    expect(await h.recordings.waitForComplete()).toEqual({ note: 'joined' });
    call.events.closed('remote_hangup');
    expect((await h.console.waitForEnd()).outcome).toBe('transferred');
    expect(call.recordingActs).toEqual(['start', 'stop']);
    expect(h.recordings.bytes().length).toBe(2000);
  });

  it('a listener changes nothing in the recording; at the transfer point both the listeners and the recording stop', async () => {
    const call = await answered({ record: true });
    await until(() => call.recordingStarted);
    call.audio(pcm(1200, 3));
    expect((await h.post('/calls/call-1/listen', {})).status).toBe(200);
    expect(call.listeners).toHaveLength(1);
    expect(call.recordingActs).toEqual(['start']);
    call.audio(pcm(800, 4));
    expect((await h.post('/calls/call-1/join', { number: '+15555550199' })).status).toBe(200);
    await until(() => call.left);
    expect(call.listeners.every((l) => l.dropped)).toBe(true);
    expect(call.recordingActs).toEqual(['start', 'stop']);
    expect(await h.recordings.waitForComplete()).toEqual({ note: 'joined' });
    expect(h.recordings.bytes().length).toBe(2000);
  });

  it('stops while the owner\'s phone rings, and records again when he does not answer, until the call ends', async () => {
    const call = await answered({ record: true });
    await until(() => call.recordingStarted);
    call.audio(pcm(1000, 1));
    h.media.ownerAnswers = 'no_answer';
    expect((await h.post('/calls/call-1/join', { number: '+15555550199' })).status).toBe(200);
    await until(() => call.recordingActs.length === 2);
    // While the owner's phone rings nothing is recorded.
    call.audio(pcm(500, 2));
    expect((await h.console.waitForEnd()).outcome).toBe('completed');
    expect(call.recordingActs).toEqual(['start', 'stop', 'start', 'stop']);
    expect(await h.recordings.waitForComplete()).toEqual({ note: null });
    expect([...h.recordings.bytes()].includes(2)).toBe(false);
    expect(call.left).toBe(false);
  });
});

describe('a secret typed while recording (E64.11)', () => {
  it('goes to the line as tones only: no part, complete or request of the recording carries it as text, and the read-back turn is scrubbed', async () => {
    const SECRET = '90817243#';
    const call = await answered({ record: true });
    await until(() => call.recordingStarted);
    call.audio(pcm(1000, 5));
    const pending = call.callTool('send_dtmf_secret', { label: 'Account PIN' });
    const ask = await h.console.waitFor((i): i is Extract<typeof i, { kind: 'secret_request' }> => i.kind === 'secret_request');
    expect((await h.post('/calls/call-1/secret', { requestId: ask.requestId, digits: SECRET })).status).toBe(200);
    await pending;
    expect(call.dtmf).toEqual([SECRET]);
    call.events.turn('other', `I have ${SECRET} on file.`);
    call.audio(pcm(1000, 6));
    call.events.closed('remote_hangup');
    await h.console.waitForEnd();
    await h.recordings.waitForComplete();
    // The recording is the line's audio, as the adapter mixed it (tones included, as every frame is kept: run-recordings decision);
    // the worker itself never writes a value into it, nor into a part's request or the completion.
    expect(h.recordings.bytes()).toEqual(Buffer.concat([pcm(1000, 5), pcm(1000, 6)]));
    const sent = [...h.recordings.urls, ...h.recordings.tokens, JSON.stringify(h.recordings.completes), h.recordings.bytes().toString('latin1')].join('\n');
    expect(sent).not.toContain('90817243');
    expect(h.console.raw.join('\n')).not.toContain('90817243');
  });
});

describe('a recorder error never changes the call', () => {
  it('a line that cannot be said: nothing is recorded, the call goes on', async () => {
    h = await startWorker(FAST);
    h.media.failNextSay();
    expect((await h.post('/calls', request({ brief: { record: true } }))).status).toBe(202);
    await until(() => h.media.dials === 1);
    const call = h.media.lastCall;
    call.events.answered();
    expect(await h.recordings.waitForComplete()).toEqual({ note: 'announcement_failed' });
    expect(call.recordingActs).toEqual([]);
    call.events.turn('other', 'Hello?');
    await until(() => h.console.statuses().includes('talking'));
    expect(call.hungUp).toBe(false);
    call.events.closed('remote_hangup');
    expect((await h.console.waitForEnd()).outcome).toBe('completed');
  });

  it('an adapter that cannot record: the call goes on, the recording says why', async () => {
    h = await startWorker(FAST);
    h.media.failNextRecording();
    expect((await h.post('/calls', request({ brief: { record: true } }))).status).toBe(202);
    await until(() => h.media.dials === 1);
    const call = h.media.lastCall;
    call.events.answered();
    expect(await h.recordings.waitForComplete()).toEqual({ note: 'not_available' });
    expect(call.hungUp).toBe(false);
    expect(await call.callTool('send_dtmf', { digits: '1' })).toBe('Pressed.');
    call.events.closed('remote_hangup');
    expect((await h.console.waitForEnd()).outcome).toBe('completed');
  });

  it('uploads that fail: the call ends as it would have, with the same events', async () => {
    const call = await answered({ record: true });
    await until(() => call.recordingStarted);
    h.recordings.partStatus = 500;
    call.audio(pcm(RECORDING_PART_BYTES * 3));
    call.events.turn('other', 'We open at nine.');
    call.events.closed('remote_hangup');
    const ended = await h.console.waitForEnd();
    expect(ended.outcome).toBe('completed');
    expect(ended.error).toBeUndefined();
  });
});

describe('CallRecorder', () => {
  it('stops at the most bytes and says max_length', async () => {
    const store = new FakeRecordingStore();
    const r = new CallRecorder({ url: RECORDING_URL, token: RECORDING_TOKEN }, store.transport, new MemoryLogger(), { partBytes: 100, maxBytes: 250, retryMs: 1 });
    r.write(pcm(400));
    r.write(pcm(400));
    await r.stop(null);
    expect(store.parts.map((p) => p.bytes.length)).toEqual([100, 100, 50]);
    expect(store.completes).toEqual([{ note: 'max_length' }]);
  });

  it('a failed part stops later parts and says upload_failed; stop never rejects', async () => {
    const store = new FakeRecordingStore();
    store.partStatus = 500;
    const r = new CallRecorder({ url: RECORDING_URL, token: RECORDING_TOKEN }, store.transport, new MemoryLogger(), { partBytes: 100, retryMs: 1, attempts: 2 });
    r.write(pcm(300));
    await r.stop(null);
    expect(store.completes).toEqual([{ note: 'upload_failed' }]);
    store.down = true;
    const r2 = new CallRecorder({ url: RECORDING_URL, token: RECORDING_TOKEN }, store.transport, new MemoryLogger(), { partBytes: 100, retryMs: 1, attempts: 2 });
    r2.write(pcm(300));
    await expect(r2.stop(null)).resolves.toBeUndefined();
    r2.write(pcm(300));
  });

  it('a part never splits a sample', async () => {
    const store = new FakeRecordingStore();
    const r = new CallRecorder({ url: RECORDING_URL, token: RECORDING_TOKEN }, store.transport, new MemoryLogger(), { partBytes: 100 });
    r.write(pcm(151));
    await r.stop();
    expect(store.parts.map((p) => p.bytes.length)).toEqual([100, 50]);
  });
});

describe('the announcement in one breath with more speech (#1624)', () => {
  /** A call whose agent streams its words; `say` is the model speaking. */
  async function live(language: 'en' | 'es' = 'en', announceTimeoutMs = 5_000) {
    h = await startWorker({ ...FAST, announceTimeoutMs });
    const listeners = new Set<(t: string) => void>();
    h.media.agentWords = (on) => {
      listeners.add(on);
      return () => void listeners.delete(on);
    };
    let endSpeech!: () => void;
    h.media.speaking = new Promise((r) => (endSpeech = r));
    expect((await h.post('/calls', request({ brief: { record: true, language } }))).status).toBe(202);
    await until(() => h.media.dials === 1);
    const call = h.media.lastCall;
    call.events.answered();
    await until(() => listeners.size === 1);
    return { call, endSpeech, listeners, say: (t: string) => [...listeners].forEach((on) => on(t)) };
  }

  it.each([
    ['en', ['Please note that ', 'this call is being', ' recorded.', ' Hi, I am calling about dinner.']],
    ['es', ['Le informo que esta llamada', ' se está', ' grabando.', ' Hola, soy un asistente.']],
  ] as const)('%s: recording starts once the line was said, while the agent still speaks', async (language, pieces) => {
    const { call, say, listeners } = await live(language);
    say(pieces[0]);
    say(pieces[1]);
    await tick(30);
    expect(call.recordingStarted).toBe(false);
    say(pieces[2]);
    say(pieces[3]);
    await until(() => call.recordingStarted);
    expect(listeners.size).toBe(0);
    // The whole stretch comes as one turn at its end: the line is not repeated in the transcript.
    call.events.turn('agent', pieces.join(''));
    await until(() => agentTurns().length === 2);
    expect(agentTurns()).toEqual([RECORDING_LINE[language], pieces[3].trim()]);
  });

  it('speech that ends without the line starts no recording; the line said later does', async () => {
    const { call, say, endSpeech } = await live();
    say('Hi, I am an AI assistant.');
    endSpeech();
    call.events.turn('agent', 'Hi, I am an AI assistant.');
    await until(() => agentTurns().length === 2);
    await tick(30);
    expect(call.recordingActs).toEqual([]);
    say(' Please note that this call is being recorded.');
    await until(() => call.recordingStarted);
  });

  it('never said within the limit: nothing is recorded, and the recording says why', async () => {
    const { call, say, listeners } = await live('en', 60);
    say('Hi, how are you?');
    expect(await h.recordings.waitForComplete()).toEqual({ note: 'announcement_failed' });
    expect(call.recordingActs).toEqual([]);
    expect(listeners.size).toBe(0);
    expect(call.hungUp).toBe(false);
  });

  it('a model that sends no words is taken at the end of its speech', async () => {
    const { call, endSpeech } = await live();
    await tick(30);
    expect(call.recordingActs).toEqual([]);
    endSpeech();
    await until(() => call.recordingStarted);
  });
});
