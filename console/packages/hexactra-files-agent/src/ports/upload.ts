// The upload port (E57.16, #1150): a stored file put on the page the run's browser is on, the way a person's pick does. The host binds it
// to agent storage and to the run's browser session; this package never sees a byte, a node path, a storage key or a transfer.
//
// The order of an upload, which `runUpload` (`../upload.ts`) keeps:
//   page.*      what the gates read, from the browser itself: where the page is, and what the target is
//   stage       each file is checked (the owner's, ready, not expired) and its bytes are made ready for the browser's machine
//   act         the browser puts the staged files on the target and says how
//   release     always, once the action settled: nothing of the staging outlives the call
import type { FilesContext } from '../context';
import type { FileView } from './store';

/** The target as a tool names it: a CSS selector, a numbered mark of the latest screenshot, or a point of the viewport in CSS pixels. */
export type UploadTarget = { selector: string } | { mark: number } | { x: number; y: number };

/** The target as the browser takes it: a mark is resolved to the point at its center. */
export type UploadPoint = { selector: string } | { x: number; y: number };

/** What the page said about a target, for the risk gate (the browser toolset's `TargetFacts`, by shape). */
export interface UploadTargetFacts {
  label?: string | null;
  role?: string | null;
  tag?: string | null;
  inputType?: string | null;
  formAction?: string | null;
}

/** A target the browser can act on. `box` is where it is on the screen, for the run page. */
export interface ResolvedUploadTarget {
  point: UploadPoint;
  box: { x: number; y: number; w?: number; h?: number } | null;
  /** What the run already knows about the target (the mark's own role and text): the gate's fallback when the page cannot be asked. */
  known: UploadTargetFacts | null;
}

/**
 * What the gates of an upload read, from the browser itself and never from the model's words. Every method takes the call's context: the
 * host reads the run's browser, marks and opt-ins from it. None of them is an action: no step, no budget.
 */
export interface UploadPagePort {
  /** False while the run has no browser yet: there is no page to upload to, and nothing here may open one. */
  open(ctx: FilesContext): boolean;
  /** The address of the active tab, as the browser reports it. Null: it could not be read. */
  url(ctx: FilesContext): Promise<string | null>;
  /** The target for the browser. Null: a mark that is not on the latest screenshot. */
  resolve(ctx: FilesContext, target: UploadTarget): ResolvedUploadTarget | null;
  /** Whether the task asks for confirmation before commitments, now (as for a click). False: nothing is read from the page for the risk gate. */
  confirms(ctx: FilesContext): boolean;
  /** What the page says about the target. Null: the page cannot be asked (a failure, a cross-origin frame). */
  describe(ctx: FilesContext, point: UploadPoint): Promise<UploadTargetFacts | null>;
  /**
   * After the action: the owner's approval the risk gate let the call through on is spent, or the saved approval's use is recorded, exactly
   * as after a click. `decision` is what the risk gate left for the call; `seqBefore` is the run's last step before it.
   */
  settled(ctx: FilesContext, decision: unknown, seqBefore: number, tool: string): Promise<void>;
}

/** How the browser put the files on the page (#1149). */
export const UPLOAD_MECHANISMS = ['input', 'chooser', 'drop', 'native_chooser'] as const;
export type UploadMechanism = (typeof UPLOAD_MECHANISMS)[number];

/** Files made ready for the browser's machine. `token` is the host's own (its transfers): the tools hand it back and never read it. */
export interface StagedUpload {
  /** The staged files, in the order asked. */
  files: FileView[];
  token: unknown;
}

export interface UploadOutcome {
  /** How many files the page's field holds. */
  set: number;
  mechanism: UploadMechanism;
  /** The field's `accept` attribute (text of the page), when it has one. */
  fieldAccepts: string | null;
  /** False: nothing could be read back from the page to confirm it. */
  verified: boolean;
}

/**
 * Guarantees of a correct implementation:
 * - `stage` reaches only the files of the run's owner (for a benchmark trial, the trial's own). A file that is not there, not ready or
 *   expired throws `FILE_NOT_FOUND` or `FILE_EXPIRED`; two files with one name throw `UPLOAD_SAME_NAME`; nothing is left behind when it
 *   throws (what it had staged is released). It sends nothing to the page.
 * - `act` asks the browser once and never retries. It throws a `FileToolError`: a code of the upload table for a failure that certainly
 *   put nothing on the page, `UPLOAD_UNKNOWN` when the files may or may not have been put there (no answer in time, a broken connection),
 *   `ABORTED` when the signal cut the wait (the outcome is then not known either).
 * - `release` never throws, and may be called after any outcome of `act`.
 * - No byte, hash, node path or text of the page is returned or thrown, except `fieldAccepts`.
 */
export interface UploadPort {
  page: UploadPagePort;
  stage(req: { files: readonly string[]; signal: AbortSignal }): Promise<StagedUpload>;
  act(req: { staged: StagedUpload; target: UploadPoint; signal: AbortSignal; timeoutMs: number }): Promise<UploadOutcome>;
  release(staged: StagedUpload): Promise<void>;
}
