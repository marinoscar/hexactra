// The phone of a run over the fake providers (E64.10, #1513): the voice settings switched on (the deployment, a valid combination of the
// fake telephony, voice model and call engine, and the owner's Phone switch), fake keys, and the REAL calls writer over the database. No
// network, no phone: the fake engine plays a script (`engine.script(events, end)`).
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import type { RunVoiceDeps } from '../../src/runner/host/deps';
import { SecretBytes } from '../../src/secrets/secrets-provider.port';
import { CallsService } from '../../src/voice/calls/calls.service';
import type { CallEngineProvider } from '../../src/voice/engine/call-engine-provider';
import { LiveCalls } from '../../src/voice/calls/live-calls';
import { FakeCallEngine } from '../../src/voice/testing/fake-call-engine';
import { FakeTelephony } from '../../src/voice/testing/fake-telephony';
import { FakeVoiceModel } from '../../src/voice/testing/fake-voice-model';

/** The owner's own instructions for the phone agent: a spec checks they reach no step, run row or export. */
export const OWNER_PHONE_INSTRUCTIONS = 'Introduce yourself as the assistant of Pat, mention the code word marigold-lantern-41.';

export interface FakeVoice {
  deps: RunVoiceDeps;
  engine: FakeCallEngine;
  /** The owner's Phone switch (on by default). */
  setPhone(on: boolean): void;
  /** The owner's transfer number (Settings → Phone; none by default) and out-of-brief setting (E64.12). */
  setTransfer(number: string | null, onOutOfBrief?: 'transfer' | 'call_back'): void;
  /** The per-minute prices `costPerMinuteOf` answers (E64.25); none by default: a call the engine does not price is then unknown. */
  setPrices(prices: Partial<Record<'telephony' | 'voice_model' | 'engine', number | null>>): void;
}

/** Other providers in place of the fakes (the end-to-end of E64.23 runs the real LiveKit engine provider and voice worker). */
export interface FakeVoiceProviders {
  engine?: CallEngineProvider;
  telephony?: FakeTelephony;
  model?: FakeVoiceModel;
  /** The key each provider kind resolves to (default `fake-voice-key`). */
  keys?: Partial<Record<'telephony' | 'voice_model' | 'engine', string>>;
}

export function fakeVoiceDeps(app: NestFastifyApplication, wrapCalls?: (calls: RunVoiceDeps['calls']) => RunVoiceDeps['calls'], providers: FakeVoiceProviders = {}): FakeVoice {
  const engine = new FakeCallEngine();
  const telephony = providers.telephony ?? new FakeTelephony();
  const model = providers.model ?? new FakeVoiceModel();
  const callEngine: CallEngineProvider = providers.engine ?? engine;
  const combination = { telephony: telephony.id, voiceModel: model.id, engine: callEngine.id };
  let phone = true;
  let transferNumber: string | null = null;
  let onOutOfBrief: 'transfer' | 'call_back' = 'transfer';
  let prices: Partial<Record<'telephony' | 'voice_model' | 'engine', number | null>> = {};
  const real = app.get(CallsService);
  const calls: RunVoiceDeps['calls'] = {
    start: (i) => real.start(i),
    appendTurn: (id, t) => real.appendTurn(id, t),
    setStatus: (id, s, o) => real.setStatus(id, s, o),
    addCost: (id, c) => real.addCost(id, c),
    end: (id, e) => real.end(id, e),
  };
  const deps: RunVoiceDeps = {
    settings: {
      system: async () => ({ enabled: true, combination, telephony: {}, voice_model: {}, engine: {} }),
      combinationValid: () => true,
      userSettings: async () => ({ enabled: phone, instructions: OWNER_PHONE_INSTRUCTIONS, transferNumber, language: 'en', maxCallMinutes: 30, maxHoldMinutes: 20, onOutOfBrief }) as never,
      forUser: async () => ({ phoneOn: phone, combination, instructions: OWNER_PHONE_INSTRUCTIONS, instructionsByLanguage: { en: OWNER_PHONE_INSTRUCTIONS, es: OWNER_PHONE_INSTRUCTIONS }, transferNumber, language: 'en', limits: { maxMinutes: 30, maxHoldMinutes: 20 }, onOutOfBrief }) as never,
      costPerMinuteOf: async (kind) => prices[kind] ?? null,
    },
    registry: { getTelephony: (id) => (id === telephony.id ? telephony : null), getVoiceModel: (id) => (id === model.id ? model : null), getEngine: (id) => (id === callEngine.id ? callEngine : null) },
    credentials: { resolve: async (kind) => SecretBytes.from(providers.keys?.[kind as 'engine'] ?? 'fake-voice-key') },
    calls: wrapCalls ? wrapCalls(calls) : calls,
    // The app's own registry, so the run's calls routes (Join, E64.12) reach the calls this runner places.
    live: app.get(LiveCalls),
  };
  return {
    deps,
    engine,
    setPhone: (on) => void (phone = on),
    setTransfer: (n, o = 'transfer') => {
      transferNumber = n;
      onOutOfBrief = o;
    },
    setPrices: (p) => void (prices = { ...p }),
  };
}
