// The context the app's own tool families (saved logins, identity details, cards, memories) are written against: the browser context, plus the
// collaborators an app tool may use. These tools live in the host layer because they reach console services; they are still tools: they take
// everything from the context and import neither the loop nor another tool.
import type { SaveUnavailableCode } from '../sign-in-reason';
import type { FabricSession } from '../fabric-session';
import type { RunConnectionsInfo } from './connections/memory';
import type { BrowserExt } from '@marinoscar/hexactra-browser-agent/context';
import type { RunContext } from '@marinoscar/hexactra-agent';
import type { FilesHostExt } from '@marinoscar/hexactra-files-agent';
import type { WebHostExt } from '@marinoscar/hexactra-web-agent';
import type { VoiceHostExt } from '@marinoscar/hexactra-voice-agent';
import type { UsedSavedCard } from '../saved-cards';
import type { UsedSavedIdentity } from '../saved-identity';
import type { UsedSavedLogin } from '../saved-logins';
import type { HostDeps } from './deps';
import type { RunMemory } from './run-memory';

/** What the run keeps about the saved secrets it used (the columns `runs.used_saved_*`): labels and brands, never a value. */
export interface UsedSaved {
  logins: UsedSavedLogin[];
  identity: UsedSavedIdentity[];
  cards: UsedSavedCard[];
}

export interface HostExt extends BrowserExt, WebHostExt, FilesHostExt, VoiceHostExt {
  d: HostDeps;
  db: ReturnType<HostDeps['prisma']['forUser']>;
  /** The fabric session of the run: the saved-secret tools call the provider operations of the browser host through it. */
  fabric: { session: FabricSession; sessionId(): string };
  /** The run row's task and chat facts the app's tools read. */
  run: {
    task: { unattendedPayments: string | null; parameters?: unknown } | null;
    inputs: unknown;
    origin?: string | null;
    clientName?: string | null;
  };
  /** The AI app that started the run, as named to a provider. */
  clientLabel: string;
  /** Not started from a chat: a schedule, the API, MCP, a task run with nobody in a thread. */
  unattended: boolean;
  /** The AI app asks before purchases (#464). */
  appConfirmsPurchases: boolean;
  /**
   * The second run of a paired comparison (E62.12, #1407): every commit-class step (send, payment, upload, account write) asks the owner,
   * and no saved approval covers it. From `dm_comparisons` only. Absent: as before.
   */
  asksEveryCommit?: boolean;
  used: UsedSaved;
  /** The connections this run may use (E39.7), fixed at its start. */
  connections: RunConnectionsInfo;
  /** The saved-secret tool families this run is offered. */
  flags: { savedLogins: boolean; savedIdentity: boolean; savedCards: boolean; saveLogin: boolean; passkeys: boolean; savedLoginsState?: string | null; saveLoginWhy?: SaveUnavailableCode | null };
}

export type HostContext = RunContext<RunMemory, HostExt>;
