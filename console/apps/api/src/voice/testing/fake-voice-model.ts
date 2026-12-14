// A fake voice model provider (E64.4, #1507): a fixed session, `failNext(code)`. INVENTED names. It passes `runVoiceModelConformance`.
import type { VoiceLanguage, VoiceModelKind, VoiceModelProvider, VoiceSessionConfig, VoiceSessionRequest } from '../voice-model/voice-model-provider';
import type { VoiceAuth } from '../voice.auth';
import { VoiceError, type VoiceErrorCode } from '../voice.errors';
import type { DiagnosticStage } from '../voice.provider';

export class FakeVoiceModel implements VoiceModelProvider {
  readonly hosts: readonly string[];
  readonly estimatedCostPerMinuteUsd = 0.05;
  sessions = 0;
  private failures: VoiceErrorCode[] = [];

  constructor(
    readonly id = 'fake_voice_model',
    readonly languages: readonly VoiceLanguage[] = ['en', 'es'],
    readonly kind: VoiceModelKind = 'speech_to_speech',
    readonly credential: 'api_key' | 'ai_service' = 'api_key',
    readonly label = `Fake voice model ${id}`,
  ) {
    this.hosts = [`${id.replace(/_/g, '-')}.voice.example.test`];
  }

  failNext(code: VoiceErrorCode): this {
    this.failures.push(code);
    return this;
  }

  sessionConfig(req: VoiceSessionRequest): VoiceSessionConfig {
    if (req.auth.kind !== this.credential) throw new VoiceError('NOT_CONFIGURED');
    if (!this.languages.includes(req.language)) throw new VoiceError('NOT_CONFIGURED', { reason: 'language' });
    const fail = this.failures.shift();
    if (fail) throw new VoiceError(fail);
    this.sessions += 1;
    return { provider: this.id, kind: this.kind, model: 'fake-voice-1', voice: null, language: req.language };
  }

  async diagnose(auth: VoiceAuth, signal: AbortSignal): Promise<DiagnosticStage[]> {
    const keyed = auth.kind === this.credential;
    return [
      keyed ? { id: 'credential', status: 'pass', code: null, remedy: null, ms: 0 } : { id: 'credential', status: 'fail', code: 'NOT_CONFIGURED', remedy: 'NOT_CONFIGURED', ms: 0 },
      !keyed || signal.aborted ? { id: 'model', status: 'skipped', code: null, remedy: null, ms: null } : { id: 'model', status: 'pass', code: null, remedy: null, ms: 1, data: { model: 'fake-voice-1' } },
    ];
  }
}

export const fakeVoiceModel = (id?: string, languages?: readonly VoiceLanguage[]): FakeVoiceModel => new FakeVoiceModel(id, languages);
