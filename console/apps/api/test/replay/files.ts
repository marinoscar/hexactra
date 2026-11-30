// Agent files in the scenario kit (E57.12, #1146): the real file tools over the files toolset's fakes (agent storage and the browser's
// downloads in memory), bound the way the host binds them (`host/files-port.ts`: the availability rule, the run's allowed sites, the
// `downloads_started` hook), so a scenario measures what a run gets. A scenario declares the switch, the download each element's click
// starts (`site.pages.*.elements.*.download`), what `download_url` downloads by address, and the files already in storage.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { DEFAULT_FILES_LIMITS, filesFamily, filesGates, filesTools, FileToolError, type FilesExt, type StagedUpload, type UploadOutcome, type UploadPagePort, type UploadPoint } from '@marinoscar/hexactra-files-agent';
import { FakeDownloads, FakeFileStore, FakeUpload } from '@marinoscar/hexactra-files-agent/testing';
import type { ActionOp } from '@marinoscar/hexactra-browser-agent/browser-port';

import type { AgentFileMeta } from '../../src/agent-files/agent-files.service';
import type { FilesSettings } from '../../src/agent-files/agent-files.settings';
import { SNIFF_BYTES, sniffFileType } from '../../src/agent-files/file-type';
import { filesAvailability } from '../../src/runner/host/files-availability';
import { downloadsStartedHook } from '../../src/runner/host/files-port';
import { readerPort } from '../../src/runner/host/files/reader-port';
import { viewerPort } from '../../src/runner/host/files/viewer-port';
import { browserUploadPage } from '../../src/runner/host/files/upload-port';
import { webSites } from '../../src/runner/host/web-port';
import type { Scenario, SiteElement } from './scenario.schema';

/** Where a scenario's `fixture` files are (the extractor's own fixtures). */
const FIXTURES = join(__dirname, '..', 'fixtures', 'file-read');

/** The reading limits a new deployment has (the defaults of the `files` settings; the settings module itself is not loaded here). */
const READ_SETTINGS = { enabled: true, keepHours: 24, maxFileMb: 500, ownerQuotaMb: 5120, webFetchSaveMb: 100, fileReadChars: 200_000, fileReadCallChars: 50_000, fileReadMaxMb: 50, mcpFileArgumentMb: 5, viewPagesPerRun: 20 } satisfies FilesSettings;

/** The scenario's site, as an upload needs it (`SiteBrowser.upload`). */
export interface UploadSite {
  /** `files`: the staged files by handle, for a site that sends their bytes (a benchmark challenge's form, #1161). */
  upload(target: UploadPoint, names: readonly string[], files?: readonly { handle: string }[]): { accept: string | null; url: string } | 'NO_FILE_FIELD' | 'FIELD_SINGLE';
}

/**
 * Uploads in a scenario (E57.16, #1150): the files toolset's fake (staging and release in memory) over the scenario's site, with what
 * the gates read bound as the host binds it (`browserUploadPage`: the browser toolset's own reads of the scenario's page).
 */
export class ScenarioUpload extends FakeUpload {
  /** Set once the scenario's browser exists. */
  site: UploadSite | null = null;
  /** Every file a page received, oldest first: its name, the hash of the bytes, and the page's host. */
  readonly uploads: { name: string; sha256: string; host: string }[] = [];
  override page: UploadPagePort = browserUploadPage;

  override async act(req: { staged: StagedUpload; target: UploadPoint; signal: AbortSignal; timeoutMs: number }): Promise<UploadOutcome> {
    const field = this.site?.upload(req.target, req.staged.files.map((f) => f.name), req.staged.files) ?? 'NO_FILE_FIELD';
    if (typeof field === 'string') throw new FileToolError(field);
    this.fieldAccepts = field.accept;
    const out = await super.act(req);
    let host = '';
    try {
      host = new URL(field.url).hostname;
    } catch {
      host = '';
    }
    for (const f of this.received.at(-1)?.files ?? []) this.uploads.push({ name: f.name, sha256: f.sha256, host });
    return out;
  }
}

export interface ScenarioFiles {
  ext: FilesExt;
  /** The fakes, for what is in storage at the end and what was asked of the browser. */
  store: FakeFileStore;
  downloads: FakeDownloads;
  /** Null: the scenario never opens a browser, so `upload_file` is not offered. */
  upload: ScenarioUpload | null;
  tools: typeof filesTools;
  family: typeof filesFamily;
  gates: typeof filesGates;
  /** What the browser announces for a click on this element (`downloads_started`), and starts in the fake. */
  startedBy(el: SiteElement): NonNullable<ActionOp['downloads_started']>;
  /** The host's hook: what the model reads after an action that started a download. */
  hook: typeof downloadsStartedHook;
}

/** The scenario's files, or null when it declares none or the switch is off (the tools are then not offered, as in a run). */
export function scenarioFiles(scenario: Scenario, allowed: (url: string) => boolean): ScenarioFiles | null {
  const f = scenario.files;
  // The same rule as a run: storage is set up (the scenario declares `files`), and the administrator's switch is `f.on`.
  if (!f || !filesAvailability({ storeOn: f.on })) return null;
  const store = new FakeFileStore();
  // Files the owner already had: not this run's. The type is sniffed from the bytes, as the real store does it (#1135).
  for (const s of f.stored) {
    const content = s.fixture ? readFileSync(join(FIXTURES, s.fixture)) : Buffer.from(s.content);
    const sniffed = sniffFileType(content.subarray(0, SNIFF_BYTES), s.name);
    store.put({ name: s.name, content, source: s.source, runId: null, ...(content.length ? { contentType: sniffed.contentType, mismatch: sniffed.mismatch } : {}) });
  }
  // file_read (E57.18) and file_view (E58.18): the host's own ports and the real extractor and renderer (their threads, their limits), over
  // the stored bytes.
  const stored = {
    settings: async () => READ_SETTINGS,
    open: async (_owner: unknown, ref: string) => {
      const file = store.files.find((x) => x.id === ref || x.handle === ref);
      if (!file) throw new FileToolError('FILE_NOT_FOUND');
      return { meta: { contentType: file.contentType, size: file.size } as AgentFileMeta, stream: Readable.from([file.bytes]) };
    },
  };
  const reader = readerPort(stored, { userId: 'scenario-owner' });
  const viewer = viewerPort(stored, { userId: 'scenario-owner' });
  const downloads = new FakeDownloads(store);
  for (const [url, d] of Object.entries(f.urls)) downloads.urls.set(url, { name: d.name, content: d.content });
  const upload = scenario.needsBrowser === 'never' ? null : new ScenarioUpload(store);
  const ext: FilesExt = {
    store,
    // A run that never opens a browser is offered no download tool, as the host binds it.
    downloads: scenario.needsBrowser === 'never' ? null : downloads,
    reader,
    viewer,
    upload,
    sites: webSites(allowed, scenario.task.allowedDomains, []),
    // The fakes answer at once: a wait asks every 5 ms and gives up on "nothing is downloading" after 20 ms.
    limits: { ...DEFAULT_FILES_LIMITS, pollMs: 5, nothingGraceMs: 20 },
  };
  const startedBy = (el: SiteElement): NonNullable<ActionOp['downloads_started']> => {
    if (!el.download) return [];
    const d = downloads.start({ name: el.download.name, content: el.download.content, ...(el.download.completeAtPoll ? { completeAtPoll: el.download.completeAtPoll } : {}) });
    return [{ download_id: d.id, name: d.name, total_bytes: d.content.length }];
  };
  return { ext, store, downloads, upload, tools: filesTools, family: filesFamily, gates: filesGates, startedBy, hook: downloadsStartedHook };
}
