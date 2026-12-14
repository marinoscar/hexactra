// The worker's behaviours on a call (E64.9, #1512): the in-call tools, hold, voicemail, Join, recording, the end of a call.
import { TOOL_ANSWERS } from '../src/call';
import { soundsLikeHold, soundsLikeVoicemail } from '../src/detect';
import { VOICEMAIL_REPLY } from '../src/lines';
import { cleanFields } from '../src/log';
import { request, startWorker, tick, until, type Harness } from './support';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function placed(over: Record<string, unknown> = {}) {
  h = await startWorker();
  expect((await h.post('/calls', request({ brief: over }))).status).toBe(202);
  await until(() => h.media.dials === 1);
  return h.media.lastCall;
}

async function answered(over: Record<string, unknown> = {}) {
  const call = await placed(over);
  call.events.answered();
  await until(() => h.console.statuses().includes('answered'));
  return call;
}

describe('the in-call tools', () => {
  it('send_dtmf presses 0-9 * # only, at most 32', async () => {
    const call = await answered();
    expect(await call.callTool('send_dtmf', { digits: '1#' })).toBe(TOOL_ANSWERS.pressed);
    for (const digits of ['12a', '', '1'.repeat(33), 5]) expect(await call.callTool('send_dtmf', { digits })).toBe(TOOL_ANSWERS.badDigits);
    expect(call.dtmf).toEqual(['1#']);
  });

  it('a tool outside the fixed list is refused', async () => {
    const call = await answered();
    expect(await call.callTool('dial', { number: '+15555550777' })).toBe(TOOL_ANSWERS.refused);
    expect(await call.callTool('web_fetch', { url: 'https://example.test' })).toBe(TOOL_ANSWERS.refused);
    expect(h.media.dials).toBe(1);
  });

  it('report sends a fact to the console; a malformed key is refused', async () => {
    const call = await answered();
    expect(await call.callTool('report', { key: 'confirmation_number', value: 'AB123' })).toBe(TOOL_ANSWERS.recorded);
    expect(await call.callTool('report', { key: 'Bad Key', value: 'x' })).toBe(TOOL_ANSWERS.refused);
    await until(() => h.console.items().some((i) => i.kind === 'report'));
    expect(h.console.items().filter((i) => i.kind === 'report')).toEqual([{ kind: 'report', key: 'confirmation_number', value: 'AB123' }]);
  });

  it('transfer_to_owner asks the console; with call_back or no transfer number it is not available', async () => {
    let call = await answered();
    expect(await call.callTool('transfer_to_owner', { reason: 'They ask for a date.' })).toBe(TOOL_ANSWERS.transferAsked);
    await until(() => h.console.items().some((i) => i.kind === 'transfer_request'));
    expect(h.console.items().find((i) => i.kind === 'transfer_request')).toEqual({ kind: 'transfer_request', reason: 'They ask for a date.' });
    await h.close();
    call = await answered({ onOutOfBrief: 'call_back' });
    expect(await call.callTool('transfer_to_owner', { reason: 'x' })).toBe(TOOL_ANSWERS.transferUnavailable);
    await h.close();
    call = await answered({ transferNumber: null });
    expect(await call.callTool('transfer_to_owner', { reason: 'x' })).toBe(TOOL_ANSWERS.transferUnavailable);
  });

  it('end_call ends the call with the model\'s outcome, and hangs up', async () => {
    const call = await answered();
    expect(await call.callTool('end_call', { outcome: 'completed' })).toBe(TOOL_ANSWERS.ending);
    expect((await h.console.waitForEnd()).outcome).toBe('completed');
    expect(call.hungUp).toBe(true);
    expect(await call.callTool('send_dtmf', { digits: '1' })).toBe(TOOL_ANSWERS.ending);
  });
});

describe('hold', () => {
  it('on hold the model is idle and `on_hold` is reported; the hold ends when someone speaks again', async () => {
    const call = await answered();
    call.events.turn('other', 'All of our representatives are busy. Please hold.');
    await until(() => h.console.statuses().includes('on_hold'));
    expect(call.idle).toEqual([true]);
    call.events.turn('other', 'Hi, thanks for holding.');
    await until(() => call.idle.length === 2);
    expect(call.idle).toEqual([true, false]);
    await until(() => h.console.statuses().slice(-1)[0] === 'talking');
  });

  it('the adapter\'s own hold signal works the same', async () => {
    const call = await answered();
    call.events.hold(true);
    await until(() => h.console.statuses().includes('on_hold'));
    expect(call.idle).toEqual([true]);
  });

  it('knows hold and voicemail phrases in English and Spanish', () => {
    expect(soundsLikeHold('Your call is important to us')).toBe(true);
    expect(soundsLikeHold('Por favor, espere en la línea')).toBe(true);
    expect(soundsLikeHold('We open at nine')).toBe(false);
    expect(soundsLikeVoicemail('Please leave a message after the tone')).toBe(true);
    expect(soundsLikeVoicemail('Deje su mensaje después del tono')).toBe(true);
    expect(soundsLikeVoicemail('Hello, this is Pat')).toBe(false);
  });
});

describe('voicemail', () => {
  it('`hang_up`: says nothing and ends `voicemail`', async () => {
    const call = await answered({ voicemail: 'hang_up' });
    call.events.turn('other', 'The person you are calling is not available. Please leave a message after the tone.');
    expect((await h.console.waitForEnd()).outcome).toBe('voicemail');
    expect(call.replies).toEqual([]);
    expect(call.said).toEqual([]);
    expect(h.console.statuses()).toContain('voicemail');
  });

  it('`leave_message`: one short message, then `voicemail`', async () => {
    const call = await answered({ voicemail: 'leave_message', language: 'es' });
    call.events.voicemail();
    expect((await h.console.waitForEnd()).outcome).toBe('voicemail');
    expect(call.replies).toEqual([VOICEMAIL_REPLY.es]);
  });
});

describe('Join', () => {
  it('takes only the brief\'s transfer number; after it, no transcript; the end is `transferred`', async () => {
    const call = await answered();
    expect((await h.post('/calls/call-1/join', { number: '+15555550777' })).status).toBe(409);
    expect((await h.post('/calls/call-1/join', { number: '+15555550199' })).status).toBe(200);
    expect(call.transfers).toEqual(['+15555550199']);
    expect(h.console.statuses()).toContain('transferring');
    call.events.turn('other', 'Hi, this is the owner speaking with you now.');
    call.events.closed('remote_hangup');
    expect((await h.console.waitForEnd()).outcome).toBe('transferred');
    expect(h.console.events().some((e) => e.type === 'turn')).toBe(false);
  });

  it('before the answer it waits for it', async () => {
    const call = await placed();
    expect((await h.post('/calls/call-1/join', { number: '+15555550199' })).status).toBe(200);
    expect(call.transfers).toEqual([]);
    call.events.answered();
    await until(() => call.transfers.length === 1);
  });

  it('a failed transfer leaves the call with the agent', async () => {
    const call = await answered();
    h.media.failNextTransfer();
    expect((await h.post('/calls/call-1/join', { number: '+15555550199' })).status).toBe(409);
    await until(() => h.console.statuses().slice(-1)[0] === 'talking');
    expect(call.idle).toEqual([]);
  });
});

describe('recording', () => {
  it('is off unless the brief says `record` (the rest is in recording.spec.ts)', async () => {
    let call = await answered({ record: false });
    await tick(20);
    expect(call.recordingStarted).toBe(false);
    await h.close();
    call = await answered({ record: true });
    await until(() => call.recordingStarted);
  });
});

describe('the end of a call', () => {
  it('the other party hanging up ends `completed`; before the answer `no_answer`', async () => {
    let call = await answered();
    call.events.closed('remote_hangup');
    expect((await h.console.waitForEnd()).outcome).toBe('completed');
    await h.close();
    call = await placed();
    call.events.closed('remote_hangup');
    expect((await h.console.waitForEnd()).outcome).toBe('no_answer');
  });

  it('nothing follows `ended`, and answered is reported once', async () => {
    const call = await answered();
    call.events.answered();
    call.events.closed('remote_hangup');
    await h.console.waitForEnd();
    call.events.turn('other', 'After the end.');
    call.events.usage(30, 0.1);
    await tick(30);
    const events = h.console.events();
    expect(events[events.length - 1]!.type).toBe('ended');
    expect(h.console.statuses().filter((s) => s === 'answered')).toHaveLength(1);
  });

  it('a turn is capped at 2000 characters', async () => {
    const call = await answered();
    call.events.turn('other', 'x'.repeat(5000));
    await until(() => h.console.events().some((e) => e.type === 'turn'));
    const turn = h.console.events().find((e) => e.type === 'turn');
    expect(turn && turn.type === 'turn' && turn.text.length).toBe(2000);
  });
});

describe('the log', () => {
  it('keeps numbers, booleans and closed tokens only', () => {
    expect(cleanFields({ n: 1, ok: true, code: 'busy', text: 'Hello there', number: '+15555550123', Bad: 1, nan: Number.NaN })).toEqual({ n: 1, ok: true, code: 'busy' });
  });
});
