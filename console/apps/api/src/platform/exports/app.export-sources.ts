// =============================================================================
// The app's export sources
// =============================================================================
//
// The platform's `user-data` source already exports every user-owned model the
// registry marks `export: 'include'`, as raw columns. A source of the app's own
// is for a shaped dataset: chosen columns, a request the user fills in, a file
// name. `run-insights/run-dataset.source.ts` is one.
//
// A source reads through `ctx.db` (the BYPASS client) with an EXPLICIT owner
// filter (`ctx.subjectId`), pages its query by id, and never writes. Each is
// registered at import time by `./exports.slice.ts`; the export dialog draws
// its fields from `requestSchema`.
// =============================================================================

import type { ExportSource } from '@marinoscar/platform-api/exports';

import { RUN_DATASET_EXPORT_SOURCE } from '../../run-insights/run-dataset.source';

/** This app's export sources: the run dataset (E53.3, #1071). Append here (`registerExportSource` runs for each). */
export const APP_EXPORT_SOURCES: readonly ExportSource<any>[] = [RUN_DATASET_EXPORT_SOURCE];
