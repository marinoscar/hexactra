// Account work done in the browser (E41.5, #702): the webmail, calendar, files and contacts sites of the providers the owner can connect. A run that
// visited one of them in the browser, while it had no connection of that provider for that kind of work, could have used the owner's account
// instead: the owner is told so after the run (never the model, and nothing changes by itself). A small fixed list; a pure function.

export type AccountService = 'mail' | 'calendar' | 'files' | 'contacts';
export interface AccountHost {
  provider: 'google' | 'microsoft';
  service: AccountService;
  /** What the owner reads: "Google Mail". */
  name: string;
}

const HOSTS: Record<string, AccountHost> = {
  'mail.google.com': { provider: 'google', service: 'mail', name: 'Google Mail' },
  'calendar.google.com': { provider: 'google', service: 'calendar', name: 'Google Calendar' },
  'docs.google.com': { provider: 'google', service: 'files', name: 'Google Docs' },
  'drive.google.com': { provider: 'google', service: 'files', name: 'Google Drive' },
  'sheets.google.com': { provider: 'google', service: 'files', name: 'Google Sheets' },
  'contacts.google.com': { provider: 'google', service: 'contacts', name: 'Google Contacts' },
  'outlook.live.com': { provider: 'microsoft', service: 'mail', name: 'Outlook' },
  'outlook.office.com': { provider: 'microsoft', service: 'mail', name: 'Outlook' },
  'outlook.office365.com': { provider: 'microsoft', service: 'mail', name: 'Outlook' },
  'onedrive.live.com': { provider: 'microsoft', service: 'files', name: 'OneDrive' },
  'www.office.com': { provider: 'microsoft', service: 'files', name: 'Microsoft 365' },
  'm365.cloud.microsoft': { provider: 'microsoft', service: 'files', name: 'Microsoft 365' },
};

/** The account site a URL is on, or null. `*.sharepoint.com` is Microsoft files (OneDrive for work). */
export function accountHostOf(url: string): AccountHost | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (HOSTS[host]) return HOSTS[host]!;
  if (host.endsWith('.sharepoint.com')) return { provider: 'microsoft', service: 'files', name: 'OneDrive' };
  return null;
}

/** The distinct account sites among the URLs a run visited, in first-visit order. */
export function accountHostsVisited(urls: readonly string[]): AccountHost[] {
  const out: AccountHost[] = [];
  for (const u of urls) {
    const h = accountHostOf(u);
    if (h && !out.some((o) => o.provider === h.provider && o.service === h.service)) out.push(h);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------
// E58.20 (#1254): the owner's own account apps are not opened in the browser when a connected account can do the work. The node's
// Chrome is not signed in to that account as the owner (in the owner's run abc58988 it was another Google account: "Access Denied"),
// and the account tools do the same work without the page. The goal can still ask for the browser in so many words.

/** The account tools for each kind of work, named in the answer. */
const ACCOUNT_TOOLS: Record<AccountService, string> = {
  mail: 'mail_search, mail_read, mail_draft and mail_send',
  calendar: 'calendar_list, calendar_create_event and calendar_update_event',
  files: 'docs_search, docs_read, sheet_read, sheet_append_rows, sheet_update, folder_create, file_upload and file_trash',
  contacts: 'contacts_search',
};

/** A sentence that refuses something ("Don't open Google Sheets in the browser") asks for nothing. */
const NEGATED = /\b(?:don['\u2019]?t|do not|never|not|no)\b/i;
const IN_BROWSER = /\b(?:in|with|using|through|via|from)\s+(?:the\s+|a\s+|my\s+)?(?:web\s+)?browser\b/i;
const OPEN_VERB = /\b(?:open|go to|visit|browse|navigate to|load)\b/i;

/**
 * Whether the goal itself asks for the browser (E58.20, narrowed in E58.23): a sentence that says "in the browser" (or "with the web
 * browser"), or one that asks to open, visit or go to the site's address. A link the goal only gives (a Drive folder "for every Drive tool
 * call") is not a request to browse, and a sentence that refuses ("Don't open Google Sheets in the browser") asks for nothing.
 */
export function goalAsksForBrowser(goal: string, url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  for (const sentence of goal.split(/(?<=[.!?])\s+|\n+/)) {
    if (NEGATED.test(sentence)) continue;
    if (IN_BROWSER.test(sentence)) return true;
    const at = sentence.toLowerCase().indexOf(host);
    if (at >= 0 && OPEN_VERB.test(sentence.slice(0, at))) return true;
  }
  return false;
}

/** What `navigate` answers instead of opening an account site a connected account covers. */
export function accountAppText(site: AccountHost, label: string): string {
  return `Not opened: ${site.name} is the owner's own account, and it is connected as "${label}". Do this with the account tools (${ACCOUNT_TOOLS[site.service]}), not the browser: the browser is not signed in to that account as the owner. Open it in the browser only if the goal says to.`;
}
