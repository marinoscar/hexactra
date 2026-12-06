// The decision port of a backend (E62.6, #1401), for E62.9's run host: `decisionBackendPort(backendId, who)` gives a `DecisionPort` for the
// backend and the administrator's chosen model (or the backend's default when the administrator chose another backend), bound to `who`
// (the organisation whose key pays, the user and run whose usage it counts). OpenAI Decisions goes to E62.5's adapter, a Jev-format backend
// to E62.6's with the administrator's settings (Cloudflare's account id, the self-hosted address). An unknown backend gets a port that
// answers null to everything, so the round goes to the LLM. Every port is `safeDecisionPort`-wrapped: it never throws.
//
// It reads the settings at the moment it is asked; it does not decide whether the decision model is on (`AgentModeService.isDecisionModelLive`
// does, before every round).
import { Injectable } from '@nestjs/common';
import { safeDecisionPort, type DecisionPort } from '@marinoscar/hexactra-agent';

import { decisionBackendOf, isBackendModel } from './backends';
import { JevFormatAdapter } from './jev-format.adapter';
import { OpenAIDecisionsAdapter } from './openai-decisions.adapter';
import { AgentModeService } from './resolve-agent-mode';

/** Whose port this is: the organisation whose key pays; the user and the run whose usage is counted (none: not counted). */
export interface DecisionPortWho {
  userId: string | null;
  orgId: string | null;
  runId?: string | null;
}

export interface DecisionPortOptions {
  /** A model of the backend; otherwise the administrator's choice (when it is this backend) or the backend's default. */
  model?: string;
  /** The call deadline in ms (default 2 s). */
  timeoutMs?: number;
}

/** The port of a backend this build does not have: null to every question. */
export const UNAVAILABLE_DECISION_PORT: DecisionPort = safeDecisionPort({ ask: async () => null, label: () => 'Decision model (unavailable backend)' });

@Injectable()
export class DecisionPortFactory {
  constructor(
    private readonly modes: AgentModeService,
    private readonly openai: OpenAIDecisionsAdapter,
    private readonly jev: JevFormatAdapter,
  ) {}

  /** The port of `backendId` for `who`. Never throws: an unknown backend is {@link UNAVAILABLE_DECISION_PORT}. */
  async decisionBackendPort(backendId: string, who: DecisionPortWho, opts: DecisionPortOptions = {}): Promise<DecisionPort> {
    const backend = decisionBackendOf(backendId);
    if (!backend) return UNAVAILABLE_DECISION_PORT;
    const admin = await this.modes.adminSettings();
    const model = opts.model && isBackendModel(backend, opts.model) ? opts.model : admin.backend === backend.id && isBackendModel(backend, admin.model) ? admin.model : backend.defaultModel;
    const timing = opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {};
    if (backend.family === 'openai') return this.openai.port(who, { model, ...timing });
    return this.jev.port(who, { backend: backend.id, model, settings: { cloudflareAccountId: admin.cloudflareAccountId, selfHostedBaseUrl: admin.selfHostedBaseUrl, selfHostedPrivate: admin.selfHostedPrivate }, ...timing });
  }

  /** The port of the administrator's chosen backend and model, for `who`. */
  async chosenDecisionPort(who: DecisionPortWho, opts: Omit<DecisionPortOptions, 'model'> = {}): Promise<DecisionPort> {
    const admin = await this.modes.adminSettings();
    return this.decisionBackendPort(admin.backend, who, opts);
  }
}
