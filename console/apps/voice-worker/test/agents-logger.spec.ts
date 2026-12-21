// The voice session can be built (#1605): @livekit/agents needs its global logger before an AgentSession exists. Without it, every
// call failed at `voice_model` with "logger not initialized". Nothing here opens a connection: a session connects only on start.
import { voice } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';

import { ensureAgentsLogger, voiceModelErrorKind } from '../src/livekit/livekit-media';

describe('the agents logger (#1605)', () => {
  it('lets the worker build a voice session', () => {
    ensureAgentsLogger();
    ensureAgentsLogger(); // idempotent
    const model = new openai.realtime.GPTLiveModel({ model: 'gpt-live-1.1', apiKey: 'sk-test-not-a-key' });
    expect(() => new voice.AgentSession({ llm: model })).not.toThrow();
  });

  it('names a voice model failure by kind, never by its message', () => {
    expect(voiceModelErrorKind(new TypeError('logger not initialized. did you forget to run initializeLogger()?'))).toBe('logger');
    expect(voiceModelErrorKind(new Error('401 Unauthorized'))).toBe('auth');
    expect(voiceModelErrorKind(new Error('GPT-Live session start timed out'))).toBe('timeout');
    expect(voiceModelErrorKind(new Error('GPT-Live connection failed'))).toBe('network');
    expect(voiceModelErrorKind('odd')).toBe('other');
  });
});
