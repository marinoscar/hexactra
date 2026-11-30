// `FileViewPort` over the agent file store and the file page renderer (E58.18, #1247): what `file_view` sees. Scoped to the run's owner by
// construction (a benchmark trial sees only its own files), every failure a closed code. The bytes go from storage to the render thread, and
// the pictures back to the tool, which hands them to the next model input: never to a step, a log, a span or a disk.
import { DEFAULT_FILE_VIEW_LIMITS, FileToolError, isFileToolError, type FileToolErrorCode, type FileViewLimits, type FileViewPort, type FileViewResult } from '@marinoscar/hexactra-files-agent';

import type { FileOwner } from '../../../agent-files/agent-files.service';
import { viewFile } from '../../../agent-files/extract/file-view';
import { isViewError, type ViewCode } from '../../../agent-files/extract/view-types';
import { storeErrorCode, type FileStore } from './store-port';

const MB = 1024 * 1024;

/** The renderer's codes as the tool's: the renderer failing is ours (`UNAVAILABLE`), never the file's. */
const CODES: Readonly<Record<ViewCode, FileToolErrorCode>> = {
  NOT_VIEWABLE: 'NOT_VIEWABLE',
  TOO_LARGE_TO_VIEW: 'TOO_LARGE_TO_VIEW',
  VIEW_FAILED: 'VIEW_FAILED',
  PASSWORD_PROTECTED: 'PASSWORD_PROTECTED',
  RENDERER_UNAVAILABLE: 'UNAVAILABLE',
  ABORTED: 'ABORTED',
};

/** The limits of a run's views, from the `files` settings (an administrator's): the pages one run may see. At most 10 a call. */
export async function viewLimits(files: Pick<FileStore, 'settings'>): Promise<FileViewLimits> {
  const s = await files.settings();
  return { callPages: DEFAULT_FILE_VIEW_LIMITS.callPages, runPages: s.viewPagesPerRun ?? DEFAULT_FILE_VIEW_LIMITS.runPages };
}

export function viewerPort(files: Pick<FileStore, 'open' | 'settings'>, owner: FileOwner, log?: { warn(message: string): void }): FileViewPort {
  return {
    limits: () => viewLimits(files),
    async render(file, range, { signal }): Promise<FileViewResult> {
      try {
        const settings = await files.settings();
        return await viewFile({
          // The store checks the owner, that the file is ready and that it has not expired; its type is the one it sniffed from the bytes.
          open: async () => {
            const { meta, stream } = await files.open(owner, file);
            return { contentType: meta.contentType, size: meta.size, stream };
          },
          range,
          // The same input limit as file_read: the largest file the API parses.
          maxInputBytes: settings.fileReadMaxMb * MB,
          signal,
        });
      } catch (e) {
        if (isFileToolError(e)) throw e;
        if (isViewError(e)) {
          if (e.code === 'RENDERER_UNAVAILABLE') log?.warn(`file_view: the file renderer is unavailable (${e.failure ?? 'unknown'})`);
          throw new FileToolError(CODES[e.code]);
        }
        throw new FileToolError(storeErrorCode(e));
      }
    },
  };
}
