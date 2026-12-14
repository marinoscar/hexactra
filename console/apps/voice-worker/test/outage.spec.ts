// The console unreachable for 30 seconds during a call (E64.9, #1512): the worker says its closing line and hangs up, then delivers
// the `ended` when the console is back. It never redials. Jest's fake clock runs the real 30-second rule in milliseconds.
import { CallSession } from '../src/call';
import { startCallSchema } from '../src/contract';
import { CLOSING_LINES } from '../src/lines';
import { CONSOLE_UNREACHABLE_MS, FakeConsole, FakeMedia, MemoryLogger } from '../src/testing';
import { request } from './support';

afterEach(() => {
  jest.useRealTimers();
});

async function liveCall() {
  jest.useFakeTimers();
  const media = new FakeMedia();
  const fake = new FakeConsole();
  const call = new CallSession(startCallSchema.parse(request()), media, fake.transport, new MemoryLogger());
  await call.start();
  media.lastCall.events.answered();
  await jest.advanceTimersByTimeAsync(10);
  return { media, fake, call };
}

describe('the console unreachable during a call', () => {
  it('uses 30 seconds', () => {
    expect(CONSOLE_UNREACHABLE_MS).toBe(30_000);
  });

  it('ends the call within 30 seconds with the closing line, and delivers the end once the console is back', async () => {
    const { media, fake, call } = await liveCall();
    fake.down = true;
    media.lastCall.events.turn('other', 'Hello, how can I help?');
    await jest.advanceTimersByTimeAsync(25_000);
    expect(call.isEnded).toBe(false);
    expect(media.lastCall.hungUp).toBe(false);
    await jest.advanceTimersByTimeAsync(5_500);
    expect(call.isEnded).toBe(true);
    expect(media.lastCall.said).toEqual([CLOSING_LINES.en.console_lost]);
    expect(media.lastCall.hungUp).toBe(true);

    fake.down = false;
    await jest.advanceTimersByTimeAsync(5_000);
    expect(fake.ended()).toMatchObject({ outcome: 'failed', error: 'PROVIDER_UNREACHABLE' });
    // Every event arrived once, in order, with no gap; nothing was dialled again.
    const seqs = fake.seqs();
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    expect(fake.events().filter((e) => e.type === 'turn')).toHaveLength(1);
    expect(media.dials).toBe(1);
    await call.abort();
  });

  it('a console that answers pings keeps the call up, however long it is silent otherwise', async () => {
    const { media, fake, call } = await liveCall();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(call.isEnded).toBe(false);
    expect(fake.envelopes.some((e) => 'ping' in e)).toBe(true);
    expect(media.lastCall.hungUp).toBe(false);
    await call.abort();
  });

  it('a short outage is retried and changes nothing', async () => {
    const { media, fake, call } = await liveCall();
    fake.down = true;
    media.lastCall.events.turn('other', 'One moment.');
    await jest.advanceTimersByTimeAsync(10_000);
    fake.down = false;
    await jest.advanceTimersByTimeAsync(30_000);
    expect(call.isEnded).toBe(false);
    expect(fake.events().filter((e) => e.type === 'turn')).toHaveLength(1);
    await call.abort();
  });
});
