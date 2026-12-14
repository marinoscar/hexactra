// Test helpers: an in-process worker on a loopback port with the fake media and the fake console, and a signed client.
import type { AddressInfo } from 'node:net';

import type { CallTimings } from '../src/call';
import type { StartCallRequest } from '../src/contract';
import { signature, SIGNATURE_HEADER, TIME_HEADER } from '../src/signing';
import { createVoiceWorker, FakeConsole, FakeMedia, FakeRecordingStore, MemoryLogger, type VoiceWorker } from '../src/testing';

export const KEY = 'worker-key-invented-0123456789';
export const MODEL_KEY = 'model-key-invented-abcdef0123';
export const SIP_PASSWORD = 'sip-password-invented-987';
export const TOKEN = 'per-call-token-invented-0123456789abcdef';
export const RECORDING_TOKEN = 'recording-handle-invented-0123456789abcdef';
export const RECORDING_URL = 'http://console.example.test/api/internal/voice-calls/v1/recording';

export function request(over: { brief?: Partial<StartCallRequest['brief']>; callId?: string; recording?: null } = {}): Record<string, unknown> {
  return {
    callId: over.callId ?? 'call-1',
    brief: {
      to: '+15555550123',
      language: 'en',
      goal: 'Ask for the opening hours.',
      facts: { name: 'Pat' },
      instructions: 'Be brief and polite.',
      limits: { maxMinutes: 30, maxHoldMinutes: 20 },
      transferNumber: '+15555550199',
      record: false,
      voicemail: 'hang_up',
      onOutOfBrief: 'transfer',
      secretLabels: ['Account PIN'],
      openingLine: null,
      ...over.brief,
    },
    telephony: { provider: 'telnyx', trunkAddress: 'sip.example.test', callerNumber: '+15555550100', region: null, auth: { kind: 'sip_login', username: 'user', password: SIP_PASSWORD } },
    model: {
      provider: 'openai',
      kind: 'speech_to_speech',
      model: 'invented-live-model',
      voice: null,
      language: over.brief?.language ?? 'en',
      tools: ['send_dtmf', 'send_dtmf_secret', 'transfer_to_owner', 'end_call', 'report'].map((name) => ({ name, description: `The ${name} tool.`, parameters: { type: 'object' } })),
      apiKey: MODEL_KEY,
    },
    console: { eventsUrl: 'http://console.example.test/api/internal/voice-calls/v1/call-1/events', token: TOKEN, ...(over.brief?.record && over.recording !== null ? { recording: { url: RECORDING_URL, token: RECORDING_TOKEN } } : {}) },
  };
}

export interface Harness {
  worker: VoiceWorker;
  media: FakeMedia;
  console: FakeConsole;
  recordings: FakeRecordingStore;
  logger: MemoryLogger;
  base: string;
  post(path: string, body: unknown, opts?: { key?: string; time?: number }): Promise<{ status: number; body: Record<string, unknown> }>;
  get(path: string, signed?: boolean): Promise<{ status: number; body: Record<string, unknown> }>;
  close(): Promise<void>;
}

export async function startWorker(timings: Partial<CallTimings> = {}, extra: { maxCalls?: number } = {}): Promise<Harness> {
  const media = new FakeMedia();
  const fake = new FakeConsole();
  const logger = new MemoryLogger();
  const recordings = new FakeRecordingStore();
  const worker = createVoiceWorker({ media, key: Buffer.from(KEY), logger, transport: fake.transport, recordingTransport: recordings.transport, timings, maxCalls: extra.maxCalls });
  await new Promise<void>((resolve) => worker.server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(worker.server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body: string, key: string | null, time = Date.now()) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (key !== null) {
      headers[TIME_HEADER] = String(time);
      headers[SIGNATURE_HEADER] = signature(key, String(time), method, path, body);
    }
    const res = await fetch(`${base}${path}`, { method, headers, ...(method === 'GET' ? {} : { body }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return {
    worker,
    media,
    console: fake,
    recordings,
    logger,
    base,
    post: (path, body, opts = {}) => call('POST', path, JSON.stringify(body), opts.key ?? KEY, opts.time),
    get: (path, signed = true) => call('GET', path, '', signed ? KEY : null),
    close: () => worker.close(),
  };
}

export const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

/** Waits until `cond` holds. */
export async function until(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met');
    await tick(5);
  }
}
