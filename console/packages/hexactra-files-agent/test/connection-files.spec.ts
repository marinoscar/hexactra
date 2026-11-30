// The connection file codes and port (E57.19, #1153): six codes with one fixed sentence each, and a port a host may leave unbound.
import { Readable } from 'node:stream';

import { FILE_ERROR_TABLES, fileErrorText, FileToolError, isFileToolErrorCode } from '../src/errors';
import type { ConnectionFilesPort } from '../src/ports';
import { fakeFilesRun } from '../src/testing';

describe('files from a connection', () => {
  it('has a fixed sentence for each code, none of which repeats what a provider said', () => {
    expect(Object.keys(FILE_ERROR_TABLES.connection)).toEqual(['NOT_SHARED_WITH_APP', 'NOT_A_FILE', 'EXPORT_NOT_AVAILABLE', 'SOURCE_TOO_LARGE', 'SOURCE_INTERRUPTED', 'CONNECTION_FILE_CAP']);
    for (const code of Object.keys(FILE_ERROR_TABLES.connection)) {
      expect(isFileToolErrorCode(code)).toBe(true);
      expect(new FileToolError(code as keyof typeof FILE_ERROR_TABLES.connection).message).toBe(code);
    }
    expect(fileErrorText('NOT_SHARED_WITH_APP')).toContain('the owner has not shared it with Hexactra');
    expect(fileErrorText('SOURCE_INTERRUPTED')).toContain('nothing was stored');
    expect(fileErrorText('CONNECTION_FILE_CAP')).toContain('Do not fetch more files');
  });

  it('the port is optional in the files context: a host that has not bound it offers no tool that needs it', async () => {
    const run = fakeFilesRun();
    expect(run.ctx.ext.files?.connectionFiles ?? null).toBeNull();
    const stored = run.fileStore.put({ name: 'from-drive.pdf', source: 'account' });
    const port: ConnectionFilesPort = {
      save: async (file) => {
        file.stream.destroy();
        return stored;
      },
    };
    const bound = fakeFilesRun({ files: { connectionFiles: port } });
    const view = await bound.ctx.ext.files!.connectionFiles!.save({ source: 'account', name: 'from-drive.pdf', size: 4, stream: Readable.from([Buffer.from('%PDF')]), maxBytes: 10 });
    expect(view).toMatchObject({ name: 'from-drive.pdf', source: 'account' });
  });
});
