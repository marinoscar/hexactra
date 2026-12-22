// What a new chat starts with (#1626): the settings the owner last chose in a chat, kept in their user settings (`chat.remembered`).
// Allowed sites, the question before a purchase and saved cards are never remembered: they are the safety limits of one job. A stored
// policy or machine that is gone is left out, and nothing here ever fails a chat.
import { Injectable, Logger, Optional } from '@nestjs/common';
import { UserSettingsService } from '@marinoscar/platform-api/settings';

import { FleetService } from '../fleet/fleet.service';
import { PoliciesService } from '../policies/policies.service';
import { PrismaService } from '../prisma/prisma.service';
import { chatSettingsOf, REMEMBERED_KEYS, type RememberedChatSettings } from './chat.settings';

/** How long a new chat waits to learn whether the remembered machine still exists; then the machine is kept. */
const HOSTS_WAIT_MS = 1_500;

@Injectable()
export class ChatRemembered {
  private readonly log = new Logger(ChatRemembered.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly settings?: UserSettingsService,
    @Optional() private readonly policies?: PoliciesService,
    @Optional() private readonly fleet?: FleetService,
  ) {}

  /** The remembered settings that can still be used. Empty when none, or when they cannot be read. */
  async of(userId: string): Promise<RememberedChatSettings> {
    try {
      const row = await this.prisma.userSettings.findUnique({ where: { userId }, select: { value: true } });
      const { policyId, hostId, hostFallback, ...rest } = chatSettingsOf(row?.value).remembered ?? {};
      const [policyThere, hostThere] = await Promise.all([this.policyExists(userId, policyId), this.hostExists(hostId)]);
      return {
        ...rest,
        ...(policyId !== undefined && policyThere ? { policyId } : {}),
        ...(hostId !== undefined && hostThere ? { hostId } : {}),
        // The fallback belongs to the machine: without it, "only this machine" has no meaning.
        ...(hostFallback !== undefined && hostThere ? { hostFallback } : {}),
      };
    } catch (e) {
      this.log.warn(`the remembered chat settings could not be read: ${e instanceof Error ? e.name : 'error'}`);
      return {};
    }
  }

  /** Remembers what of `chosen` differs from `before`: saving a chat's settings sends them all, and only a change is a choice. */
  async remember(userId: string, chosen: RememberedChatSettings, before: RememberedChatSettings): Promise<void> {
    const changed = Object.fromEntries(REMEMBERED_KEYS.filter((k) => chosen[k] !== undefined && chosen[k] !== before[k]).map((k) => [k, chosen[k]]));
    if (Object.keys(changed).length === 0) return;
    try {
      await this.settings?.patchSettings(userId, { chat: { remembered: changed } } as never);
    } catch (e) {
      this.log.warn(`the chat settings could not be remembered: ${e instanceof Error ? e.name : 'error'}`);
    }
  }

  private async policyExists(userId: string, ref: string | null | undefined): Promise<boolean> {
    if (!ref || !this.policies) return true;
    return this.policies.assertAssignable(userId, ref).then(
      () => true,
      () => false,
    );
  }

  /** False only when the fleet answered without this machine; a fleet that does not answer changes nothing. */
  private async hostExists(id: string | null | undefined): Promise<boolean> {
    if (!id || !this.fleet) return true;
    let timer: NodeJS.Timeout | undefined;
    try {
      const hosts = await Promise.race([this.fleet.hosts(), new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), HOSTS_WAIT_MS)))]);
      return hosts === null || hosts.some((h) => h.id === id);
    } catch {
      return true;
    } finally {
      clearTimeout(timer);
    }
  }
}
