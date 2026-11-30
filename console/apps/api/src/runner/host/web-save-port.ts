// Where `web_fetch` keeps a body as a file (E57.22, #1156): the web toolset's `WebSavePort`, bound to the agent file store (#1135) with
// source `web`. The web toolset does not import the files toolset and the page reader (`WebFetchService`) does not know the store: this
// file is the one place the two meet, in the runner host. The reader ran every check of `web_fetch` (https, every hop's address, the
// run's allowed sites) before it hands a body over; nothing here fetches anything.
//
// Bound only when the run has BOTH web search with `web_fetch` and agent files on its snapshot. Otherwise `ext.web.save` is absent,
// `web_fetch` has no `save` parameter, and the run is what it was before this issue.
//
// Limits, all enforced while the body streams (the store stops at the first byte over the cap, deletes the partial object and marks the
// row `failed`: nothing is stored):
//   * one file: `files.webFetchSaveMb` (100 MB by default), never more than `files.maxFileMb`;
//   * one run: `WEB_FETCH_SAVE_RUN_FACTOR` times that, over all its saves, counted over the run's jobs from the files it still holds;
//   * the owner's storage quota (`files.ownerQuotaMb`), as for every stored file.
// A fetched file is data: its name is sanitised by the store, its type sniffed from its bytes, and it authorises nothing.
import { fileLine } from '@marinoscar/hexactra-files-agent';
import { isWebToolError, WebToolError, type WebSaveBody, type WebSavedFile, type WebSavePort, type WebToolErrorCode } from '@marinoscar/hexactra-web-agent';
import { Readable } from 'node:stream';

import { isAgentFileError } from '../../agent-files/agent-files.errors';
import type { FileOwner } from '../../agent-files/agent-files.service';
import { WEB_FETCH_SAVE_RUN_FACTOR } from '../../agent-files/agent-files.settings';
import type { HostDeps } from './deps';
import type { SnapshotFiles } from './files-availability';
import { fileView } from './files/store-port';

const MB = 1024 * 1024;
/** The most of a run's earlier web files read to seed its byte budget (pages of 200). */
const BUDGET_PAGES = 5;

export interface WebSaveBinding {
  runId: string;
  chatId: string | null;
  /** The snapshot's decision about agent files. Null: off, and nothing is bound. */
  files: SnapshotFiles | null;
  /** Whose storage (`fileOwnerOf`). */
  owner: FileOwner;
}

type Store = NonNullable<HostDeps['agentFiles']>;

/** What the store's refusal means to `web_fetch`. `capIsBudget`: the cap of this write was what is left of the run's budget. */
function saveCode(e: unknown, capIsBudget: boolean): WebToolErrorCode {
  if (!isAgentFileError(e)) return 'SAVE_UNAVAILABLE';
  switch (e.code) {
    case 'FILE_TOO_LARGE':
      return capIsBudget ? 'SAVE_LIMIT_REACHED' : 'SAVE_TOO_LARGE';
    case 'QUOTA_EXCEEDED':
      return 'SAVE_NO_ROOM';
    default:
      // FILES_OFF (switched off since the run started), STORAGE_UNAVAILABLE.
      return 'SAVE_UNAVAILABLE';
  }
}

/** The bytes of the web files the run still holds: where its budget starts in a later job. */
async function heldBytes(store: Store, owner: FileOwner, runId: string): Promise<number> {
  let total = 0;
  let cursor: string | undefined;
  for (let page = 0; page < BUDGET_PAGES; page++) {
    const { items, nextCursor } = await store.list(owner, { runId, source: 'web', limit: 200, ...(cursor ? { cursor } : {}) });
    for (const f of items) total += f.size;
    if (!nextCursor) break;
    cursor = nextCursor;
  }
  return total;
}

/** The sink of one job of a run, or null (files off for the run, or no store). Never throws. */
export function bindWebSave(d: Pick<HostDeps, 'agentFiles' | 'log' | 'clock'>, s: WebSaveBinding): WebSavePort | null {
  const store = d.agentFiles;
  if (!s.files?.on || !store) return null;
  let used: number | null = null;
  // One save at a time reads the budget: a model's parallel calls cannot both pass on the same remainder.
  let queue: Promise<unknown> = Promise.resolve();

  const save = async (file: WebSaveBody): Promise<WebSavedFile> => {
    let capIsBudget = false;
    try {
      const settings = await store.settings();
      if (!settings.enabled) throw new WebToolError('SAVE_UNAVAILABLE');
      const perFile = Math.min(settings.webFetchSaveMb, settings.maxFileMb) * MB;
      used ??= await heldBytes(store, s.owner, s.runId);
      const left = settings.webFetchSaveMb * MB * WEB_FETCH_SAVE_RUN_FACTOR - used;
      if (left <= 0) throw new WebToolError('SAVE_LIMIT_REACHED');
      capIsBudget = left < perFile;
      const cap = Math.min(perFile, left);
      // A length the server announced over the cap is refused before a byte of the body is read.
      if (file.expectedSize !== null && file.expectedSize > cap) throw new WebToolError(capIsBudget ? 'SAVE_LIMIT_REACHED' : 'SAVE_TOO_LARGE');
      const row = await store.create(s.owner, { source: 'web', name: file.name, runId: s.runId, chatId: s.chatId, origin: file.url, expectedSize: file.expectedSize });
      const ready = await store.write(s.owner, row.id, Readable.from(file.body), { maxBytes: cap });
      used += ready.size;
      const view = fileView(ready);
      return { id: view.id, handle: view.handle, name: view.name, size: view.size, contentType: view.contentType, line: fileLine(view, d.clock()) };
    } catch (e) {
      // The body's own failure (the connection broke, the owner's Stop) keeps its code.
      if (isWebToolError(e)) throw e;
      if (!isAgentFileError(e)) d.log.warn(`run ${s.runId}: a file from the web could not be stored (${e instanceof Error ? e.name : 'error'})`);
      throw new WebToolError(saveCode(e, capIsBudget));
    }
  };

  return {
    save: (file) => {
      const next = queue.then(
        () => save(file),
        () => save(file),
      );
      queue = next.catch(() => undefined);
      return next;
    },
    discard: async (id) => {
      try {
        const meta = await store.get(s.owner, id);
        await store.remove(s.owner, meta.id);
        if (used !== null) used = Math.max(0, used - meta.size);
      } catch {
        // Already gone, or the store is off: nothing to remove.
      }
    },
  };
}
