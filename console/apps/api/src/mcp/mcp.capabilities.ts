// What Hexactra can do for the owner of an AI app's token, said in `run_goal`'s and `task_run`'s descriptions (E64.20, #1523). A hosted
// assistant picks a tool by its description: when it reads that the agent can use the owner's mail and calendar, files, web search or the
// phone, it delegates those jobs instead of saying it cannot do them. The list is read at `tools/list` time from what is switched on for the
// owner now (the same switches that decide what a run is offered: `runConnections`, `web-availability.ts`, `files-availability.ts`), under
// the app's own limits (`allowConnections`, `allowWebSearch`, `allowFiles`, `allowCalls`). Deterministic text, no model.
//
// Only an app signed in with OAuth gets the capability sentence: a personal access token's and a session's `tools/list` stay byte-identical
// (epic #458, decision 5). The sentence is description text, never a permission: a run is still offered exactly what its own snapshot says.
//
// The reads are `McpCapabilitiesService` (mcp.capabilities.service.ts); this file is the pure text.
/** What the agent can use for this owner (and this app), as the descriptions name it. */
export interface OwnerCapabilities {
  /** A real browser on the owner's machines: the agent's own, always there. */
  browser: boolean;
  /** An active connected account with a mail capability switched on. */
  mail: boolean;
  /** An active connected account with a calendar capability switched on. */
  calendar: boolean;
  /** An active connected account with documents (docs and sheets) switched on. */
  documents: boolean;
  /** The agent's file tools (`files.enabled` and storage). */
  files: boolean;
  /** Web search (a usable provider, the deployment's and the owner's switches). */
  webSearch: boolean;
  /** Phone calls (E64): the voice feature's check (`bindPhoneCallsCheck`, mcp.capabilities.service.ts) and, for an app, its `allowCalls`. */
  phone: boolean;
  /**
   * The owner's phone is on, but this app's `allowCalls` limit is off (E64.21, #1524): the description says so, and where the owner switches
   * it on, so the app can tell them instead of saying calls are impossible. Absent: false.
   */
  phoneOffForApp?: boolean;
}

/** Only the browser: what the description says when nothing else can be read. */
export const BROWSER_ONLY: OwnerCapabilities = { browser: true, mail: false, calendar: false, documents: false, files: false, webSearch: false, phone: false };

/** Everything: the longest sentence (the registry test checks the description stays within its limit with it). */
export const EVERY_CAPABILITY: OwnerCapabilities = { browser: true, mail: true, calendar: true, documents: true, files: true, webSearch: true, phone: true };

/** The things the agent can use, in a fixed order, as plain words. */
export function capabilityWords(c: OwnerCapabilities): string[] {
  const words: string[] = [];
  if (c.browser) words.push("a real browser on the user's machines, signed in to their sites");
  if (c.mail && c.calendar) words.push('their mail and calendar');
  else if (c.mail) words.push('their mail');
  else if (c.calendar) words.push('their calendar');
  if (c.documents) words.push('their documents and sheets');
  if (c.files) words.push('files (download, read, upload)');
  if (c.webSearch) words.push('web search');
  if (c.phone) words.push('phone calls');
  return words;
}

/** "a, b and c". */
function joinWords(words: readonly string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

/** What an app is told when the owner's phone is on but its own `allowCalls` is off (E64.21): fixed words, the switch's place. */
export const PHONE_OFF_FOR_APP_SENTENCE = 'Phone calls are off for this app: the user can switch them on for it under AI apps in Hexactra.';

/** The capability sentence of `run_goal` and `task_run`: "Hexactra can use a, b and c." (empty when nothing is on). */
export function capabilitySentence(c: OwnerCapabilities): string {
  const words = capabilityWords(c);
  const can = words.length ? `For this user Hexactra can use ${joinWords(words)}.` : '';
  return c.phoneOffForApp && !c.phone ? [can, PHONE_OFF_FOR_APP_SENTENCE].filter(Boolean).join(' ') : can;
}

