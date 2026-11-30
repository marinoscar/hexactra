// Agent files in the scenario kit (E57.12, #1146): the real file tools over the files toolset's fakes (agent storage and the browser's
// downloads in memory), bound the way the host binds them (`host/files-port.ts`: the availability rule, the run's allowed sites, the
// `downloads_started` hook), so a scenario measures what a run gets. A scenario declares the switch, the download each element's click
// starts (`site.pages.*.elements.*.download`), what `download_url` downloads by address, and the files already in storage.
import { DEFAULT_FILES_LIMITS, filesFamily, filesGates, filesTools, type FilesExt } from '@marinoscar/hexactra-files-agent';
import { FakeDownloads, FakeFileStore } from '@marinoscar/hexactra-files-agent/testing';
import type { ActionOp } from '@marinoscar/hexactra-browser-agent/browser-port';

import { filesAvailability } from '../../src/runner/host/files-availability';
import { downloadsStartedHook } from '../../src/runner/host/files-port';
import { webSites } from '../../src/runner/host/web-port';
import type { Scenario, SiteElement } from './scenario.schema';

export interface ScenarioFiles {
  ext: FilesExt;
  /** The fakes, for what is in storage at the end and what was asked of the browser. */
  store: FakeFileStore;
  downloads: FakeDownloads;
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
  if (!f || !filesAvailability({ storeOn: f.on, isolated: false })) return null;
  const store = new FakeFileStore();
  // Files the owner already had: not this run's.
  for (const s of f.stored) store.put({ name: s.name, content: s.content, source: s.source, runId: null });
  const downloads = new FakeDownloads(store);
  for (const [url, d] of Object.entries(f.urls)) downloads.urls.set(url, { name: d.name, content: d.content });
  const ext: FilesExt = {
    store,
    // A run that never opens a browser is offered no download tool, as the host binds it.
    downloads: scenario.needsBrowser === 'never' ? null : downloads,
    sites: webSites(allowed, scenario.task.allowedDomains, []),
    // The fakes answer at once: a wait asks every 5 ms and gives up on "nothing is downloading" after 20 ms.
    limits: { ...DEFAULT_FILES_LIMITS, pollMs: 5, nothingGraceMs: 20 },
  };
  const startedBy = (el: SiteElement): NonNullable<ActionOp['downloads_started']> => {
    if (!el.download) return [];
    const d = downloads.start({ name: el.download.name, content: el.download.content, ...(el.download.completeAtPoll ? { completeAtPoll: el.download.completeAtPoll } : {}) });
    return [{ download_id: d.id, name: d.name, total_bytes: d.content.length }];
  };
  return { ext, store, downloads, tools: filesTools, family: filesFamily, gates: filesGates, startedBy, hook: downloadsStartedHook };
}
