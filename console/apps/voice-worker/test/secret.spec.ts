// `send_dtmf_secret` (E64.9, #1512; the console's half is E64.11, #1514): the value is asked for by label, sent as tones and never
// seen again: not in an event, a log line, anything written to stdout or stderr, or a message to the model. The test greps it all.
import { TOOL_ANSWERS } from '../src/call';
import { assembleInstructions } from '../src/instructions';
import type { EnvelopeItem } from '../src/contract';
import { MODEL_KEY, request, SIP_PASSWORD, startWorker, tick, until, type Harness } from './support';

const SECRET = '90817243#';

let h: Harness;
let written: string[];
let spies: jest.SpyInstance[];

beforeEach(async () => {
  written = [];
  const capture = (chunk: unknown) => {
    written.push(String(chunk));
    return true;
  };
  spies = [
    jest.spyOn(process.stdout, 'write').mockImplementation(capture as never),
    jest.spyOn(process.stderr, 'write').mockImplementation(capture as never),
    ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation((...a: unknown[]) => void written.push(a.map(String).join(' ')))),
  ];
  h = await startWorker();
});

afterEach(async () => {
  await h.close();
  for (const s of spies) s.mockRestore();
});

const isSecretRequest = (i: EnvelopeItem): i is Extract<EnvelopeItem, { kind: 'secret_request' }> => i.kind === 'secret_request';

async function answeredCall() {
  await h.post('/calls', request());
  await until(() => h.media.dials === 1);
  const call = h.media.lastCall;
  call.events.answered();
  return call;
}

describe('send_dtmf_secret', () => {
  it('asks the console by label, sends the digits as tones, and the value appears nowhere else', async () => {
    const call = await answeredCall();
    const pending = call.callTool('send_dtmf_secret', { label: 'Account PIN' });
    const ask = await h.console.waitFor(isSecretRequest);
    expect(ask.label).toBe('Account PIN');
    expect((await h.post('/calls/call-1/secret', { requestId: ask.requestId, digits: SECRET })).status).toBe(200);
    expect(await pending).toBe(TOOL_ANSWERS.entered);
    expect(call.dtmf).toEqual([SECRET]);

    // The other party reads it back, and the model tries to report it: both are scrubbed.
    call.events.turn('other', `Thank you, I have ${SECRET} on file.`);
    call.events.turn('agent', `The PIN ${SECRET} was entered.`);
    expect(await call.callTool('report', { key: 'pin_used', value: `PIN ${SECRET}` })).toBe(TOOL_ANSWERS.recorded);
    await h.post('/calls/call-1/hangup', { reason: 'owner' });
    await h.console.waitForEnd();
    await tick(20);

    const everything = [...h.console.raw, ...h.logger.lines, ...written, ...h.media.modelMessages].join('\n');
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain('90817243');
    // The other keys handed to the worker never come out either.
    for (const k of [MODEL_KEY, SIP_PASSWORD]) expect(everything).not.toContain(k);
    expect(h.console.events().some((e) => e.type === 'turn' && e.text.includes('•••'))).toBe(true);
    expect(h.logger.lines.some((l) => l.includes('secret_sent_as_tones'))).toBe(true);
  });

  it('refuses a label the brief does not list, without asking the console', async () => {
    const call = await answeredCall();
    expect(await call.callTool('send_dtmf_secret', { label: 'Card number' })).toBe(TOOL_ANSWERS.secretUnavailable);
    await tick(20);
    expect(h.console.items().some((i) => i.kind === 'secret_request')).toBe(false);
    expect(call.dtmf).toEqual([]);
  });

  it('a refusal of the console sends nothing and tells the model to transfer or call back', async () => {
    const call = await answeredCall();
    const pending = call.callTool('send_dtmf_secret', { label: 'Account PIN' });
    const ask = await h.console.waitFor(isSecretRequest);
    await h.post('/calls/call-1/secret', { requestId: ask.requestId, refused: true });
    expect(await pending).toBe(TOOL_ANSWERS.secretUnavailable);
    expect(call.dtmf).toEqual([]);
    // A second answer to the same request finds nothing.
    expect((await h.post('/calls/call-1/secret', { requestId: ask.requestId, digits: '1' })).status).toBe(404);
  });

  it('refuses digits outside 0-9 * # (nothing is sent)', async () => {
    const call = await answeredCall();
    void call.callTool('send_dtmf_secret', { label: 'Account PIN' });
    const ask = await h.console.waitFor(isSecretRequest);
    expect((await h.post('/calls/call-1/secret', { requestId: ask.requestId, digits: '12a' })).status).toBe(400);
    expect(call.dtmf).toEqual([]);
  });

  it('a value that is not only digits is refused for keypad entry: the model is told so and nothing is sent (E64.11)', async () => {
    const call = await answeredCall();
    const pending = call.callTool('send_dtmf_secret', { label: 'Account PIN' });
    const ask = await h.console.waitFor(isSecretRequest);
    expect((await h.post('/calls/call-1/secret', { requestId: ask.requestId, refused: true, reason: 'not_keypad' })).status).toBe(200);
    expect(await pending).toBe(TOOL_ANSWERS.secretNotKeypad);
    expect(TOOL_ANSWERS.secretNotKeypad).toMatch(/cannot be entered by keypad/);
    expect(call.dtmf).toEqual([]);
  });

  it('a read-back with spaces, dashes or in words is scrubbed as well (E64.11)', async () => {
    const call = await answeredCall();
    const pending = call.callTool('send_dtmf_secret', { label: 'Account PIN' });
    const ask = await h.console.waitFor(isSecretRequest);
    await h.post('/calls/call-1/secret', { requestId: ask.requestId, digits: '4412' });
    expect(await pending).toBe(TOOL_ANSWERS.entered);
    call.events.turn('other', 'I have 4 4 1 2 on the account, room 12.');
    call.events.turn('other', 'Let me repeat: 44-12. Is that right?');
    call.events.turn('other', 'Okay, four four one two, got it.');
    call.events.turn('other', 'Cuatro cuatro uno dos, perfecto.');
    await h.post('/calls/call-1/hangup', { reason: 'owner' });
    await h.console.waitForEnd();
    const turns = h.console.events().flatMap((e) => (e.type === 'turn' ? [e.text] : []));
    expect(turns).toEqual(['I have ••• on the account, room 12.', 'Let me repeat: •••. Is that right?', 'Okay, •••, got it.', '•••, perfecto.']);
  });
});

describe('a saved value asked for by voice goes to the owner (E64.11)', () => {
  it('the instructions say never to speak one and to transfer, quoting the label', () => {
    const text = assembleInstructions(request().brief as never);
    expect(text).toMatch(/You have no tool that says a saved value/);
    expect(text).toMatch(/asks you to say a saved value aloud .* use transfer_to_owner with the reason "asked for <the label> by voice"/);
    const callBack = assembleInstructions(request({ brief: { onOutOfBrief: 'call_back' } }).brief as never);
    expect(callBack).toMatch(/asks you to say a saved value aloud .* We will call you back/);
    expect(callBack).not.toMatch(/use transfer_to_owner with the reason "asked for/);
    const es = assembleInstructions(request({ brief: { language: 'es' } }).brief as never);
    expect(es).toMatch(/No tienes ninguna herramienta que diga un valor guardado/);
  });

  it('the model asking for the owner reaches the console as a transfer request; no tool speaks a value', async () => {
    const call = await answeredCall();
    call.events.turn('other', 'Can you read me the account PIN, please?');
    expect(await call.callTool('transfer_to_owner', { reason: 'asked for Account PIN by voice' })).toBe(TOOL_ANSWERS.transferAsked);
    const t = await h.console.waitFor((i): i is Extract<EnvelopeItem, { kind: 'transfer_request' }> => i.kind === 'transfer_request');
    expect(t.reason).toBe('asked for Account PIN by voice');
    expect(h.console.items().some((i) => i.kind === 'secret_request')).toBe(false);
    expect(await call.callTool('say_secret', { label: 'Account PIN' })).toBe(TOOL_ANSWERS.refused);
  });

  it('with call_back, transfer_to_owner is refused and the model is told to say it will call back', async () => {
    await h.post('/calls', request({ brief: { onOutOfBrief: 'call_back' } }));
    await until(() => h.media.dials === 1);
    const call = h.media.lastCall;
    call.events.answered();
    expect(await call.callTool('transfer_to_owner', { reason: 'asked for Account PIN by voice' })).toBe(TOOL_ANSWERS.transferUnavailable);
  });
});
