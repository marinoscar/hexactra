// The agent hangs up when the call's goal is done (#1610). The first real call ended with the agent's goodbye and an open line: the owner
// had to hang up. The model is told to report and call end_call itself; the worker's safety net hangs up after the agent's goodbye if
// nobody speaks, and the other party speaking cancels it.
import { soundsLikeGoodbye } from '../src/detect';
import { FIXED_RULES } from '../src/instructions';
import { request, startWorker, tick, until, type Harness } from './support';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function answered() {
  h = await startWorker({ goodbyeSilenceMs: 80 });
  expect((await h.post('/calls', request())).status).toBe(202);
  await until(() => h.media.dials === 1);
  const call = h.media.lastCall;
  call.events.answered();
  await until(() => h.console.statuses().includes('answered'));
  return call;
}

describe('hanging up when the goal is done (#1610)', () => {
  it('the fixed rules tell the model to report, say goodbye and call end_call itself, in both languages', () => {
    expect(FIXED_RULES.en.rules.join(' ')).toMatch(/never wait for the other party to hang up.*report.*end_call/i);
    expect(FIXED_RULES.es.rules.join(' ')).toMatch(/nunca esperes a que la otra parte cuelgue.*report.*end_call/i);
  });

  it("after the agent's goodbye and silence, the worker hangs up: completed", async () => {
    const call = await answered();
    call.events.turn('other', 'Cloudy');
    call.events.turn('agent', "Oh, cloudy. Thank you. That's all I needed.");
    expect((await h.console.waitForEnd()).outcome).toBe('completed');
    expect(call.hungUp).toBe(true);
  });

  it('the other party speaking after the goodbye cancels it; a turn without a goodbye starts nothing', async () => {
    const call = await answered();
    call.events.turn('agent', 'Thanks, goodbye.');
    call.events.turn('other', 'Wait, one more thing.');
    call.events.turn('agent', 'Of course, go ahead.');
    await tick(200);
    expect(h.console.ended()).toBeUndefined();
    expect(call.hungUp).toBe(false);
  });

  it('knows goodbyes in English and Spanish, and not a word inside another', () => {
    for (const t of ['Goodbye!', 'Have a great day.', "That's all I needed, thanks.", 'Adiós', 'Que tenga un buen día.', 'Eso es todo, gracias.']) expect(soundsLikeGoodbye(t)).toBe(true);
    for (const t of ['Hello, how can I help?', 'Could you tell me the weather?', 'The byline says cloudy.']) expect(soundsLikeGoodbye(t)).toBe(false);
  });
});

describe('the goodbye is heard to the end (#1622)', () => {
  async function speaking(goodbyeMaxMs = 5_000) {
    h = await startWorker({ goodbyeMaxMs });
    let finish!: () => void;
    h.media.speaking = new Promise((r) => (finish = r));
    expect((await h.post('/calls', request({}))).status).toBe(202);
    await until(() => h.media.dials === 1);
    const call = h.media.lastCall;
    call.events.answered();
    await until(() => h.console.statuses().includes('answered'));
    return { call, finish };
  }
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('end_call hangs up when the agent finished speaking, not before', async () => {
    const { call, finish } = await speaking();
    await call.callTool('end_call', { outcome: 'completed' });
    await pause(60);
    expect(call.hungUp).toBe(false);
    finish();
    expect((await h.console.waitForEnd()).outcome).toBe('completed');
    expect(call.hungUp).toBe(true);
  });

  it('it waits no longer than the limit', async () => {
    const { call } = await speaking(50);
    await call.callTool('end_call', { outcome: 'completed' });
    expect((await h.console.waitForEnd()).outcome).toBe('completed');
    expect(call.hungUp).toBe(true);
  });

  it('Stop during the goodbye hangs up at once', async () => {
    const { call } = await speaking();
    await call.callTool('end_call', { outcome: 'completed' });
    await h.post(`/calls/${call.request.callId}/hangup`, { reason: 'stopped' });
    expect((await h.console.waitForEnd()).outcome).toBe('stopped');
    expect(call.hungUp).toBe(true);
  });

  it('the other party hanging up during the goodbye keeps the outcome the model gave', async () => {
    const { call } = await speaking();
    await call.callTool('end_call', { outcome: 'voicemail' });
    call.events.closed('remote_hangup');
    expect((await h.console.waitForEnd()).outcome).toBe('voicemail');
  });
});
