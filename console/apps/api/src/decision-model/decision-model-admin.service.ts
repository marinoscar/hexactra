import { BadRequestException, ConflictException, Inject, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { SystemSettingsService } from '@marinoscar/platform-api/settings';
import type { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { backendConfigured, DECISION_BACKENDS, decisionBackendOf, isBackendModel, selfHostedBase, type DecisionBackend, type DecisionBackendSettingValues } from './backends';
import { DECISION_BACKEND_TESTER, DECISION_TEST_CODES, type DecisionBackendTester, type DecisionTestCode } from './decision-backend-tester';
import { DecisionKeyStatusService } from './decision-key-status';
import type { DecisionModelAdminView, DecisionModelTestResult } from './decision-model.schemas';
import { type DecisionModelSystemSettings } from './decision-model.settings';
import { AgentModeService } from './resolve-agent-mode';

/** The audit action of a change to the administrator's decision model settings. */
export const DECISION_MODEL_SETTINGS_CHANGED_AUDIT_ACTION = 'decision_model.settings.changed';
/** The settings only a Jev-format backend reads. */
const JEV_SETTING_KEYS: readonly string[] = ['cloudflareAccountId', 'selfHostedBaseUrl', 'selfHostedPrivate'];
/** The longest a Test may take: one synthetic question. */
export const DECISION_MODEL_TEST_TIMEOUT_MS = 15_000;

/**
 * The administrator's decision model settings (E62.15, #1412): the system settings' `decisionModel` namespace, through the platform's
 * service, with whether the chosen backend has a key and the Test button. The audit event carries who (the actor), when (its time) and
 * the switch, backend and model before and after: never a key.
 */
@Injectable()
export class DecisionModelAdminService {
  private readonly log = new Logger(DecisionModelAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly modes: AgentModeService,
    private readonly keys: DecisionKeyStatusService,
    @Inject(DECISION_BACKEND_TESTER) private readonly tester: DecisionBackendTester,
    @Optional() private readonly settings?: SystemSettingsService,
  ) {}

  private service(): SystemSettingsService {
    if (!this.settings) throw new ServiceUnavailableException('System settings are not available');
    return this.settings;
  }

  async get(orgId: string | null): Promise<DecisionModelAdminView> {
    const s = await this.modes.adminSettings();
    const backend = decisionBackendOf(s.backend);
    return {
      ...s,
      keyPresent: await this.keys.keyPresent(s.backend, { orgId }),
      configured: backend ? backendConfigured(backend, s) : false,
      backends: (DECISION_BACKENDS as readonly DecisionBackend[]).map((b) => ({ id: b.id, label: b.label, models: b.models.map((m) => ({ id: m.id, label: m.label })), defaultModel: b.defaultModel, keyProvider: b.keyProvider, keySource: b.keySource, keyRequired: b.keyRequired, settings: [...b.settings] })),
    };
  }

  async put(userId: string, orgId: string | null, patch: Partial<DecisionModelSystemSettings>): Promise<DecisionModelAdminView> {
    const before = await this.modes.adminSettings();
    const next = { ...before, ...patch };
    const backend = decisionBackendOf(next.backend);
    if (!backend) throw new BadRequestException({ code: 'DECISION_BACKEND_UNKNOWN', message: 'Choose one of the decision backends this console has' });
    // A new backend without a model takes the backend's default model.
    if (patch.backend !== undefined && patch.model === undefined && !isBackendModel(backend, next.model)) next.model = backend.defaultModel;
    if (!isBackendModel(backend, next.model)) throw new BadRequestException({ code: 'DECISION_MODEL_UNKNOWN', message: `Choose one of ${backend.label}'s models` });
    // A self-hosted address is checked whenever it is set, whichever backend is chosen: https, or http on a private network only.
    if (next.selfHostedBaseUrl && !selfHostedBase(next.selfHostedBaseUrl, next.selfHostedPrivate)) {
      throw new BadRequestException({ code: 'DECISION_BASE_URL_INVALID', message: 'Give the service address as https://host[:port][/path] (http only for a service on your private network), with no user, query or fragment' });
    }
    if (next.enabled && !before.enabled && !backendConfigured(backend, next)) {
      throw new ConflictException({ code: 'DECISION_MODEL_NOT_CONFIGURED', message: backend.settings.includes('cloudflareAccountId') ? 'Add your Cloudflare account id first' : 'Add the address of your decision service first' });
    }
    if (next.enabled && !before.enabled && !(await this.keys.keyPresent(next.backend, { orgId }))) {
      throw new ConflictException({ code: 'DECISION_MODEL_NO_KEY', message: backend.keySource === 'ai_provider' ? `Add an ${backend.keyProvider === 'openai' ? 'OpenAI' : backend.keyProvider} key in Administration → Setup → Organization AI keys first` : `Add the ${backend.label} key on this page first` });
    }
    await this.service().patchSettings({ decisionModel: next } as never, userId);
    const changed = (Object.keys(next) as (keyof DecisionModelSystemSettings)[]).filter((k) => before[k] !== next[k]);
    if (changed.length) {
      try {
        // The backend settings are named when they changed (not secret); never a key.
        const pick = (v: DecisionModelSystemSettings) => ({ enabled: v.enabled, backend: v.backend, model: v.model, ...(changed.some((k) => JEV_SETTING_KEYS.includes(k)) ? { cloudflareAccountId: v.cloudflareAccountId, selfHostedBaseUrl: v.selfHostedBaseUrl, selfHostedPrivate: v.selfHostedPrivate } : {}) });
        const meta = { changed, before: pick(before), after: pick(next) };
        await this.prisma.auditEvent.create({ data: { actorUserId: userId, action: DECISION_MODEL_SETTINGS_CHANGED_AUDIT_ACTION, targetType: 'system_settings', targetId: 'decisionModel', meta: meta as Prisma.InputJsonValue } });
      } catch (err) {
        this.log.warn(`${DECISION_MODEL_SETTINGS_CHANGED_AUDIT_ACTION}: the audit record could not be written: ${err instanceof Error ? err.name : 'error'}`);
      }
    }
    return this.get(orgId);
  }

  /**
   * One synthetic question to the backend and model given (or saved). Answers a closed code and the latency only: whatever the tester
   * returns beyond `ok`, `code` and `latencyMs` is dropped, a code outside the list becomes `failed`, and a throw becomes `failed`
   * without its message. Nothing is logged but the code and the time.
   */
  async test(orgId: string | null, body: { backend?: string; model?: string } & Partial<DecisionBackendSettingValues>): Promise<DecisionModelTestResult> {
    const saved = await this.modes.adminSettings();
    const backendId = body.backend ?? saved.backend;
    const backend: DecisionBackend | null = decisionBackendOf(backendId);
    const model = body.model ?? (backend && body.backend !== undefined && body.backend !== saved.backend ? backend.defaultModel : saved.model);
    const started = Date.now();
    const answer = (code: DecisionTestCode, latencyMs?: number): DecisionModelTestResult => {
      const out = { ok: code === 'ok', code, latencyMs: Math.max(0, Math.round(latencyMs ?? Date.now() - started)), backend: backend ? backend.id : 'unknown', model: backend && isBackendModel(backend, model) ? model : 'unknown' };
      this.log.log(`decision model test: ${out.code} in ${out.latencyMs} ms`);
      return out;
    };
    if (!backend) return answer('unknown_backend', 0);
    if (!isBackendModel(backend, model)) return answer('unknown_model', 0);
    // The settings on the page (changed and not yet saved), else the saved ones.
    const settings: DecisionBackendSettingValues = {
      cloudflareAccountId: body.cloudflareAccountId ?? saved.cloudflareAccountId,
      selfHostedBaseUrl: body.selfHostedBaseUrl ?? saved.selfHostedBaseUrl,
      selfHostedPrivate: body.selfHostedPrivate ?? saved.selfHostedPrivate,
    };
    if (!backendConfigured(backend, settings)) return answer('not_configured', 0);
    if (!(await this.keys.keyPresent(backend.id, { orgId }))) return answer('no_key', 0);
    try {
      const r = await this.tester.test({ backend: backend.id, model, orgId, signal: AbortSignal.timeout(DECISION_MODEL_TEST_TIMEOUT_MS), settings });
      const code: DecisionTestCode = (DECISION_TEST_CODES as readonly string[]).includes(String(r?.code)) ? (r.code as DecisionTestCode) : 'failed';
      const latency = typeof r?.latencyMs === 'number' && Number.isFinite(r.latencyMs) ? r.latencyMs : undefined;
      return answer(code === 'ok' && r.ok !== true ? 'failed' : code, latency);
    } catch (err) {
      return answer(err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'timeout' : 'failed');
    }
  }
}
