// The pages of a stored file as pictures (E58.18, #1247): what `file_view` asks the host for, so the model SEES a PDF's pages or an image the
// way a chat assistant does (layout, tables, totals, scans and photos), with the page's text layer beside it when it has one.
//
// What a correct implementation guarantees:
//   * the type is decided from the stored file's sniffed content type, never from its name;
//   * the file is rendered in a bounded thread (a size, a time and a memory limit) with no network: nothing in it is executed or fetched
//     (no script, no form action, no remote font, no external reference), and no native program and no browser is started;
//   * at most `range.pageTo - range.pageFrom + 1` pages come back, each image at most `FILE_VIEW_IMAGE.maxEdge` pixels on its long edge;
//   * with `images: false` no picture is made: only the text layer (a model that takes no images);
//   * every failure is a `FileToolError` with a closed code; no text of the file, of a renderer or of the storage reaches the caller.

/** What a file was viewed as. */
export const FILE_VIEW_KINDS = ['pdf', 'image'] as const;
export type FileViewKind = (typeof FILE_VIEW_KINDS)[number];

/** The pictures a host makes: what a vision model reads well without wasting tokens. */
export const FILE_VIEW_IMAGE = { maxEdge: 1600, maxBytes: 4 * 1024 * 1024 } as const;

/** The pages a call asks for, from 1. An image file has one page. */
export interface FileViewRange {
  pageFrom: number;
  pageTo: number;
  /** False: the model takes no images; only the text layer is returned. */
  images: boolean;
}

export interface FileViewImage {
  mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
  /** The picture, base64. Never stored, never logged: it goes to the next model input and nowhere else. */
  base64: string;
  width: number;
  height: number;
}

export interface FileViewPage {
  /** From 1. */
  page: number;
  /** Null with `images: false`. */
  image: FileViewImage | null;
  /** The page's text layer, unmasked (the tool masks it); null when it has none (a scan, a photo). */
  text: string | null;
}

export interface FileViewResult {
  kind: FileViewKind;
  /** How many pages the file has (1 for an image). */
  total: number;
  /** The pages viewed, in order: those of the range that exist. */
  pages: FileViewPage[];
}

/** How many pages a run may view. */
export interface FileViewLimits {
  /** In one call. */
  callPages: number;
  /** Over the whole run (`files.viewPagesPerRun`). */
  runPages: number;
}

export interface FileViewPort {
  /** The limits in force. */
  limits(): Promise<FileViewLimits>;
  /** `file` is a handle or the store's id. Ended by `signal` (the owner's Stop). */
  render(file: string, range: FileViewRange, opts: { signal: AbortSignal }): Promise<FileViewResult>;
}

/** The defaults a host uses when it has no limit of its own; also the most one call ever views, and the pages a call views by default. */
export const DEFAULT_FILE_VIEW_LIMITS: FileViewLimits = { callPages: 10, runPages: 20 };
export const FILE_VIEW_DEFAULT_PAGES = 5;
