// Whether "use my saved logins" can work for this viewer right now, and why not (E37.4, #593): what the task form and
// the chat settings show next to the switch. Four things must hold: the viewer may read their secrets settings, the
// owner's ACTIVE provider is ready (their Vault connected, or the built-in store chosen: E58.7, #1218), and both the
// deployment's and the owner's switches are on.
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useEffect, useState } from 'react';

import { getDefaultUseSavedLogins, getStatus, type ActiveSecretsProvider, type SecretsStatus } from './api';

/** The owner's active provider, read from the status; an older server without `active` means the Vault. Pure. */
export function activeProvider(status: SecretsStatus): ActiveSecretsProvider {
  if (status.active) return status.active;
  const vault = status.providers.vault;
  const connected = vault.status === 'connected';
  return { provider: 'vault', ready: connected, identity: connected && hasIdentityScopes(vault.scopes), cards: connected && hasCardScopes(vault.scopes) };
}

/** What the sub-switches say while the built-in store is the provider: it holds logins only. */
export const BUILTIN_IDENTITY_REASON = 'The built-in store keeps logins only. Choose your Vault on the Secrets page to fill identity details.';
export const BUILTIN_CARDS_REASON = 'The built-in store keeps logins only. Choose your Vault on the Secrets page to pay with a saved card.';

export interface SavedLoginsAvailability {
  /** The status has been read (or could not be, or is not allowed). */
  loaded: boolean;
  /** The switch can be used. */
  available: boolean;
  /** Why it cannot, in one sentence; null while available or loading. */
  reason: string | null;
  /** Where to fix it, when the reason has a place. */
  fixTo: string | null;
  /** The owner's default for a new task or chat (`secrets.defaultUseSavedLogins`). */
  defaultOn: boolean;
  /** Whether the "identity details" sub-switch can work (E37.6): saved logins can, and the provider's identity permissions are granted. */
  identityAvailable: boolean;
  /** Why not, in one sentence, when saved logins can work but identity cannot; null otherwise. */
  identityReason: string | null;
  /** Whether the "pay with a saved card" sub-switch can work (E37.7): saved logins can, and the provider's card permissions are granted. */
  cardsAvailable: boolean;
  /** Why not, in one sentence, when saved logins can work but cards cannot; null otherwise. */
  cardsReason: string | null;
}

/** The reason in words, from a status. Pure. */
export function unavailableReason(status: SecretsStatus | null, canRead: boolean): { reason: string; fixTo: string | null } | null {
  if (!canRead) return { reason: 'Saved logins are not available to your account.', fixTo: null };
  if (!status) return { reason: 'Saved logins could not be checked.', fixTo: null };
  if (!status.agentUse.deployment) return { reason: 'An administrator has turned off saved logins for this deployment.', fixTo: null };
  if (!activeProvider(status).ready) return { reason: 'Connect a secrets provider first.', fixTo: '/settings/secrets' };
  if (!status.agentUse.user) return { reason: 'Turn on “Let the agent use saved logins” first.', fixTo: '/settings/secrets' };
  return null;
}

/** Whether a grant's scopes let the agent fill identity details (E37.6). */
export const hasIdentityScopes = (scopes: readonly string[] | undefined): boolean => !!scopes && scopes.includes('vault:identity_read') && scopes.includes('vault:identity_fill');

/** Why the identity sub-switch cannot be used, given that saved logins can. Pure. */
export function identityReason(status: SecretsStatus | null): string | null {
  if (!status) return 'Saved details could not be checked.';
  const active = activeProvider(status);
  if (active.identity) return null;
  return active.provider === 'builtin' ? BUILTIN_IDENTITY_REASON : 'Allow “Let the agent fill identity details” on the Secrets page first.';
}

/** Whether a grant's scopes let the agent pay with saved cards (E37.7). */
export const hasCardScopes = (scopes: readonly string[] | undefined): boolean => !!scopes && scopes.includes('vault:cards_read') && scopes.includes('vault:cards_fill');

/** Why the card sub-switch cannot be used, given that saved logins can. Pure. */
export function cardsReason(status: SecretsStatus | null): string | null {
  if (!status) return 'Saved cards could not be checked.';
  const active = activeProvider(status);
  if (active.cards) return null;
  return active.provider === 'builtin' ? BUILTIN_CARDS_REASON : 'Allow “Let the agent pay with a saved card” on the Secrets page first.';
}

export function useSavedLoginsAvailability(): SavedLoginsAvailability {
  const { api, viewer } = usePlatformHost();
  const canRead = viewer.hasPermission('secrets:read');
  const [state, setState] = useState<{ loaded: boolean; status: SecretsStatus | null; defaultOn: boolean }>({ loaded: !canRead, status: null, defaultOn: false });

  useEffect(() => {
    if (!canRead) return;
    let live = true;
    Promise.all([getStatus(api).catch(() => null), getDefaultUseSavedLogins(api).catch(() => false)]).then(([status, defaultOn]) => {
      if (live) setState({ loaded: true, status, defaultOn });
    });
    return () => {
      live = false;
    };
  }, [api, canRead]);

  const why = state.loaded ? unavailableReason(state.status, canRead) : null;
  const available = state.loaded && why === null;
  const idReason = available ? identityReason(state.status) : null;
  const cardReason = available ? cardsReason(state.status) : null;
  return { loaded: state.loaded, available, reason: why?.reason ?? null, fixTo: why?.fixTo ?? null, defaultOn: state.defaultOn, identityAvailable: available && idReason === null, identityReason: idReason, cardsAvailable: available && cardReason === null, cardsReason: cardReason };
}
