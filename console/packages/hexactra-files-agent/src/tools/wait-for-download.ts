// wait_for_download (E57.12, #1146): waits for the downloads of this job's browser and brings each finished one into agent storage. It
// reads the browser and writes only agent storage: nothing on a page changes.
import { z } from 'zod';

import { defineRunnerTool } from '@marinoscar/hexactra-agent';
import type { FilesContext } from '../context';
import { runWait } from '../wait';

const parameters = z.object({
  timeout_seconds: z.number().int().min(1).max(600).nullable(),
});

export const waitForDownload = defineRunnerTool({
  name: 'wait_for_download',
  group: 'files',
  family: 'files',
  description:
    'Wait for the downloads this job started in the browser. Each one that finished is stored in agent storage and returned with its handle; one that is still running is returned with its progress, and one that failed with the reason. timeout_seconds is how long to wait (60 when null, at most 600).',
  parameters,
  batch: 'fill',
  available: (ctx: FilesContext) => ctx.ext.files?.downloads != null,
  async execute(ctx: FilesContext, { timeout_seconds }) {
    const started = Date.now();
    const files = ctx.ext.files!;
    const seconds = Math.min(timeout_seconds ?? files.limits.waitDefaultSeconds, files.limits.waitMaxSeconds);
    return runWait(ctx, 'wait_for_download', files.downloads!, { timeoutMs: seconds * 1_000 }, { timeout_seconds }, started);
  },
});
