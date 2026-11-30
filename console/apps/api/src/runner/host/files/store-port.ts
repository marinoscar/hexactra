// `FileStorePort` over the agent file store (E57.12, #1146; the store is #1135): scoped to the run's owner by construction, every
// failure a closed code. The tools never see a storage key, a hash or a byte.
import { FileToolError, isFileToolError, isFileToolErrorCode, type FileSource, type FileStorePort, type FileToolErrorCode, type FileView } from '@marinoscar/hexactra-files-agent';

import { isAgentFileError } from '../../../agent-files/agent-files.errors';
import type { AgentFileMeta, FileOwner } from '../../../agent-files/agent-files.service';
import type { HostDeps } from '../deps';

export type FileStore = NonNullable<HostDeps['agentFiles']>;

/** A store record as the tools see it. */
export function fileView(meta: AgentFileMeta): FileView {
  return {
    id: meta.id,
    handle: meta.handle,
    name: meta.name,
    contentType: meta.contentType,
    mismatch: meta.mismatch,
    size: meta.size,
    source: meta.source as FileSource,
    runId: meta.runId,
    originDomain: meta.originDomain,
    createdAt: meta.createdAt,
    expiresAt: meta.expiresAt,
  };
}

/** The code of anything the store threw: its own code (the two lists agree by name), else `fallback`. The error's text is never read. */
export function storeErrorCode(e: unknown, fallback: FileToolErrorCode = 'STORAGE_UNAVAILABLE'): FileToolErrorCode {
  return isAgentFileError(e) && isFileToolErrorCode(e.code) ? e.code : fallback;
}

async function coded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw isFileToolError(e) ? e : new FileToolError(storeErrorCode(e));
  }
}

export function storePort(files: FileStore, owner: FileOwner): FileStorePort {
  return {
    list: (q) => coded(async () => (await files.list(owner, { ...(q.source ? { source: q.source } : {}), ...(q.runId ? { runId: q.runId } : {}), limit: q.limit })).items.map(fileView)),
    info: (file) =>
      coded(async () => {
        const meta = await files.get(owner, file);
        // A file still being written, or one whose write failed, is not a file the agent has.
        if (meta.state !== 'ready') throw new FileToolError('FILE_NOT_FOUND');
        return fileView(meta);
      }),
    remove: (file) =>
      coded(async () => {
        const meta = await files.get(owner, file);
        await files.remove(owner, meta.id);
        return fileView(meta);
      }),
    // E58.13 (#1235): compared only, never returned in a view.
    contentDigest: async (file) => {
      try {
        const meta = await files.get(owner, file);
        return meta.state === 'ready' ? meta.sha256 : null;
      } catch {
        return null;
      }
    },
    usage: () =>
      coded(async () => {
        const u = await files.usage(owner);
        return { files: u.files, bytes: u.bytes, quotaUsedBytes: u.quotaUsedBytes, quotaBytes: u.quotaBytes, maxFileBytes: u.maxFileBytes };
      }),
  };
}
