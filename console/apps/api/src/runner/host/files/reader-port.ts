// `FileTextPort` over the agent file store and the file text extractor (E57.18, #1152): what `file_read` reads. Scoped to the run's owner
// by construction (a benchmark trial reads only its own files), every failure a closed code. The bytes go from storage to the extraction
// thread and nowhere else: never to a model, a step, a log, a span or a disk.
import type { Logger } from '@nestjs/common';
import { FileToolError, isFileToolError, isFileToolErrorCode, type FileReadLimits, type FileText, type FileTextPort } from '@marinoscar/hexactra-files-agent';

import type { FileOwner } from '../../../agent-files/agent-files.service';
import { extractFileText } from '../../../agent-files/extract/file-text';
import { noteParserUnavailable } from '../../../agent-files/extract/self-test';
import { isExtractError } from '../../../agent-files/extract/types';
import { storeErrorCode, type FileStore } from './store-port';

const MB = 1024 * 1024;

/** The limits of a run's reads, from the `files` settings (an administrator's): how much one call returns and how much the run may read. */
export async function readLimits(files: Pick<FileStore, 'settings'>): Promise<FileReadLimits> {
  const s = await files.settings();
  return { callChars: s.fileReadCallChars, runChars: s.fileReadChars };
}

export function readerPort(files: Pick<FileStore, 'open' | 'settings'>, owner: FileOwner, log?: Pick<Logger, 'warn'>): FileTextPort {
  return {
    limits: () => readLimits(files),
    async extract(file, range, { signal }): Promise<FileText> {
      try {
        const settings = await files.settings();
        return await extractFileText({
          // The store checks the owner, that the file is ready and that it has not expired; its type is the one it sniffed from the bytes.
          open: async () => {
            const { meta, stream } = await files.open(owner, file);
            return { contentType: meta.contentType, size: meta.size, stream };
          },
          range,
          limits: { maxInputBytes: settings.fileReadMaxMb * MB },
          signal,
        });
      } catch (e) {
        if (isFileToolError(e)) throw e;
        // The extractor's codes are the tool's by name; anything else is the store's code. An error's text is never read.
        if (isExtractError(e)) {
          // Ours, not the file's (E58.12, #1234): logged with the error's name only, and counted for the Doctor (`files.pdf_reader`).
          if (e.code === 'PARSER_UNAVAILABLE') {
            noteParserUnavailable(e.failure);
            log?.warn(`file_read: the file reader is unavailable (${e.failure ?? 'unknown'})`);
          }
          throw new FileToolError(isFileToolErrorCode(e.code) ? e.code : 'PARSE_FAILED');
        }
        throw new FileToolError(storeErrorCode(e));
      }
    },
  };
}
