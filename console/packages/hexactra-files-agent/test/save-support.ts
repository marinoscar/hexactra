// A files run with the page-save port bound (E57.14): the fake store, the fake downloads and the fake page and Save window over them.
import { FakeDownloads, FakeFileStore, FakePageSave, fakeFilesRun, type FakeFilesRun, type FakeFilesRunOptions } from '../src/testing';

export type SaveRun = FakeFilesRun & { pageSave: FakePageSave };

export function saveRun(options: FakeFilesRunOptions = {}): SaveRun {
  const store = new FakeFileStore();
  const downloads = new FakeDownloads(store);
  const pageSave = new FakePageSave(store, downloads);
  const run = fakeFilesRun({ ...options, store, downloads, files: { ...options.files, pageSave } });
  return { ...run, pageSave };
}
