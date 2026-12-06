// The context the browser tools are written against (E38.5): the harness context, a memory with the browser's fields, and the browser
// toolset's own state and hooks. The host builds it; the tools reach the page, the site list and the gates only through it.
import type { BusyMemory, SignInRetryHandle, StuckSignInMemory } from './busy';
import type { z } from 'zod';

import type { GateTarget, HarnessMemory, Observation, ResultField, RunContext } from '@marinoscar/hexactra-agent';
import type { AccountHost } from './account-hosts';
import type { BrowserPort, DownloadStarted } from './browser-port';
import type { ScreenshotWindow } from './context-settings';
import type { TargetFacts } from './policy';
import type { SignInBlockedMemory, SignInTypingMemory } from './sign-in-typing';
import type { Screen, ScreenMark, ScreenView } from './vision';

/** What the browser toolset keeps in `runs.transcript`, beside the harness's fields. Never secrets. */
/**
 * Where the page is, from the page check after an action (E54.2). With plans of actions (E58.27) also the open dialog's name and what the page
 * announced (`[role=alert]`, an assertive live region): the site's words, quoted to the model as data.
 */
export interface PagePlace {
  url: string;
  title: string;
  dialogs: number;
  dialog?: string;
  alert?: string;
}

export interface BrowserMemory extends HarnessMemory {
  /** A secret handoff whose value `type_handoff_secret` may type (once). */
  secretHandoffId?: string | null;
  /** The sensitive task parameter (#552) whose secret request is open, by key. */
  askingParam?: string | null;
  /** The secret handoff holding each sensitive task parameter's value (#552), by key. */
  paramSecrets?: Record<string, string>;
  /** The screen the next round shows the model (default: the page). */
  look?: Screen | null;
  /** Digests of the screenshots last shown to the model (never the images, #406). */
  shots?: string[];
  /** A page still loading after a submit (E58.9): its host, the time waited and whether the run retried. Null when no page is busy. */
  busy?: BusyMemory | null;
  /** The browser extension version the trace last noted (E58.14). */
  extension?: string;
  /** E59.19: the selectors of checkboxes this run ticked (newest last): a later click on one still ticked is not sent. */
  ticked?: string[];
  /** E58.25: whether the sign-in the owner last gave was typed with the page's check (absent until a sign-in card). */
  signInTyping?: SignInTypingMemory;
  /** E58.28: a saved login was typed and checked, and its sign-in was blocked by a dialog over Sign in or a page that kept loading. */
  signInBlocked?: SignInBlockedMemory;
  /** E59.11: a sign-in that kept loading after its submit: the site, the waits and what the harness did (the evidence of `site_blocked_signin`). */
  stuckSignIn?: StuckSignInMemory;
}

/** What the browser tools learned about the page, for the length of one job. */
export interface BrowserState {
  /** What observe_elements last said about each selector: the gate's fallback facts when the page cannot be asked (#550). */
  labels: Map<string, TargetFacts>;
  /** The numbered marks of the last page screenshot. */
  marks: Map<number, ScreenMark>;
  /** The last screen the model was shown. */
  view: ScreenView | null;
  /** E54.2: where the page was at the last page check, when the policy asks for `delta` results. */
  place?: PagePlace | null;
  /** E54.3: the page check taken just before the last page screenshot, and what that round told the stall detector. */
  shotDigest?: string | null;
  shotPage?: Observation['page'];
  /** E58.25: the selectors clicked in this job, newest last (a wait for one of them that is gone returns early). */
  clicked?: string[];
  /** E59.11: the sign-in a saved login typed in this job, which the harness retries itself when its page keeps loading. */
  signIn?: SignInRetryHandle;
}

/** The sites the run may open: the task's list and the AI app's list. A URL must pass both. */
export interface SiteList {
  allowed(url: string): boolean;
  /** How the model reads the list: "shop.example.test; the app's: …". Empty when any site is allowed. */
  text: string;
}

/**
 * Inputs filled from a provider (an identity detail, a saved login's password) are never read back (E37.6): the harness has no idea
 * which they are, so the host tells the toolset. `NO_MASKING` is the answer of a run that fills nothing.
 */
export interface ReadMasking {
  /** The selectors filled from a provider on the page now on screen; [] without a call when nothing was filled. */
  filledNow(): Promise<string[]>;
  /** What a read of `selector` returns when it is a filled input or holds one: the marker, else null. */
  maskedText(selector: string, filled: string[]): Promise<string | null>;
  maskElements(elements: Array<Record<string, unknown>>, filled: string[]): Promise<Array<Record<string, unknown>>>;
  /** Whether a script's result could read a filled input's value: the value is then hidden. */
  hidesScript(script: string): boolean;
  /** What stands in for a value the model must not read. */
  marker: string;
  /** Runs `fn` (a screenshot) with every filled input covered; nothing is captured if the cover cannot be drawn. */
  covered<T>(fn: (covered: string[]) => Promise<T>): Promise<T>;
  /** Whether something filled or typed into a frame is on the page: a desktop picture could not cover it. */
  anyCoverable(): Promise<boolean>;
  /** The view with the marks of the covered inputs masked. */
  maskView(view: ScreenView, covered: string[]): Promise<ScreenView>;
}

export const NO_MASKING: ReadMasking = {
  filledNow: async () => [],
  maskedText: async () => null,
  maskElements: async (els) => els,
  hidesScript: () => false,
  marker: '[filled from your saved details]',
  covered: (fn) => fn([]),
  anyCoverable: async () => false,
  maskView: async (view) => view,
};

/** What the host adds around a click and around risk: a saved card's approval, and reasons to confirm beyond the task's own. */
export interface BrowserHooks {
  /** An approval besides the owner's confirmation covers this target (a saved card's approval for its pay button). */
  covers?(target: GateTarget): boolean;
  /** Before a click such an approval covers: its intent is saved first. True: `payEnd` follows. */
  payBegin?(target: GateTarget | null): Promise<boolean>;
  /** After that click: whether it was carried out. */
  payEnd?(carriedOut: boolean): Promise<void>;
  /** A saved approval of the owner must not apply to this target (a payment that may have happened, an unknown attempt, an app that asks first). */
  savedApprovalBlocked?(target: GateTarget): boolean;
  /**
   * E62.12 (#1407): the run must ask the owner before EVERY commit-class step, and no saved approval covers one (the second run of a paired
   * comparison, which the host reads from its own records, never from the model or a page). A gated click asks whatever the task's
   * confirmation setting, and a file upload to the page is a commit that asks too. Absent or false: nothing changes.
   */
  asksEveryCommit?(): boolean;
  /** The owner's own secret was typed with `type_handoff_secret` (not a task parameter): remember which sign-in, so it can be offered for saving. */
  secretTyped?(info: { handoffId: string }): Promise<void>;
  /**
   * An action started downloads (E57.12, #1146): the host notes them for the run and answers the line the model reads after the action's
   * result ('' for none). Absent (a host without agent files): nothing is added, and an action's result is what it always was.
   */
  downloadsStarted?(started: readonly DownloadStarted[]): string | Promise<string>;
  /**
   * E58.20: the label of the run's connected account that does this kind of work at this provider (mail, calendar, files), or null.
   * Absent (a host without connections): `navigate` opens account sites as it always did.
   */
  accountFor?(site: AccountHost): string | null;
  /**
   * E59.1 (#1292): after an action that may have moved the page (a navigation, a click, a key press, a submit), whether the page is the sign-in
   * page of a site with a learned sign-in routine that the harness runs before the next model call. A note for the model, or null. With a
   * note the turn ends here (the harness signs in between turns, through the run's own tools). Absent (no routine, the Knowledge Graph off):
   * nothing changes.
   */
  signInPage?(): Promise<string | null>;
  /**
   * E59.11 (#1317): restart the profile's browser on its node (the profile and its sign-ins are kept) and leave one blank tab, before the
   * harness retries a sign-in that kept loading. `summary` is the trace's words. Absent (a host that cannot): the retry runs in the browser
   * as it is. Never throws to the run.
   */
  restartBrowser?(): Promise<{ restarted: boolean; summary: string }>;
}

/**
 * What the run must return beside its words (task outputs, E39.5), as the host binds it for a run whose task declared some: the `finish`
 * tool's parameters, how the values it was given are read and checked, and the words kept out of the result. The toolset never reads a
 * type or a rule itself.
 */
export interface OutputsHandle {
  /** The parameters of `finish` for this run: `success`, `result` and `outputs` with exactly the task's keys. */
  parameters: z.ZodTypeAny;
  /** Reads and checks what `finish` was given. `refusal` is the answer when `finish` must be asked again (never when `final`). */
  decide(given: unknown, opts: { attempts: number; final: boolean }): { fields: Record<string, ResultField>; complete: boolean; refusal: string | null; problemKeys: string[] };
  /** The result text with every sensitive value taken out of it. */
  scrub(result: string, given: unknown): string;
  /** How many times `finish` may be refused (the host's rule; the loop asks the same number of times for a missing `finish`). */
  readonly maxAttempts: number;
}

export interface BrowserExt {
  browser: BrowserPort;
  sites: SiteList;
  state: BrowserState;
  shotWindow: ScreenshotWindow;
  /** Most characters of one page observation sent to the model (#406). */
  observationChars: number;
  /** Whether the task asks for confirmation before commitments, now. Read each time: it can turn on mid-run (an unattended sign-in, a typed card). */
  confirmRisky(): boolean;
  /** Sensitive task parameters (#552) `type_handoff_secret` may type by name. */
  sensitiveParams(): { key: string; label: string }[];
  masking: ReadMasking;
  hooks: BrowserHooks;
  /** The task's outputs for this run; null for a run without any (then `finish` is `{ success, result }` as it always was). */
  outputs: OutputsHandle | null;
  /** When the page digest is read again after a click or key press (E52.3); `SETTLE_DELAYS_MS` when absent. Tests pass zeros. */
  settleDelaysMs?: readonly number[];
  /** How a busy page's wait sleeps between checks (E58.9); a timer when absent. Tests pass one that moves a fake clock. */
  busySleep?(ms: number): Promise<void>;
}

export type BrowserContext = RunContext<BrowserMemory, BrowserExt>;
