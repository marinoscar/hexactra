// A fake of the upload port (E57.16, #1150): a page with a file field in memory, over the fake store. It keeps every call in order, what
// is staged now and what the page holds, so a test can read back that the gates came first, that the intent was written before the page
// was touched, and that nothing staged outlives the call.
import { FileToolError, type FileToolErrorCode } from '../errors';
import type { FilesContext } from '../context';
import type { FileView, ResolvedUploadTarget, StagedUpload, UploadMechanism, UploadOutcome, UploadPagePort, UploadPoint, UploadPort, UploadTarget, UploadTargetFacts } from '../ports';
import type { FakeFile, FakeFileStore } from './fake-files';

export type FakeUploadCall =
  | { method: 'url' | 'confirms' }
  | { method: 'resolve'; arg: UploadTarget }
  | { method: 'describe'; arg: UploadPoint }
  | { method: 'stage'; arg: readonly string[] }
  | { method: 'act'; arg: { target: UploadPoint; files: string[]; timeoutMs: number } }
  | { method: 'release'; arg: string[] }
  | { method: 'settled'; arg: { decision: unknown; seqBefore: number; tool: string } };

/** What the fake page received in one upload: the names and hashes of the files, as a site's server would see them. */
export interface FakeReceived {
  target: UploadPoint;
  files: { name: string; size: number; sha256: string }[];
}

export class FakeUpload implements UploadPort {
  calls: FakeUploadCall[] = [];
  /** The address of the active tab. Null: it cannot be read. */
  pageUrl: string | null = 'https://forms.example.test/apply';
  /** False: the run has no browser yet. */
  hasPage = true;
  /** Whether the task asks for confirmation before commitments. */
  confirm = false;
  /** What the page says about each target (by selector, or `x,y`); a target not listed cannot be described. */
  facts = new Map<string, UploadTargetFacts>();
  /** The marks of the latest screenshot: number to its center. */
  marks = new Map<number, { x: number; y: number }>();
  mechanism: UploadMechanism = 'input';
  fieldAccepts: string | null = null;
  verified = true;
  /** The files staged and not released yet, by handle. Empty after every call. */
  staged = new Set<string>();
  /** Every upload the page took, oldest first. */
  received: FakeReceived[] = [];
  /** How long `stage` and `act` take, in ms: a Stop test sets it. */
  latencyMs = 0;
  /** Called when `act` starts, before it answers: a test reads the run's steps here. */
  onAct: (() => void | Promise<void>) | null = null;
  /** With `leavesAfter`, an `act` that fails still put the files on the page (an outcome nobody confirmed). */
  setsBeforeFailing = false;
  private stageFailures: FileToolErrorCode[] = [];
  private actFailures: (FileToolErrorCode | Error)[] = [];

  constructor(readonly store: FakeFileStore) {}

  failStage(code: FileToolErrorCode): this {
    this.stageFailures.push(code);
    return this;
  }

  /** The next `act` throws this code, or this error (an error that is not a code: the outcome is then not known). */
  failAct(code: FileToolErrorCode | Error): this {
    this.actFailures.push(code);
    return this;
  }

  private wait(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new FileToolError('ABORTED'));
    if (this.latencyMs <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(t);
        reject(new FileToolError('ABORTED'));
      };
      const t = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, this.latencyMs);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private key(point: UploadPoint): string {
    return 'selector' in point ? point.selector : `${point.x},${point.y}`;
  }

  page: UploadPagePort = {
    open: () => this.hasPage,
    url: async () => {
      this.calls.push({ method: 'url' });
      return this.pageUrl;
    },
    resolve: (_ctx: FilesContext, target: UploadTarget): ResolvedUploadTarget | null => {
      this.calls.push({ method: 'resolve', arg: target });
      if (!('mark' in target)) return { point: target, box: 'x' in target ? { x: target.x, y: target.y } : null, known: null };
      const center = this.marks.get(target.mark);
      return center ? { point: center, box: center, known: { label: `mark ${target.mark}`, role: 'button', tag: 'button' } } : null;
    },
    confirms: () => {
      this.calls.push({ method: 'confirms' });
      return this.confirm;
    },
    describe: async (_ctx: FilesContext, point: UploadPoint) => {
      this.calls.push({ method: 'describe', arg: point });
      return this.facts.get(this.key(point)) ?? null;
    },
    settled: async (_ctx: FilesContext, decision: unknown, seqBefore: number, tool: string) => {
      this.calls.push({ method: 'settled', arg: { decision, seqBefore, tool } });
    },
  };

  async stage(req: { files: readonly string[]; signal: AbortSignal }): Promise<StagedUpload> {
    this.calls.push({ method: 'stage', arg: req.files });
    await this.wait(req.signal);
    const fail = this.stageFailures.shift();
    if (fail) throw new FileToolError(fail);
    // The store's own rules: a file that is not there or expired is refused before anything is staged.
    const files: FileView[] = [];
    for (const ref of req.files) files.push(await this.store.info(ref));
    if (new Set(files.map((f) => f.name)).size !== files.length) throw new FileToolError('UPLOAD_SAME_NAME');
    for (const f of files) this.staged.add(f.handle);
    return { files, token: files.map((f) => f.handle) };
  }

  async act(req: { staged: StagedUpload; target: UploadPoint; signal: AbortSignal; timeoutMs: number }): Promise<UploadOutcome> {
    const handles = req.staged.files.map((f) => f.handle);
    this.calls.push({ method: 'act', arg: { target: req.target, files: handles, timeoutMs: req.timeoutMs } });
    await this.onAct?.();
    const take = () => {
      const files = req.staged.files.map((f) => this.store.files.find((x) => x.handle === f.handle) as FakeFile);
      this.received.push({ target: req.target, files: files.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256 })) });
    };
    try {
      await this.wait(req.signal);
    } catch (e) {
      if (this.setsBeforeFailing) take();
      throw e;
    }
    const fail = this.actFailures.shift();
    if (fail) {
      if (this.setsBeforeFailing) take();
      throw typeof fail === 'string' ? new FileToolError(fail) : fail;
    }
    // A file that was released before the browser read it would not be there: the order is the tool's to keep.
    if (handles.some((h) => !this.staged.has(h))) throw new FileToolError('UPLOAD_TRANSFER_FAILED');
    take();
    return { set: handles.length, mechanism: this.mechanism, fieldAccepts: this.fieldAccepts, verified: this.verified };
  }

  async release(staged: StagedUpload): Promise<void> {
    const handles = staged.files.map((f) => f.handle);
    this.calls.push({ method: 'release', arg: handles });
    for (const h of handles) this.staged.delete(h);
  }
}
