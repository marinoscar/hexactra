// Diagnostics of voice (E64.15, #1518; epic E64 #1503): the staged report of one provider (the deployment's key) and of the whole chain
// (the deployment's, or an owner's), stored in the diagnostics history with target kind `voice`, id `<kind>_<id>` for a provider and
// `chain` for the chain. READ CALLS ONLY: a provider's `diagnose` places no call and changes nothing at the provider. A report stores
// codes, counts and timings: never a key, a number, the instructions, an address or a provider's message (`sanitizeStages` is the gate).
//
// Stages of a provider's report: the provider's own (`credential`, `network`, `number` for Telnyx; see its file).
// Stages of the chain:
//   voice_on        voice is on for the deployment                         VOICE_OFF (a warning in the administrator's report)
//   phone           (an owner's report) the owner's Phone switch           PHONE_OFF
//   call_engine     a call engine is installed on this console             NO_CALL_ENGINE
//   combination     a combination is chosen and still valid                COMBINATION_NOT_CHOSEN, COMBINATION_INVALID
//   <kind>:<stage>  each chosen provider's own stages, prefixed with its kind
//   transfer_number (an owner's report) the number calls are transferred to TRANSFER_NUMBER_MISSING (a warning)
import { Injectable, Logger } from '@nestjs/common';

import { DiagnosticsHistory, type StoredDiagnosticReport } from '../diagnostics/diagnostics-history.service';
import { DiagnosticsMetrics } from '../diagnostics/diagnostics.metrics';
import { overall, sanitizeStages, type DiagnosticStage, type DiagnosticTrigger } from '../diagnostics/diagnostic-report';
import { REMEDY_CODES } from '../diagnostics/remedies';
import { runStages, type StageOutcome } from '../diagnostics/stages';
import type { Who } from '../service-credentials/service-credential.port';
import { VoiceCredentials, wipeVoiceAuth, type VoiceAuth, type VoiceProviderKind } from './voice.auth';
import { SIP_PASSWORD_SUFFIX, type TelephonyProvider } from './telephony/telephony-provider';
import type { VoiceProviderCommon } from './voice.provider';
import { VoiceSettingsService } from './voice-settings.service';

export const VOICE_REPORT_DEADLINE_MS = 30_000;
export const VOICE_STAGE_DEADLINE_MS = 15_000;
/** The target id of a chain report. */
export const VOICE_CHAIN_TARGET = 'chain';

/** The codes the chain's own stages return, and the generic ones (a deadline, Stop, a key store that does not answer). */
export const VOICE_DIAGNOSTIC_CODES = [
  'VOICE_OFF',
  'PHONE_OFF',
  'NO_CALL_ENGINE',
  'COMBINATION_NOT_CHOSEN',
  'COMBINATION_INVALID',
  'TRANSFER_NUMBER_MISSING',
  // The two closed voice codes every provider may return (`voice.errors.ts`).
  'NOT_CONFIGURED',
  'PROVIDER_UNREACHABLE',
  'SECRETS_PROVIDER_UNAVAILABLE',
  'DEADLINE_EXCEEDED',
  'ABORTED',
  'TIMEOUT',
  'UNAVAILABLE',
] as const;

/**
 * A provider's code whose shared remedy speaks of something else (a connection's sign-in, web search's model): the words for voice.
 * Every value is a key of `packages/shared/diagnostics.json` (a test checks).
 */
export const VOICE_REMEDIES: Readonly<Record<string, string>> = {
  AUTH_REFUSED: 'VOICE_KEY_REFUSED',
  AI_MODEL_NOT_REACHABLE: 'VOICE_MODEL_NOT_REACHABLE',
};

/** A provider's report id: `telephony_telnyx` (the same name as its stored key). */
export const voiceTargetId = (kind: VoiceProviderKind, id: string): string => `${kind}_${id}`;

/** Whose report: an owner (their effective key tiers) or the deployment (the deployment's key only), with who pressed it. */
export type VoiceDiagnosticScope = { kind: 'user'; who: Who } | { kind: 'deployment'; adminId: string };

@Injectable()
export class VoiceDiagnostics {
  private readonly log = new Logger('VoiceDiagnostics');
  /** Tests shorten them. */
  reportDeadlineMs = VOICE_REPORT_DEADLINE_MS;
  stageDeadlineMs = VOICE_STAGE_DEADLINE_MS;

  constructor(
    private readonly settings: VoiceSettingsService,
    private readonly credentials: VoiceCredentials,
    private readonly history: DiagnosticsHistory,
    private readonly metrics: DiagnosticsMetrics,
  ) {}

  historyForUser(userId: string, limit?: number): Promise<StoredDiagnosticReport[]> {
    return this.history.list(userId, 'voice', VOICE_CHAIN_TARGET, limit);
  }

  historyForDeployment(targetId: string, limit?: number): Promise<StoredDiagnosticReport[]> {
    return this.history.listDeployment('voice', targetId, limit);
  }

  /** One provider with the deployment's key: its own stages. */
  async diagnoseProvider(adminId: string, kind: VoiceProviderKind, provider: VoiceProviderCommon, opts: { signal?: AbortSignal } = {}): Promise<StoredDiagnosticReport> {
    return this.report({ kind: 'deployment', adminId }, voiceTargetId(kind, provider.id), 'admin', opts, async (signal) => this.providerStages({ kind: 'deployment', adminId }, kind, provider, signal, null));
  }

  /** The whole chain: the switches, the combination, then each chosen provider's own stages. */
  async diagnoseChain(scope: VoiceDiagnosticScope, trigger: DiagnosticTrigger, opts: { signal?: AbortSignal } = {}): Promise<StoredDiagnosticReport> {
    return this.report(scope, VOICE_CHAIN_TARGET, trigger, opts, async (signal) => {
      this.settings.invalidate();
      const s = await this.settings.system();
      const user = scope.kind === 'user' ? await this.settings.userSettings(scope.who.userId) : null;
      const base = { signal, stageTimeoutMs: this.stageDeadlineMs, abortCode: () => (opts.signal?.aborted ? 'ABORTED' : 'DEADLINE_EXCEEDED') };
      const off = scope.kind === 'deployment' ? 'warn' : 'fail';
      const head = await runStages(
        [
          { id: 'voice_on', run: (): StageOutcome => (s.enabled ? { status: 'pass' } : { status: off, code: 'VOICE_OFF' }) },
          ...(user ? [{ id: 'phone', run: (): StageOutcome => (user.enabled ? { status: 'pass' } : { status: 'fail', code: 'PHONE_OFF' }) }] : []),
          { id: 'call_engine', run: (): StageOutcome => (this.settings.providersOf('engine').length > 0 ? { status: 'pass', data: { engines: this.settings.providersOf('engine').length } } : { status: 'fail', code: 'NO_CALL_ENGINE' }) },
          {
            id: 'combination',
            run: (): StageOutcome => {
              if (!s.combination) return { status: 'fail', code: 'COMBINATION_NOT_CHOSEN' };
              if (!this.settings.combinationValid(s)) {
                return { status: 'fail', code: 'COMBINATION_INVALID' };
              }
              return { status: 'pass', data: { telephony: s.combination.telephony, voice_model: s.combination.voiceModel, engine: s.combination.engine } };
            },
          },
        ],
        base,
      );
      const failed = head.some((st) => st.status === 'fail');
      const own: DiagnosticStage[] = [];
      if (!failed && s.combination) {
        const chosen: [VoiceProviderKind, string][] = [
          ['telephony', s.combination.telephony],
          ['voice_model', s.combination.voiceModel],
          ['engine', s.combination.engine],
        ];
        for (const [kind, id] of chosen) {
          const p = this.settings.provider(kind, id);
          if (p) own.push(...(await this.providerStages(scope, kind, p, signal, kind)));
        }
      }
      const tail = user
        ? await runStages([{ id: 'transfer_number', independent: true, run: (): StageOutcome => (user.transferNumber ? { status: 'pass' } : { status: 'warn', code: 'TRANSFER_NUMBER_MISSING' }) }], base)
        : [];
      return [...head, ...own, ...tail];
    });
  }

  /**
   * `sip_login` (#1608): the trunk's SIP user name and password are both set, or neither (a warning: the trunk must then accept the
   * call engine by address, which LiveKit Cloud cannot offer Telnyx). One of the two alone fails. Whether a value is set, never the value.
   */
  private async sipLoginStage(p: TelephonyProvider, who: Who, scope: VoiceDiagnosticScope): Promise<DiagnosticStage> {
    const started = Date.now();
    const username = (await p.sipUsername?.()) ?? null;
    let password;
    try {
      password = await this.credentials.resolve('telephony', `${p.id}${SIP_PASSWORD_SUFFIX}`, who, scope.kind === 'deployment' ? { allowTiers: ['system'] } : undefined);
    } catch {
      return { id: 'sip_login', status: 'fail', code: 'SECRETS_PROVIDER_UNAVAILABLE', remedy: 'SECRETS_PROVIDER_UNAVAILABLE', ms: null };
    }
    const hasPassword = !!password;
    password?.wipe();
    const ms = Math.max(0, Math.round(Date.now() - started));
    if (username && hasPassword) return { id: 'sip_login', status: 'pass', code: null, remedy: null, ms };
    const code = username ? 'SIP_PASSWORD_MISSING' : hasPassword ? 'SIP_USERNAME_MISSING' : 'SIP_LOGIN_MISSING';
    return { id: 'sip_login', status: code === 'SIP_LOGIN_MISSING' ? 'warn' : 'fail', code, remedy: code, ms };
  }

  /** Runs, sanitises, stores and counts one report. */
  private async report(scope: VoiceDiagnosticScope, targetId: string, trigger: DiagnosticTrigger, opts: { signal?: AbortSignal }, stagesOf: (signal: AbortSignal) => Promise<DiagnosticStage[]>): Promise<StoredDiagnosticReport> {
    const startedAt = new Date().toISOString();
    const deadline = AbortSignal.timeout(this.reportDeadlineMs);
    const signal = opts.signal ? AbortSignal.any([deadline, opts.signal]) : deadline;
    const raw = await stagesOf(signal);
    const allowed = new Set<string>([...VOICE_DIAGNOSTIC_CODES]);
    for (const kind of ['telephony', 'voice_model', 'engine'] as const) for (const p of this.settings.providersOf(kind)) for (const c of p.diagnosticCodes ?? []) allowed.add(c);
    const remapped = raw.map((st) => (st.code && VOICE_REMEDIES[st.code] && (st.remedy === null || st.remedy === st.code) ? { ...st, remedy: VOICE_REMEDIES[st.code]! } : st));
    const { stages, dropped } = sanitizeStages(remapped, allowed, REMEDY_CODES);
    if (dropped > 0) this.log.warn(`voice diagnostic: ${dropped} data value(s) refused and dropped (${targetId})`);
    const report = { target: { kind: 'voice' as const, id: targetId }, trigger, overall: overall(stages), startedAt, finishedAt: new Date().toISOString(), stages };
    const stored = await this.history.record(report, scope.kind === 'user' ? scope.who.userId : null);
    this.metrics.run('voice', 'other', report.overall);
    return stored;
  }

  /**
   * A provider's own stages with the key it would use: the deployment's (system tier) in the administrator's report, the owner's
   * effective one in an owner's. A key store that does not answer is one failed `credential` stage. The key is wiped afterwards.
   */
  private async providerStages(scope: VoiceDiagnosticScope, kind: VoiceProviderKind, p: VoiceProviderCommon, signal: AbortSignal, prefix: VoiceProviderKind | null): Promise<DiagnosticStage[]> {
    const named = (stages: DiagnosticStage[]): DiagnosticStage[] => (prefix ? stages.map((st) => ({ ...st, id: `${prefix}:${st.id.replace(/:.*$/, '')}` })) : stages);
    const who: Who = scope.kind === 'user' ? scope.who : { userId: scope.adminId, orgId: null };
    let auth: VoiceAuth = { kind: 'none' };
    try {
      if (p.credential === 'api_key' || p.credential === 'sip_login') {
        const key = await this.credentials.resolve(kind, p.id, who, scope.kind === 'deployment' ? { allowTiers: ['system'] } : undefined);
        // A SIP login's user name is a provider setting: the provider reads it itself; the password is the stored secret.
        if (key) auth = p.credential === 'api_key' ? { kind: 'api_key', key } : { kind: 'sip_login', username: '', password: key };
      } else if (p.credential === 'ai_service') {
        auth = { kind: 'ai_service', userId: who.userId, orgId: who.orgId };
      }
    } catch {
      return named([{ id: 'credential', status: 'fail', code: 'SECRETS_PROVIDER_UNAVAILABLE', remedy: 'SECRETS_PROVIDER_UNAVAILABLE', ms: null }]);
    }
    try {
      let collected: DiagnosticStage[] | null = null;
      const [st] = await runStages(
        [
          {
            id: 'provider',
            run: async (sig) => {
              collected = await p.diagnose(auth, sig);
              return { status: 'pass' };
            },
          },
        ],
        { signal, stageTimeoutMs: this.reportDeadlineMs, abortCode: () => 'DEADLINE_EXCEEDED' },
      );
      // A provider's diagnose that threw or ran out of time is one failed stage; otherwise its own stages.
      const own: DiagnosticStage[] = st!.status === 'pass' && collected ? collected : [st!];
      if (kind === 'telephony' && (p as TelephonyProvider).sipPassword) own.push(await this.sipLoginStage(p as TelephonyProvider, who, scope));
      return named(own);
    } finally {
      wipeVoiceAuth(auth);
    }
  }
}
