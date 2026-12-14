// `send_dtmf_secret` (E64.9, #1512; the console's half is E64.11, #1514): the value is asked for by label, sent as tones and never
// seen again: not in an event, a log line, anything written to stdout or stderr, or a message to the model. The test greps it all.
import { TOOL_ANSWERS } from '../src/call';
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
});
