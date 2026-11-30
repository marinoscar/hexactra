/**
 * The page as a PDF (E57.14, #1148; `docs/decisions/agent-files.md`,
 * section 13).
 *
 * `Page.printToPDF` is a plain command of the debugger: it needs no enabled
 * domain and raises no event. The PDF comes back to the extension, which
 * hands it to Chrome as a download of the session (`chrome.downloads.download`
 * on a `data:` address, attribution rule 1): Chrome writes it into the
 * session's download directory, and the host agent moves it off the node
 * like any download (`downloads_poll`, `download_pull`). It is never
 * returned in the action's result.
 *
 * The PDF is not a trace image: nothing is masked in it. It is a file the
 * owner asked for, kept in agent storage only (`console/docs/files.md`).
 */

import * as cdp from './cdp.js';
import { DownloadError, startDownload } from './downloads.js';

/** How long Chrome gets to print a page. */
export const PRINT_PDF_TIMEOUT_MS = 60_000;
/** The longest stem a page's title gives its PDF, in characters. */
export const PDF_STEM_MAX = 100;
/** The stem of a page with no usable title. */
export const PDF_DEFAULT_STEM = 'page';

export interface PrintPdfOptions {
  landscape: boolean;
  background: boolean;
}

export interface PrintPdfDeps {
  send: typeof cdp.send;
  start: typeof startDownload;
}

/**
 * The file name of a page's PDF: its title, one line, no path separators,
 * at most PDF_STEM_MAX characters, with `.pdf`. A title is text the page
 * controls: this only makes it one short component; the file-name rules of
 * every download are applied to it afterwards (`downloads.ts`).
 */
export function pdfName(title: string | undefined | null): string {
  let stem = String(title ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/[\\/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.pdf$/i, '')
    .trim();
  stem = [...stem].slice(0, PDF_STEM_MAX).join('').replace(/[. ]+$/, '').replace(/^[.~ ]+/, '');
  return `${stem || PDF_DEFAULT_STEM}.pdf`;
}

/** The host of a page's address, when it has one (never the address). */
function pageHost(url: string | undefined): string | null {
  try {
    const u = new URL(url ?? '');
    return /^https?:$/.test(u.protocol) && u.hostname ? u.hostname : null;
  } catch {
    return null;
  }
}

/**
 * `print_pdf`: print the tab to a PDF and start it as a download of
 * `session`. Answers `{ download_id }`; the file is `agent_started`.
 */
export async function printPdf(
  session: string | undefined,
  tab: { id?: number; url?: string; title?: string },
  opts: PrintPdfOptions,
  timeoutMs = PRINT_PDF_TIMEOUT_MS,
  deps: PrintPdfDeps = { send: cdp.send, start: startDownload },
): Promise<{ download_id: number }> {
  if (!session) throw new DownloadError('DOWNLOAD_SESSION_REQUIRED', 'the page is saved for a session; this agent sent none');
  if (tab.id === undefined) throw new DownloadError('DOWNLOAD_FAILED', 'there is no page to save');
  let data: unknown;
  try {
    const printed = await deps.send<{ data?: string }>(
      tab.id,
      'Page.printToPDF',
      { landscape: opts.landscape, printBackground: opts.background, preferCSSPageSize: true, transferMode: 'ReturnAsBase64' },
      Math.max(1_000, timeoutMs),
    );
    data = printed?.data;
  } catch {
    // Chrome's own words are not passed on: a code is never browser or page text.
    throw new DownloadError('DOWNLOAD_FAILED', 'Chrome could not print this page to a PDF');
  }
  if (typeof data !== 'string' || !data) throw new DownloadError('DOWNLOAD_FAILED', 'Chrome printed nothing for this page');
  return deps.start(session, `data:application/pdf;base64,${data}`, [], { name: pdfName(tab.title), origin: pageHost(tab.url) });
}
