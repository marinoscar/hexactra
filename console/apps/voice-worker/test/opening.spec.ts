// The start of a call (#1628): the other party speaks first. The agent's replies are held from the answer until their greeting has
// ended and the line stayed quiet for a moment; when nobody speaks, the worker asks the model for its introduction once.
import { DEFAULT_TIMINGS, type CallTimings } from '../src/call';
import { VOICE_LANGUAGES } from '../src/contract';
import { OPENING_REPLY, VOICEMAIL_REPLY } from '../src/lines';
import { request, startWorker, tick, until, type Harness } from './support';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const FAST: Partial<CallTimings> = { openingSettleMs: 60, openingSilenceMs: 200, openingMaxMs: 300 };

async function answered(timings: Partial<CallTimings> = FAST, brief: Record<string, unknown> = {}) {
  h = await startWorker(timings);
  expect((await h.post('/calls', request({ brief }))).status).toBe(202);
  await until(() => h.media.dials === 1);
  const call = h.media.lastCall;
  call.events.answered();
  await until(() => h.console.statuses().includes('answered'));
  return call;
}

const released = () =>
  h.logger.lines
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => Object.values(l).includes('opening_released'))
    .map((l) => l.how);

describe('the start of a call (#1628)', () => {
  it('the defaults: 700 ms of quiet after the greeting, 3 s of silence, 6 s of speech', () => {
    expect(DEFAULT_TIMINGS).toMatchObject({ openingSettleMs: 700, openingSilenceMs: 3_000, openingMaxMs: 6_000 });
  });

  it('replies are held from the answer, and released once the greeting ended and the line stayed quiet', async () => {
    const call = await answered();
    expect(call.held).toEqual([true]);
    call.events.speaking(true);
    await tick(120);
    // Still talking: longer than the quiet that releases, and nothing is released.
    expect(call.held).toEqual([true]);
    call.events.speaking(false);
    await tick(20);
    expect(call.held).toEqual([true]);
    await until(() => call.held.length === 2);
    expect(call.held).toEqual([true, false]);
    expect(released()).toEqual(['greeted']);
    // They spoke: the worker asks for no introduction, the model answers the greeting itself.
    await tick(260);
    expect(call.replies).toEqual([]);
    expect(call.idle).toEqual([]);
  });

  it('a pause inside the greeting does not release: the quiet is counted from the last word', async () => {
    const call = await answered({ ...FAST, openingSettleMs: 120 });
    call.events.speaking(true);
    call.events.speaking(false);
    await tick(50);
    call.events.speaking(true);
    await tick(100);
    expect(call.held).toEqual([true]);
    call.events.speaking(false);
    await until(() => call.held.length === 2);
    expect(released()).toEqual(['greeted']);
  });

  it('speech that goes on (a recorded greeting) releases the hold, and no introduction is asked for', async () => {
    const call = await answered();
    call.events.speaking(true);
    await until(() => call.held.length === 2);
    expect(released()).toEqual(['long_speech']);
    await tick(260);
    expect(call.replies).toEqual([]);
  });

  it("the other party's first transcript releases the hold when no speech signal came", async () => {
    const call = await answered();
    call.events.turn('other', 'Hello?');
    expect(call.held).toEqual([true, false]);
    expect(released()).toEqual(['transcript']);
    await tick(260);
    expect(call.replies).toEqual([]);
  });

  it.each(VOICE_LANGUAGES)('%s: nobody speaks, so the worker asks for the introduction once', async (language) => {
    const call = await answered(FAST, { language });
    await until(() => call.replies.length === 1);
    expect(call.replies).toEqual([OPENING_REPLY[language]]);
    expect(call.held).toEqual([true, false]);
    expect(released()).toEqual(['silence']);
    await tick(260);
    expect(call.replies).toHaveLength(1);
    expect(call.said).toEqual([]);
  });

  it('a voicemail, a menu or a hold in the first seconds gets no introduction', async () => {
    let call = await answered(FAST, { voicemail: 'leave_message' });
    call.events.voicemail();
    await h.console.waitForEnd();
    expect(call.replies).toEqual([VOICEMAIL_REPLY.en]);
    expect(call.held).toEqual([true, false]);
    await h.close();

    call = await answered();
    call.events.menu();
    await tick(260);
    expect(call.replies).toEqual([]);
    expect(call.held).toEqual([true, false]);
    await h.close();

    call = await answered();
    call.events.hold(true);
    await tick(260);
    expect(call.replies).toEqual([]);
    // The two holds are separate: the start of the call is released, the phone hold stays.
    expect(call.held).toEqual([true, false]);
    expect(call.idle).toEqual([true]);
  });

  it('a Join at the start releases the hold before the transfer line is said', async () => {
    const call = await answered({ ...FAST, openingSilenceMs: 5_000 });
    expect((await h.post('/calls/call-1/join', { number: '+15555550199' })).status).toBe(200);
    await until(() => call.said.length === 1);
    expect(call.held).toEqual([true, false]);
    expect(call.replies).toEqual([]);
  });

  it('the end of the call releases the hold, and nothing is asked afterwards', async () => {
    const call = await answered();
    expect((await h.post('/calls/call-1/hangup', { reason: 'stopped' })).status).toBe(200);
    await h.console.waitForEnd();
    expect(call.held).toEqual([true, false]);
    await tick(260);
    expect(call.replies).toEqual([]);
  });

  it('the introduction asked for carries no fact, no name and no saved value', () => {
    for (const language of VOICE_LANGUAGES) expect(OPENING_REPLY[language]).not.toMatch(/\{|Pat|PIN/);
  });
});
