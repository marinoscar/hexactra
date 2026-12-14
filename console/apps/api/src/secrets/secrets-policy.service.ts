// "The agent may use stored secrets" (E37.2, #591): the deployment's switch (system setting `secrets.agentUse.enabled`,
// default off) is Hexactra's own kill switch, in front of Vault's. The owner's switch was removed (E58.10, #1227: "simple by
// default, trust the agent"): an owner whose provider is ready lets the agent use what they opened to agents. A stored
// user `secrets.agentUse.enabled` is ignored.
import { Injectable, Logger, Optional } from '@nestjs/common';
import { SystemSettingsService } from '@marinoscar/platform-api/settings';

import { PrismaService } from '../prisma/prisma.service';
import { secretsStoreMounted } from './builtin/secrets-store.loader';
import { StoreKeyRing, secretsStoreEnabled, secretsStoreKeyConfigured } from './builtin/store.keys';
import { resolveSecretsSystemSettings, secretsDefaultUseSavedLoginsOf, secretsProviderChosenOf, type ResolvedSecretsSystemSettings, type SecretsProviderId } from './secrets.settings';

/** How stale the cached system settings may be: a switch takes effect within a few seconds. */
export const SECRETS_SETTINGS_CACHE_MS = 5_000;

export interface AgentUseState {
  deployment: boolean;
  user: boolean;
  /** Both on. */
  effective: boolean;
}

@Injectable()
export class SecretsPolicyService {
  private readonly log = new Logger(SecretsPolicyService.name);
  private cached: { at: number; value: ResolvedSecretsSystemSettings } | null = null;

  /** The wall clock; tests replace it. */
  clock: () => number = Date.now;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly settings?: SystemSettingsService,
  ) {}

  /** The deployment's `secrets` settings with every field filled, at most `SECRETS_SETTINGS_CACHE_MS` old. A failed read keeps the last good value, or the safe defaults (off). */
  async system(): Promise<ResolvedSecretsSystemSettings> {
    const now = this.clock();
    if (this.cached && now - this.cached.at < SECRETS_SETTINGS_CACHE_MS) return this.cached.value;
    try {
      const v = await this.settings?.getNamespace('secrets');
      const value = resolveSecretsSystemSettings(v ?? null);
      this.cached = { at: now, value };
      return value;
    } catch (e) {
      this.log.warn(`secrets settings could not be read (${e instanceof Error ? e.name : 'error'}); using the last known values`);
      const value = this.cached?.value ?? resolveSecretsSystemSettings(null);
      this.cached = { at: now, value };
      return value;
    }
  }

  /** Forget the cached value (tests, and right after this process changed the settings). */
  invalidate(): void {
    this.cached = null;
  }

  /**
   * The owner's switch: always on since E58.10 (#1227). The owner's provider being ready (Vault connected, or the built-in store)
   * and their per-login "open to agents" are what decide; a stored user `secrets.agentUse.enabled` is ignored.
   */
  async userSwitch(_userId: string): Promise<boolean> {
    return true;
  }

  /** Which provider is the owner's: the one they chose, else the default (E58.19, `providerOf`). One is active at a time. */
  async activeProvider(userId: string): Promise<SecretsProviderId> {
    return (await this.providerOf(userId)).provider;
  }

  /**
   * The owner's provider and whether it is theirs by default (E58.19, #1251, "simple by default"). An owner who chose keeps their
   * choice. An owner who never chose gets the built-in store while the administrator offers it and they have no Vault connection
   * (connected or waiting to be reconnected): no choice is needed for the first sign-in to be saved. Otherwise their Vault. No data
   * moves either way; connecting a Vault, or choosing one, is the owner's act.
   */
  async providerOf(userId: string): Promise<{ provider: SecretsProviderId; byDefault: boolean }> {
    const row = await this.prisma.userSettings.findUnique({ where: { userId }, select: { value: true } });
    const chosen = secretsProviderChosenOf(row?.value);
    if (chosen === 'vault') return { provider: 'vault', byDefault: false };
    // The built-in store switched off by the administrator (#711): the owner's choice is kept (no data moves) but nothing is
    // looked up or released through it until the store is on again.
    if (!(await this.storeEnabled())) return { provider: 'vault', byDefault: chosen === null };
    if (chosen === 'builtin') return { provider: 'builtin', byDefault: false };
    const vault = await this.prisma.secretsConnection.count({ where: { userId, provider: 'vault', status: { in: ['connected', 'needs_reconnect'] } } });
    return { provider: vault > 0 ? 'vault' : 'builtin', byDefault: true };
  }

  /**
   * Whether the built-in store is OFFERED (#711): it is mounted (a store key is configured) and the administrator switched it on in
   * Administration → Saved logins for everyone. While the switch was never set, the deprecated `SECRETS_STORE_ENABLED` decides, so a deployment that
   * switched the store on that way keeps it on.
   */
  async storeEnabled(): Promise<boolean> {
    if (!secretsStoreMounted()) return false;
    const system = await this.system();
    return system.store.enabled ?? secretsStoreEnabled();
  }

  /** The store's state for the administrator's card: mounted (a key), the switch, and the key's public id. Never the key. */
  async storeState(): Promise<{ keyConfigured: boolean; mounted: boolean; enabled: boolean; keyId: string | null; legacyEnv: boolean }> {
    const keyConfigured = secretsStoreKeyConfigured();
    let keyId: string | null = null;
    if (keyConfigured) {
      try {
        const ring = StoreKeyRing.fromEnv();
        keyId = ring.current.id;
        ring.wipe();
      } catch {
        keyId = null;
      }
    }
    return { keyConfigured, mounted: secretsStoreMounted(), enabled: await this.storeEnabled(), keyId, legacyEnv: secretsStoreEnabled() };
  }

  /** Whether new tasks and chats of the owner start with "sign in with my saved logins" on (user setting `secrets.defaultUseSavedLogins`, off by default). */
  async defaultUseSavedLogins(userId: string): Promise<boolean> {
    const row = await this.prisma.userSettings.findUnique({ where: { userId }, select: { value: true } });
    return secretsDefaultUseSavedLoginsOf(row?.value);
  }

  /** The state of the switches for an owner (`user` is always true, E58.10). `effective` is what `secrets_lookup` and the fabric registration obey. */
  async agentUse(userId: string): Promise<AgentUseState> {
    const [system, user] = await Promise.all([this.system(), this.userSwitch(userId)]);
    return { deployment: system.agentUse.enabled, user, effective: system.agentUse.enabled && user };
  }
}
