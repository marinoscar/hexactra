// A fake telephony provider (E64.4, #1507): a fixed dial configuration, `failNext(code)`, and a count of what it was asked. INVENTED
// data (`*.example.test`, a 555-01xx number). It passes `runTelephonyConformance`.
import type { TelephonyDialConfig, TelephonyProvider } from '../telephony/telephony-provider';
import type { VoiceAuth } from '../voice.auth';
import { VoiceError, type VoiceErrorCode } from '../voice.errors';
import type { DiagnosticStage } from '../voice.provider';

export const FAKE_CALLER_NUMBER = '+15555550100';

export class FakeTelephony implements TelephonyProvider {
  readonly hosts: readonly string[];
  readonly estimatedCostPerMinuteUsd = 0.01;
  /** How many dial configurations and diagnostics it gave. */
  dials = 0;
  diagnoses = 0;
  private failures: VoiceErrorCode[] = [];

  constructor(
    readonly id = 'fake_telephony',
    readonly label = `Fake telephony ${id}`,
    readonly credential: 'api_key' | 'sip_login' = 'api_key',
  ) {
    this.hosts = [`${id.replace(/_/g, '-')}.voice.example.test`];
  }

  /** The next `dialConfig` throws this code, once. */
  failNext(code: VoiceErrorCode): this {
    this.failures.push(code);
    return this;
  }

  async dialConfig(auth: VoiceAuth): Promise<TelephonyDialConfig> {
    if (auth.kind !== this.credential) throw new VoiceError('NOT_CONFIGURED');
    const fail = this.failures.shift();
    if (fail) throw new VoiceError(fail);
    this.dials += 1;
    return { trunkAddress: `sip.${this.hosts[0]!}`, loginRef: `voice.telephony_${this.id}`, callerNumber: FAKE_CALLER_NUMBER, region: null, sipUsername: null };
  }

  async diagnose(auth: VoiceAuth, signal: AbortSignal): Promise<DiagnosticStage[]> {
    this.diagnoses += 1;
    const keyed = auth.kind === this.credential;
    return [
      keyed ? { id: 'credential', status: 'pass', code: null, remedy: null, ms: 0 } : { id: 'credential', status: 'fail', code: 'NOT_CONFIGURED', remedy: 'NOT_CONFIGURED', ms: 0 },
      !keyed ? { id: 'network', status: 'skipped', code: null, remedy: null, ms: null } : signal.aborted ? { id: 'network', status: 'skipped', code: 'ABORTED', remedy: 'ABORTED', ms: null } : { id: 'network', status: 'pass', code: null, remedy: null, ms: 1, data: { host: this.hosts[0]! } },
    ];
  }
}

export const fakeTelephony = (id?: string, credential?: 'api_key' | 'sip_login'): FakeTelephony => new FakeTelephony(id, undefined, credential);
