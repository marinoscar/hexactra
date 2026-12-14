// Why a sign-in card asks the owner (E58.15, #1238). Pure functions and types: no I/O, no clock, no Nest.
//
// The reason is computed on the SERVER from facts it holds (the provider's registration at the run's start, the provider's lookup of
// the page the browser reported, the provider's failure code), never from the model's words. The card shows it above the model's text,
// and says why "Save this sign-in" is not offered when it is not. Nothing here holds a value, a username or a provider token: names,
// hosts and closed codes only.

/** Why no saved login was used: a closed list. */
export const SIGN_IN_REASONS = ['provider_not_connected', 'provider_unavailable', 'no_logins_open_to_agents', 'no_match_for_origin', 'several_matches', 'kill_switch_off'] as const;
export type SignInReasonCode = (typeof SIGN_IN_REASONS)[number];

/** Why the card cannot offer "Save this sign-in": a closed list. */
export const SAVE_UNAVAILABLE_REASONS = ['kill_switch_off', 'not_connected', 'vault_needs_reconnect', 'vault_no_write_scope', 'vault_no_save_feature', 'provider_unavailable', 'not_https', 'never_for_site', 'isolated'] as const;
export type SaveUnavailableCode = (typeof SAVE_UNAVAILABLE_REASONS)[number];

/** A login saved for another address of the same site (same registrable domain): its name and the hosts it is saved for. */
export interface NearMatchLogin {
  name: string;
  /** Hosts of the addresses the login is saved for, of the same registrable domain as the page. */
  savedFor: string[];
}

/** A fix the card links to: a console page (relative) or the owner's Vault (absolute https). */
export interface SignInFix {
  label: string;
  href: string;
}

/** The "Why you're asked" line of a `credentials` card. */
export interface SignInWhy {
  code: SignInReasonCode;
  text: string;
  fix?: SignInFix | null;
}

/** Why the card shows no "Save this sign-in" box. */
export interface SaveUnavailable {
  code: SaveUnavailableCode;
  text: string;
  fix?: SignInFix | null;
}

/** Where the console's own fix lives: Settings → Saved logins. */
export const SECRETS_SETTINGS_HREF = '/settings/secrets';

/** The provider's registration at the run's start (`RegistrationResult`), as a sign-in reason; null when it was registered. */
export function reasonOfRegistration(state: string | null | undefined): SignInReasonCode | null {
  switch (state) {
    case null:
    case undefined:
    case 'registered':
      return null;
    case 'not_enabled':
      return 'kill_switch_off';
    case 'not_connected':
    case 'needs_reconnect':
      return 'provider_not_connected';
    default:
      return 'provider_unavailable';
  }
}

/** A provider failure code of a lookup (`SecretsErrorCode`), as a sign-in reason. */
export function reasonOfFailure(code: string): SignInReasonCode {
  if (code === 'disabled') return 'kill_switch_off';
  if (code === 'unauthorized' || code === 'no_provider' || code === 'provider_required') return 'provider_not_connected';
  return 'provider_unavailable';
}

/**
 * The reason of a lookup: several exact matches, none (then whether the owner has any login open to agents at all, when the provider
 * can tell: `openCount` null means it cannot), or null when exactly one login is saved for this exact address.
 */
export function reasonOfLookup(lookup: { logins: { exact: boolean }[] }, openCount: number | null): SignInReasonCode | null {
  const exact = lookup.logins.filter((l) => l.exact).length;
  if (exact > 1) return 'several_matches';
  if (exact === 1) return null;
  if (lookup.logins.length === 0 && openCount === 0) return 'no_logins_open_to_agents';
  return 'no_match_for_origin';
}

/** The near match the card can offer to fix in one tick: exactly one login of the same site, none for this exact address. */
export function nearMatchOf<T extends { exact: boolean }>(logins: readonly T[]): T | null {
  if (logins.some((l) => l.exact)) return null;
  return logins.length === 1 ? logins[0]! : null;
}

const quote = (s: string) => `'${s.replace(/\s+/g, ' ').trim().slice(0, 80)}'`;
const hostList = (hosts: readonly string[]) => (hosts.length <= 2 ? hosts.join(' and ') : `${hosts.slice(0, 2).join(', ')} and ${hosts.length - 2} more`);

/** The card's "Why you're asked" line. `site` is the page's host as the browser reported it; `provider` the owner's active provider. */
export function whyText(args: { code: SignInReasonCode; site: string | null; provider: 'vault' | 'builtin' | null; near?: readonly NearMatchLogin[]; registration?: string | null }): string {
  const where = args.provider === 'builtin' ? 'your built-in store' : 'Vault';
  const page = args.site ?? 'this page';
  switch (args.code) {
    case 'kill_switch_off':
      return 'Saved logins are switched off for this Hexactra (the administrator\'s switch), so none can be used.';
    case 'provider_not_connected':
      return args.registration === 'needs_reconnect' || args.provider === 'vault'
        ? 'Your Vault connection needs to be connected again, so no saved login could be looked up.'
        : 'You have no place for saved logins connected (Vault or the built-in store), so none could be looked up.';
    case 'provider_unavailable':
      return `${args.provider === 'builtin' ? 'Your built-in store' : 'Your Vault'} could not be reached, so no saved login could be looked up.`;
    case 'no_logins_open_to_agents':
      return `None of your logins in ${where} is open to the agent.`;
    case 'several_matches':
      return `Several saved logins match ${page}: choose one, or sign in here.`;
    case 'no_match_for_origin': {
      const near = args.near ?? [];
      if (near.length === 0) {
        return args.provider === 'builtin'
          ? `No saved login matches ${page}.`
          : `No saved login matches ${page}: none in Vault is saved for this address and open to the agent.`;
      }
      const first = near[0]!;
      const others = near.length > 1 ? ` (and ${near.length - 1} other${near.length > 2 ? 's' : ''})` : '';
      return `No saved login matches ${page}. You have ${quote(first.name)} saved for ${hostList(first.savedFor)}${others}: saved logins are used only on the exact address.`;
    }
  }
}

/** The fix linked from the "Why you're asked" line, when there is one the owner can make. */
export function whyFix(code: SignInReasonCode, provider: 'vault' | 'builtin' | null, vaultAddress: string | null): SignInFix | null {
  if (code === 'provider_not_connected') return { label: 'Connect in Settings → Saved logins', href: SECRETS_SETTINGS_HREF };
  if (code === 'no_logins_open_to_agents' || code === 'no_match_for_origin') {
    if (provider === 'vault' && vaultAddress) return { label: 'Open Vault', href: vaultAddress };
    return { label: 'My saved logins', href: SECRETS_SETTINGS_HREF };
  }
  return null;
}

/** Why "Save this sign-in" is not on the card, in one line with its fix. */
export function saveUnavailableOf(code: SaveUnavailableCode, opts: { storeEnabled?: boolean } = {}): SaveUnavailable {
  const orStore = opts.storeEnabled ? ', or choose the built-in store' : '';
  switch (code) {
    case 'kill_switch_off':
      return { code, text: 'Saving logins is switched off for this Hexactra (the administrator\'s switch).', fix: null };
    case 'not_connected':
      return { code, text: `Nowhere to save this sign-in: connect Vault${opts.storeEnabled ? ' or choose the built-in store' : ''} in Settings → Saved logins.`, fix: { label: 'Settings → Saved logins', href: SECRETS_SETTINGS_HREF } };
    case 'vault_needs_reconnect':
      return { code, text: `Your Vault connection needs to be connected again before it can save logins${orStore}.`, fix: { label: 'Reconnect Vault', href: SECRETS_SETTINGS_HREF } };
    case 'vault_no_write_scope':
      return { code, text: `Your Vault connection can't save logins: reconnect Vault and allow saving${orStore}.`, fix: { label: 'Reconnect Vault', href: SECRETS_SETTINGS_HREF } };
    case 'vault_no_save_feature':
      return { code, text: `Your Vault can't save logins yet (it needs agent contract 1.3): update Vault${orStore}.`, fix: opts.storeEnabled ? { label: 'Settings → Saved logins', href: SECRETS_SETTINGS_HREF } : null };
    case 'provider_unavailable':
      return { code, text: 'Your Vault could not be reached to check whether it can save logins.', fix: null };
    case 'not_https':
      return { code, text: 'Only a sign-in on an https page can be saved.', fix: null };
    case 'never_for_site':
      return { code, text: 'You chose "Never for this site" for saving its logins.', fix: { label: 'Settings → Saved logins', href: SECRETS_SETTINGS_HREF } };
    case 'isolated':
      return { code, text: 'A benchmark trial never saves a sign-in.', fix: null };
  }
}

/** What the `saved_logins` tool tells the model about why nothing usable was found (appended to its answer). */
export function reasonLine(code: SignInReasonCode | null): string {
  return code ? `\nreason: ${code}` : '';
}
