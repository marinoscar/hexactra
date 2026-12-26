// What the Connect dialog and the administrator page say about each provider, independent of the adapter (E39.2, #599).
// PROVISIONAL: follows the decision record of E39.1 (`docs/decisions/connections-auth.md`, itself provisional: derived from
// documentation, no real account tried yet). The adapters (E39.3, E39.4) and the experiments of #598 settle the text.
import type { ConnectionProviderId } from './connections.constants';

export interface ProviderAccountType {
  id: string;
  label: string;
  supported: boolean;
  /** One sentence the owner reads before starting. */
  note: string;
}

export interface ProviderInfo {
  displayName: string;
  accountTypes: readonly ProviderAccountType[];
  /** The administrator's checklist: what to create at the provider before switching it on here. */
  setupSteps: readonly string[];
}

export const PROVIDER_INFO: Record<ConnectionProviderId, ProviderInfo> = {
  google: {
    displayName: 'Google',
    accountTypes: [
      { id: 'personal', label: 'Personal Gmail account', supported: true, note: 'Expected to work once the administrator has published the Google app ("In production"); you will see a "Google has not verified this app" page and must continue through it. While the app is in testing mode Google ends the sign-in after about a week. Documents: with the whole-Drive permission (the default) the agent finds any file or folder in your Drive; if the administrator chose the narrow permission, it can open a file by its link and search only files it created or you picked.' },
      { id: 'workspace', label: 'Google Workspace account', supported: true, note: "You will see the same unverified-app page. Your organization's administrator may have to mark the app as trusted before it works." },
      { id: 'advanced_protection', label: 'Account in Google Advanced Protection', supported: false, note: 'Google allows only verified apps on these accounts.' },
    ],
    setupSteps: [
      'In the Google Cloud console, create a project (or choose one) and enable the Gmail, Google Calendar, Google Docs, Google Sheets, Google Drive and People (contacts) APIs.',
      'Configure the Google Auth Platform (the OAuth consent screen): choose External and set the publishing status to "In production". A project left in testing mode ends every sign-in after about a week. You do not need to submit the app for verification for your own use; users accept an unverified-app warning when they connect.',
      'On the Google Auth Platform\'s Data access page, add the scope https://www.googleapis.com/auth/drive (the whole Drive, the default Drive permission here). Google calls it restricted: an app In production works for your own accounts after the unverified-app warning; in testing mode sign-ins expire every 7 days. Choose "Only files Hexactra created or the owner picked" below instead if your project cannot use a restricted scope.',
      'Create an OAuth client of type "Web application" and add the redirect URI shown on this page. It must be an https address with a public domain name.',
      'Paste the client id and client secret here and switch Google on.',
      'When you connect an account, tick every permission Google lists: an unticked one leaves that capability off. Reading and organizing mail use Google\'s restricted Gmail permissions; for your own accounts the unverified-app page is the only consequence. Use an AI model provider that does not train on API inputs.',
      'Google Workspace only: in the Google Admin console (Security, API controls) mark the client as trusted if your organization blocks unverified apps.',
    ],
  },
  microsoft: {
    displayName: 'Microsoft',
    accountTypes: [
      { id: 'personal', label: 'Personal Microsoft account', supported: true, note: 'Outlook.com, Hotmail and Live accounts. Reading and adding rows to Excel spreadsheets is not supported on a personal OneDrive yet, free time is worked out from the calendar, and video meetings are not available.' },
      { id: 'work_same_tenant', label: 'Work or school account in the same organization as the app', supported: true, note: "Depending on the organization's settings, a user may need an administrator's approval; the administrator can approve for everyone." },
      { id: 'work_other_tenant', label: 'Work or school account of another organization', supported: true, note: 'That organization\'s administrator has to approve the app once; until then the account sees "needs admin approval".' },
    ],
    setupSteps: [
      'In the Microsoft Entra admin center (entra.microsoft.com, formerly Azure Active Directory), open App registrations, New registration. For a company, choose "Accounts in this organizational directory only"; to let any Microsoft account connect, choose "Accounts in any organizational directory and personal Microsoft accounts".',
      'Add the redirect address shown on this page as a Web redirect URI.',
      'Under API permissions, add these Microsoft Graph permissions, all of the type Delegated: offline_access, openid, email, profile, User.Read, Mail.Read, Mail.Send, Mail.ReadWrite, Calendars.Read, Calendars.ReadWrite, Files.Read, Files.ReadWrite, Contacts.Read. Leave out those your people will not use. Do not add application permissions: Hexactra reaches only what each signed-in person can reach.',
      'Copy the application (client) id here, choose who may connect (for a company: its domain or its directory (tenant) id) and save.',
      'Give the app a credential: a certificate generated on this page (recommended for a company), or a client secret (copy its value; it is shown once). Sign-ins stop refreshing when either expires.',
      'Approve the app for the organization with the button on this page, or send the link to your Entra administrator. Without it, people may see "Need admin approval".',
      'Optional: in Enterprise applications, Properties, set "Assignment required" to limit who may connect, and check that your Conditional Access rules let this app sign in.',
      'Switch Microsoft on, save, and press Test app setup.',
    ],
  },
};

/** The kinds of account that work here. E39.14: with one organization set at Microsoft, only its own. */
export function accountTypesOf(provider: ConnectionProviderId, oneOrganization: boolean): readonly ProviderAccountType[] {
  const all = PROVIDER_INFO[provider].accountTypes;
  if (!oneOrganization) return all;
  return all.map((t) => (t.id === 'work_same_tenant' ? { ...t, label: "Your organization's work or school account" } : { ...t, supported: false, note: "Your administrator allows only your organization's accounts here." }));
}
