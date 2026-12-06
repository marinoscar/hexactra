import { ConflictException, Injectable } from '@nestjs/common';
import { UserSettingsService } from '@marinoscar/platform-api/settings';

import type { DecisionModelMeView } from './decision-model.schemas';
import type { DecisionModelUserView } from './decision-model.settings';
import { AgentModeService } from './resolve-agent-mode';

/**
 * A user's own decision model settings (E62.15, #1412): `user_settings.value.decisionModel`'s `enabled` and `defaultMode`. A write merges
 * only those two keys through the platform's user settings service (the namespace's `merge`), so a sibling another feature keeps in the
 * same namespace (E62.3's `captureRounds`) is never overwritten. A user reads and changes only their own.
 */
@Injectable()
export class DecisionModelMeService {
  constructor(
    private readonly modes: AgentModeService,
    private readonly settings: UserSettingsService,
  ) {}

  async get(userId: string, orgId: string | null): Promise<DecisionModelMeView> {
    const s = await this.modes.switches(userId, { orgId });
    return { adminEnabled: s.admin.enabled, available: s.admin.enabled && s.admin.keyPresent, enabled: s.user.enabled, defaultMode: s.user.defaultMode };
  }

  /** Refused with `409 DECISION_MODEL_OFF` while the administrator's switch is off: the settings are hidden then. */
  async put(userId: string, orgId: string | null, patch: Partial<DecisionModelUserView>): Promise<DecisionModelMeView> {
    if (!(await this.modes.adminSettings()).enabled) throw new ConflictException({ code: 'DECISION_MODEL_OFF', message: 'The decision model is turned off by your administrator' });
    const own: Partial<DecisionModelUserView> = {};
    if (patch.enabled !== undefined) own.enabled = patch.enabled;
    if (patch.defaultMode !== undefined) own.defaultMode = patch.defaultMode;
    if (Object.keys(own).length) await this.settings.patchSettings(userId, { decisionModel: own } as never);
    return this.get(userId, orgId);
  }
}
