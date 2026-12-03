// `DocumentPort` over the agent file store (E57.31, #1325): `document_create` hands it a validated model; it renders the `.docx`
// (`agent-files/document/render.ts`: the secret check, the pictures, the writer) and stores it for the run's owner with the source
// `generated`. Pictures are read from the owner's store only, or are this run's masked trace screenshots. Every failure is a closed code.
import { Readable } from 'node:stream';

import { FileToolError, isFileToolError, type DocumentPort } from '@marinoscar/hexactra-files-agent';

import type { FileOwner } from '../../../agent-files/agent-files.service';
import { documentFileName, renderDocument, type PictureSources } from '../../../agent-files/document/render';
import type { HostDeps } from '../deps';
import { fileView, storeErrorCode, type FileStore } from './store-port';

/** A masked trace screenshot of a step of this run, or null (no stored picture, or no artifact store). */
export type StepScreenshot = (step: number) => Promise<{ bytes: Buffer; contentType: string } | null>;

/**
 * The masked trace screenshot of a step of the run (the picture `save_screenshot` keeps, or any step's stored one). Only THIS run's steps:
 * the run id is the host's, never the model's. There is no unmasked trace image to read (a stored picture is masked at capture).
 */
export function stepScreenshotOf(d: Pick<HostDeps, 'prisma' | 'artifacts'>, runId: string): StepScreenshot | null {
  const artifacts = d.artifacts;
  if (!artifacts) return null;
  return async (step) => {
    const row = await d.prisma.runStep.findFirst({ where: { runId, seq: step, screenshotKey: { not: null } }, select: { screenshotKey: true } });
    if (!row?.screenshotKey) return null;
    return artifacts.get(row.screenshotKey);
  };
}

/** The picture sources of a run: the owner's stored files, and this run's step screenshots. */
export function pictureSources(files: Pick<FileStore, 'open'>, owner: FileOwner, screenshot: StepScreenshot | null): PictureSources {
  return {
    file: async (ref) => {
      try {
        const { meta, stream } = await files.open(owner, ref);
        return { contentType: meta.contentType, size: meta.size, stream };
      } catch (e) {
        throw isFileToolError(e) ? e : new FileToolError(storeErrorCode(e));
      }
    },
    ...(screenshot ? { screenshot } : {}),
  };
}

export function documentPort(files: Pick<FileStore, 'open' | 'create' | 'write'>, s: { owner: FileOwner; runId: string; chatId: string | null; screenshot: StepScreenshot | null }): DocumentPort {
  return {
    async create({ document, signal }) {
      const bytes = await renderDocument(document, pictureSources(files, s.owner, s.screenshot), signal ? { signal } : {});
      try {
        const pending = await files.create(s.owner, { source: 'generated', name: documentFileName(document.name), runId: s.runId, chatId: s.chatId, expectedSize: bytes.length });
        return fileView(await files.write(s.owner, pending.id, Readable.from([bytes])));
      } catch (e) {
        throw isFileToolError(e) ? e : new FileToolError(storeErrorCode(e));
      }
    },
  };
}
