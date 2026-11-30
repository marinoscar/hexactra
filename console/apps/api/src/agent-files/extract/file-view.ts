// Viewing a stored file's pages (E58.18, #1247): the one entry the rest of the API uses for `file_view`. It decides the renderer from the
// file's sniffed content type, reads at most the input limit of bytes out of storage, and hands them to a render thread of its own
// (`view-host.ts`), bounded in time and memory and with no network. It takes the same turns as the text extraction threads (`slot`), so
// many views at once cannot hold many files in memory. The file is never written to disk, and its pictures go back to the caller only.
import { head, slot, type FileToRead } from './file-text';
import { isExtractError } from './types';
import { DEFAULT_VIEW_LIMITS, runView, type ViewLimits } from './view-host';
import { ViewError, viewKindOf, type ViewDebug, type ViewRequest, type ViewResult } from './view-types';

export interface ViewFileInput {
  /** Opens the stored file. Called once, after a turn is free. What it throws is rethrown as it is (the store's own errors). */
  open: () => Promise<FileToRead>;
  range: Pick<ViewRequest, 'pageFrom' | 'pageTo' | 'images'> & Partial<Pick<ViewRequest, 'maxEdge' | 'maxBytes' | 'pageChars'>>;
  /** The largest file rendered, in bytes. */
  maxInputBytes: number;
  limits?: Partial<ViewLimits>;
  signal: AbortSignal;
  /** For the tests: what the thread did. */
  onDebug?: (debug: ViewDebug) => void;
}

/** What a picture may be: what a vision model reads well (the files toolset's `FILE_VIEW_IMAGE`), and a page's text layer. */
export const VIEW_IMAGE = { maxEdge: 1600, maxBytes: 4 * 1024 * 1024, pageChars: 6_000 } as const;

/** The pages of a stored file as pictures and text. Throws `ViewError` with a closed code; a store error from `open` is rethrown. */
export async function viewFile(input: ViewFileInput): Promise<ViewResult> {
  const limits: ViewLimits = { ...DEFAULT_VIEW_LIMITS, ...input.limits };
  let release: () => void;
  try {
    release = await slot(input.signal);
  } catch {
    throw new ViewError('ABORTED');
  }
  try {
    const file = await input.open();
    const kind = viewKindOf(file.contentType);
    if (!kind) {
      file.stream.destroy();
      throw new ViewError('NOT_VIEWABLE');
    }
    if (file.size > input.maxInputBytes) {
      file.stream.destroy();
      throw new ViewError('TOO_LARGE_TO_VIEW');
    }
    let bytes: Uint8Array;
    try {
      const got = await head(file.stream, input.maxInputBytes, input.signal);
      if (got.cut) throw new ViewError('TOO_LARGE_TO_VIEW');
      bytes = got.bytes;
    } catch (e) {
      if (isExtractError(e) && e.code === 'ABORTED') throw new ViewError('ABORTED');
      throw e;
    }
    const request: ViewRequest = { kind, maxEdge: VIEW_IMAGE.maxEdge, maxBytes: VIEW_IMAGE.maxBytes, pageChars: VIEW_IMAGE.pageChars, ...input.range };
    return await runView(bytes, request, limits, input.signal, input.onDebug);
  } finally {
    release();
  }
}
