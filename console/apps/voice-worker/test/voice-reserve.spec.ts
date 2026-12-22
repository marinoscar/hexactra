// The agent's voice does not break up (#1622): the reserve in front of the live model's audio, and the recorder's patience.
import { ReadableStream } from 'node:stream/web';

import { AudioFrame, AudioMixer } from '@livekit/rtc-node';

import { CALL_AUDIO } from '../src/contract';
import { ensureAgentsLogger, RECORD_LATE_MS, SteadyVoiceModel } from '../src/livekit/livekit-media';
import { RESERVE_MAX_MS, RESERVE_START_MS, VoiceReserve, withReserve } from '../src/livekit/voice-reserve';

interface Piece {
  n: number;
  loud: boolean;
}
const MS = 20;

/** Plays pieces of 20 ms that arrive at `arrivals` (ms) through a reserve; returns the holes a listener hears inside the speech. */
function play(arrivals: number[], quiet: (n: number) => boolean = () => false) {
  jest.useFakeTimers({ now: 0 });
  try {
    const out: number[] = [];
    const holes: number[] = [];
    let playedOutAt = 0;
    const reserve = new VoiceReserve<Piece>({
      durationMs: () => MS,
      speaking: (p) => p.loud,
      now: () => Date.now(),
      emit: (p) => {
        out.push(p.n);
        if (playedOutAt && Date.now() > playedOutAt) holes.push(Date.now() - playedOutAt);
        playedOutAt = Math.max(playedOutAt, Date.now()) + MS;
      },
    });
    arrivals.forEach((at, n) => {
      jest.advanceTimersByTime(at - Date.now());
      reserve.push({ n, loud: !quiet(n) });
    });
    jest.advanceTimersByTime(5_000);
    return { out, holes, stats: reserve.stats };
  } finally {
    jest.useRealTimers();
  }
}

/** Real-time arrivals with extra delay from piece `n` on. */
const steady = (count: number, late: Record<number, number> = {}) => {
  let shift = 0;
  let last = 0;
  return Array.from({ length: count }, (_, n) => {
    shift = late[n] ?? shift;
    return (last = Math.max(last, n * MS + shift));
  });
};

describe('the voice reserve (#1622)', () => {
  it('pieces up to 200 ms late cause no hole', () => {
    const r = play(steady(150, { 40: 60, 45: 0, 80: 200, 95: 0, 120: 150 }));
    expect(r.holes).toEqual([]);
    expect(r.stats).toEqual({ dry: 0, lateMs: 0, worstMs: 0 });
  });

  it('three delays in one second (the owner\'s call) make one pause, not three cuts in a word', () => {
    const late = { 40: 280, 42: 540, 48: 610 };
    const r = play(steady(150, late));
    expect(r.holes).toHaveLength(1);
    expect(r.stats.dry).toBe(1);
    expect(r.stats.worstMs).toBeGreaterThan(0);
  });

  it('nothing is lost, repeated or reordered, also when it runs dry and in the pauses between two stretches', () => {
    const r = play(steady(200, { 30: 300, 90: 700 }), (n) => n >= 60 && n < 80);
    expect(r.out).toEqual(Array.from({ length: 200 }, (_, n) => n));
  });

  it('a word shorter than the reserve is still said', () => {
    expect(play(steady(3)).out).toEqual([0, 1, 2]);
  });

  it('a new stretch of speech after silence is not counted as running dry', () => {
    const at = [...steady(40), ...steady(40).map((t) => t + 5_000)];
    const r = play(at, (n) => n >= 35 && n < 40);
    expect(r.stats.dry).toBe(0);
  });

  it('the reserve stays below the 800 ms after which LiveKit closes a stretch', () => {
    expect(RESERVE_START_MS).toBeLessThan(RESERVE_MAX_MS);
    expect(RESERVE_MAX_MS).toBeLessThan(800 / 1.5);
  });

  it('the stream form passes everything on, ends with the source and carries its error', async () => {
    const o = { durationMs: () => MS, speaking: (p: Piece) => p.loud };
    const pieces = Array.from({ length: 30 }, (_, n) => ({ n, loud: true }));
    const { stream } = withReserve(ReadableStream.from(pieces) as ReadableStream<Piece>, o);
    const got: number[] = [];
    for await (const p of stream) got.push(p.n);
    expect(got).toEqual(pieces.map((p) => p.n));

    const broken = withReserve(new ReadableStream<Piece>({ start: (c) => c.error(new Error('gone')) }), o);
    await expect(broken.stream.getReader().read()).rejects.toThrow('gone');
  });
});

describe('the recorder waits for a late track (#1622)', () => {
  async function record(streamTimeoutMs: number): Promise<number> {
    const { sampleRate, channels } = CALL_AUDIO;
    const block = sampleRate / 10;
    // 100 ms blocks; the third is 250 ms late. Every sample is voice.
    async function* track() {
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, i === 2 ? 250 : 20));
        // Half blocks, so a timeout would pad a block that is half full.
        for (const half of [0, 1]) {
          if (half && i === 1) await new Promise((r) => setTimeout(r, 250));
          yield new AudioFrame(new Int16Array(block / 2).fill(1000), sampleRate, channels, block / 2);
        }
      }
    }
    const mixer = new AudioMixer(sampleRate, channels, { blocksize: block, streamTimeoutMs });
    mixer.addStream(track());
    let silent = 0;
    for await (const f of mixer) silent += f.data.filter((v) => v === 0).length;
    return silent;
  }

  it('a track up to 300 ms late leaves no silence in the recording; the library\'s 100 ms did', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(RECORD_LATE_MS).toBeGreaterThanOrEqual(300);
      expect(await record(RECORD_LATE_MS)).toBe(0);
      expect(await record(100)).toBeGreaterThan(0);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('the live voice model with the reserve (#1622)', () => {
  it("the plugin's own session hands its voice over through the reserve, complete and in order", async () => {
    ensureAgentsLogger();
    // Nothing listens on this address: the audio is given to the session as its socket would.
    const model = new SteadyVoiceModel({ apiKey: 'test-key', baseURL: 'http://127.0.0.1:9/v1' });
    const session = model.session();
    session.on('error', () => undefined);
    const reader = session.audioStream.getReader();
    const delta = (level: number) => Buffer.from(new Int16Array(480).fill(level).buffer).toString('base64');
    const feed = session as unknown as { handleEvent(e: unknown): void };
    const started = Date.now();
    for (let n = 0; n < 30; n++) feed.handleEvent({ type: 'session.output_audio.delta', delta: delta(5000 + n) });
    const got: number[] = [];
    while (got.length < 30) got.push((await reader.read()).value!.frame.data[0]!);
    expect(got).toEqual(Array.from({ length: 30 }, (_, n) => 5000 + n));
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(model.pacing.dry).toBe(0);
    // The agent's words reach a listener as they are streamed, until it stops listening (#1624).
    const heard: string[] = [];
    const stop = model.words((t) => heard.push(t));
    feed.handleEvent({ type: 'session.output_transcript.delta', delta: 'Please note', start_ms: 0, end_ms: 400 });
    stop();
    feed.handleEvent({ type: 'session.output_transcript.delta', delta: ' that', start_ms: 400, end_ms: 500 });
    expect(heard).toEqual(['Please note']);
    // One late piece past the reserve is seen by the counts the worker logs.
    await new Promise((r) => setTimeout(r, 750));
    feed.handleEvent({ type: 'session.output_audio.delta', delta: delta(6000) });
    expect((await reader.read()).value!.frame.data[0]).toBe(6000);
    expect(model.pacing.dry).toBe(1);
    await session.close();
  });
});
