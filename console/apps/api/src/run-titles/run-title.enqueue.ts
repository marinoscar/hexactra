import { Logger } from '@nestjs/common';
import { JobsService, registerJobReason } from '@marinoscar/platform-api/jobs';

import { isSliceEnabled } from '../platform/slices/manifest';

// The run title job (E55.2, #1095): its type and enqueue helper, apart from the handler, so the places that start a run
// need only the job queue.

/** Permanent job type (never rename once jobs exist). */
export const RUN_TITLE_JOB = 'runs.title.write';
export const RUN_TITLE_REASON = { id: 'run_title', label: 'A run started: write its short title' } as const;
registerJobReason(RUN_TITLE_REASON);

export const RUN_TITLE_MAX_RUNTIME_MS = 60_000;

export interface RunTitlePayload {
  runId: string;
  userId: string;
  orgId: string | null;
}

const log = new Logger('RunTitle');

/**
 * Queue the title of a run that just started. It never throws and never
 * delays the run: the run's own job is queued apart, and a title that cannot
 * be queued is only a missing label. Nothing is queued without the AI slice
 * (there is no handler then).
 */
export async function enqueueRunTitle(jobs: JobsService | undefined, payload: RunTitlePayload): Promise<void> {
  if (!jobs || !isSliceEnabled('ai')) return;
  try {
    await jobs.enqueue({ type: RUN_TITLE_JOB, reason: RUN_TITLE_REASON.id, subjectType: 'run_title', subjectId: payload.runId, orgId: payload.orgId, payload: { ...payload } });
  } catch (e) {
    log.warn(`run ${payload.runId}: its title was not queued: ${e instanceof Error ? e.message : String(e)}`);
  }
}
