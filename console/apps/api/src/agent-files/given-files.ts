// Files the owner gives the agent (E57.6, #1140): attached in a chat, added when a run is started (`fileIds`), or the value of a task's
// `file` parameter. One check for every way in: each file is the caller's own, `ready` and not expired, or the request is refused with a
// typed error and nothing is written. What a run keeps is a small record per file (`runs.context.files`: id, handle, name, type, size),
// taken when the run is created: the model reads it as one line of data (`givenFilesBlock` of the files toolset), and a file that is
// deleted afterwards is still named, so the file tool answers `FILE_EXPIRED` and the agent asks the owner.
//
// Giving a file grants nothing. It is not a permission and not an instruction: it changes no allowed site, policy, approval or
// confirmation, it switches no tool on (the file tools follow `files.enabled`, `runner/host/files-availability.ts`), and the file stays
// owner-wide: every other run and chat of the owner still sees it.
import { HttpException, Injectable } from '@nestjs/common';
import { registerErrorCode } from '@marinoscar/platform-api/core';
import { GIVEN_FILES_MAX, type GivenFileView } from '@marinoscar/hexactra-files-agent/given';
import type { Prisma } from '@prisma/client';

import { asHttp } from './agent-files.http';
import { isAgentFileError } from './agent-files.errors';
import { AgentFilesService, type AgentFileMeta } from './agent-files.service';

/** The most files one message, one run start or one run may be given. */
export const MAX_GIVEN_FILES = GIVEN_FILES_MAX;

registerErrorCode({ code: 'FILE_NOT_READY', status: 409, description: 'A file named in `fileIds`, or given as a `file` parameter, is not stored yet (its upload is still running) or its upload failed. Nothing was started.' });
export const FILE_NOT_READY_MESSAGE = 'That file is not stored yet, or its upload failed. Add it again.';

/** A file given to a run or a message, as it is kept: what the model's line needs, and the id. Never bytes, a hash or a storage key. */
export interface GivenFile extends GivenFileView {
  id: string;
}

const given = (f: AgentFileMeta): GivenFile => ({ id: f.id, handle: f.handle, name: f.name, contentType: f.contentType, size: f.size });

@Injectable()
export class GivenFilesService {
  constructor(private readonly files: AgentFilesService) {}

  /**
   * The caller's own files named by `refs` (ids or handles), in order, each once. Refused, with the store's status and code, when one
   * is not the caller's or does not exist (404 `FILE_NOT_FOUND`), is past its expiry (410 `FILE_EXPIRED`), is `pending` or `failed`
   * (409 `FILE_NOT_READY`), or agent files are switched off (409 `FILES_OFF`). A benchmark trial's file is never the owner's.
   */
  async resolve(userId: string, refs: readonly string[] | null | undefined): Promise<GivenFile[]> {
    const out = new Map<string, GivenFile>();
    for (const ref of refs ?? []) {
      const file = await asHttp(() => this.files.get({ userId }, ref));
      if (file.state !== 'ready') throw new HttpException({ code: 'FILE_NOT_READY', message: FILE_NOT_READY_MESSAGE }, 409);
      out.set(file.id, given(file));
    }
    return [...out.values()];
  }

  /** One file, as `resolve` checks it. */
  async one(userId: string, ref: string): Promise<GivenFile> {
    return (await this.resolve(userId, [ref]))[0]!;
  }

  /**
   * Of `ids`, the files that can still be used (the caller's, `ready`, not expired), in order, and how many are gone. Never throws for
   * a file: one that is gone is counted. With agent files off, or the store failing, every file is gone.
   */
  async live(userId: string, ids: readonly string[]): Promise<{ files: GivenFile[]; gone: number }> {
    const files: GivenFile[] = [];
    let gone = 0;
    for (const id of [...new Set(ids)]) {
      try {
        const file = await this.files.get({ userId }, id);
        if (file.state === 'ready') files.push(given(file));
        else gone += 1;
      } catch (e) {
        if (!isAgentFileError(e)) throw e;
        gone += 1;
      }
    }
    return { files, gone };
  }
}

const HANDLE = /^file_[0-9a-f]{10}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `runs.context.files`, read defensively: anything that is not a given file's record is dropped. */
export function readGivenFiles(context: unknown): GivenFile[] {
  const raw = context && typeof context === 'object' ? (context as { files?: unknown }).files : null;
  if (!Array.isArray(raw)) return [];
  const out: GivenFile[] = [];
  for (const f of raw as Partial<GivenFile>[]) {
    if (!f || typeof f !== 'object') continue;
    if (typeof f.id !== 'string' || !UUID.test(f.id) || typeof f.handle !== 'string' || !HANDLE.test(f.handle)) continue;
    if (typeof f.name !== 'string' || typeof f.contentType !== 'string' || typeof f.size !== 'number' || !Number.isFinite(f.size)) continue;
    if (out.some((o) => o.id === f.id)) continue;
    out.push({ id: f.id, handle: f.handle, name: f.name, contentType: f.contentType, size: f.size });
    if (out.length >= MAX_GIVEN_FILES) break;
  }
  return out;
}

/** Two lists as one, each file once, at most `MAX_GIVEN_FILES` (the first ones win). */
export function mergeGivenFiles(...lists: readonly (readonly GivenFile[])[]): GivenFile[] {
  const out = new Map<string, GivenFile>();
  for (const f of lists.flat()) if (!out.has(f.id) && out.size < MAX_GIVEN_FILES) out.set(f.id, f);
  return [...out.values()];
}

/**
 * A run's `context` with its given files. With no file the context is returned as it was (undefined stays undefined), so a run that was
 * given none is written exactly as before. Whatever else the context holds (the email that started the run) is kept.
 */
export function withGivenFiles(context: unknown, files: readonly GivenFile[]): Prisma.InputJsonValue | undefined {
  const base = context && typeof context === 'object' && !Array.isArray(context) ? (context as Record<string, unknown>) : null;
  if (files.length === 0) return (base ?? undefined) as Prisma.InputJsonValue | undefined;
  return { ...(base ?? {}), files: mergeGivenFiles(readGivenFiles(base), files) } as unknown as Prisma.InputJsonValue;
}
