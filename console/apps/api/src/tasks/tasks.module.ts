import { Readable } from 'node:stream';
import { Module, type DynamicModule, type Provider } from '@nestjs/common';

import { FabricModule } from '../fabric/fabric.module';
import { PoliciesModule } from '../policies/policies.module';

import { isSliceEnabled } from '../platform/slices/manifest';
import { RunsController, TasksController } from './tasks.controller';
import { RunsDeleteController } from './run-delete.controller';
import { RunsDeleteHandler } from './run-delete.job';
import { RUN_ARTIFACT_STORE, RunDeleteService, type RunArtifactStore } from './run-delete.service';
import { ActionTokenStore } from './action-token-store';
import { RunRetentionController } from './run-retention.controller';
import { RunTraceDoctorCheck } from './run-trace.doctor-check';
import { TaskHealthController } from './task-health.controller';
import { TaskHealthDoctorCheck } from './task-health.doctor-check';
import { TaskHealthService } from './task-health.service';
import { RunNotificationsDoctorCheck } from './run-notifications.doctor-check';
import { RunTraceService } from './run-trace.service';
import { RunFilesService } from './run-files.service';
import { RunReportLinks } from './run-report-link';
import { RunReportLinkController } from './run-report-link.controller';
import { RunRetentionDoctorCheck } from './run-retention.doctor-check';
import { RunRetentionApplyHandler, RunRetentionHandler, RunRetentionTask } from './run-retention.job';
import { RunRetentionService } from './run-retention.service';
import { RunActionTokens } from './run-action-token';
import { RunMetrics } from './run-metrics';
import { RunEndHooks } from './run-end-hooks';
import { TaskDeleteHooks } from './task-delete-hooks';
import { RunEvents } from './run-events';
import { RunNotifier } from './run-notifier';
import { RunRemindHandler, RunRemindTask, RunReminders } from './run-reminders';
import { RunPauseService } from './run-pause.service';
import { ExternalIdleSweep, ExternalIdleSweepHandler, ExternalIdleSweepTask } from './external-idle.job';
import { RunPausedSweepHandler, RunPausedSweepTask } from './run-paused.job';
import { RunSessionSweep, RunSessionSweepHandler, RunSessionSweepTask } from './run-session-sweep.job';
import { RunsQueryService } from './runs.query';
import { TasksService } from './tasks.service';
import { TaskSchedulesController } from './task-schedules.controller';
import { TaskSchedulesService } from './task-schedules.service';
import { TaskSummaryService } from './task-summary.service';

/**
 * Where a deleted run's step screenshots are removed from: the storage slice's
 * provider, required only while that slice is enabled (an app without it has no
 * objects to remove, and `RunDeleteService` runs without the port).
 */
function runArtifactStore(): { imports: DynamicModule['imports']; providers: Provider[] } {
  if (!isSliceEnabled('storage')) return { imports: [], providers: [] };
  const storage = require('@marinoscar/platform-api/storage') as typeof import('@marinoscar/platform-api/storage');
  return {
    imports: [storage.StorageProvidersModule],
    providers: [
      {
        provide: RUN_ARTIFACT_STORE,
        useFactory: (provider: import('@marinoscar/platform-api/storage').StorageProvider): RunArtifactStore => ({
          put: async (key, bytes, contentType) => {
            await provider.upload(key, Readable.from([bytes]), { mimeType: contentType, contentLength: bytes.length });
          },
          get: async (key) => {
            if (!(await provider.exists(key))) return null;
            const chunks: Buffer[] = [];
            for await (const c of await provider.download(key)) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
            // Guessed from the key: right for what this store holds (run screenshots are .jpg or .png). Agent files never go through
            // it (E57.2, #1135): their type is sniffed from the bytes and stored (src/agent-files/).
            return { bytes: Buffer.concat(chunks), contentType: key.endsWith('.png') ? 'image/png' : 'image/jpeg' };
          },
          delete: (key) => provider.delete(key),
          // Streamed both ways (call audio, E64.19): the upload sends the body as it arrives, the download is the provider's stream.
          putStream: async (key, body, contentType, contentLength) => {
            await provider.upload(key, body, { mimeType: contentType, ...(contentLength !== undefined ? { contentLength } : {}) });
          },
          getStream: async (key) => ((await provider.exists(key)) ? provider.download(key) : null),
        }),
        inject: [storage.STORAGE_PROVIDER],
      },
    ],
  };
}
const artifacts = runArtifactStore();

/** Browser tasks and their runs (the goal runner lives in src/runner/). */
@Module({
  imports: [FabricModule, PoliciesModule, ...(artifacts.imports ?? [])],
  // RunsDeleteController and RunRetentionController first: their fixed paths are declared before any `:id` route.
  controllers: [TaskHealthController, TasksController, TaskSchedulesController, RunsDeleteController, RunRetentionController, RunReportLinkController, RunsController],
  providers: [TasksService, RunPauseService, RunPausedSweepHandler, RunPausedSweepTask, ExternalIdleSweep, ExternalIdleSweepHandler, ExternalIdleSweepTask, RunSessionSweep, RunSessionSweepHandler, RunSessionSweepTask, RunsQueryService, RunTraceService, RunFilesService, RunReportLinks, RunDeleteService, RunsDeleteHandler, RunRetentionService, RunRetentionHandler, RunRetentionApplyHandler, RunRetentionTask, RunRetentionDoctorCheck, RunTraceDoctorCheck, RunNotificationsDoctorCheck, TaskHealthService, TaskHealthDoctorCheck, ...artifacts.providers, TaskSchedulesService, TaskSummaryService, RunNotifier, RunMetrics, RunEvents, RunEndHooks, TaskDeleteHooks, ActionTokenStore, RunActionTokens, RunReminders, RunRemindHandler, RunRemindTask],
  exports: [...(artifacts.providers.length ? [RUN_ARTIFACT_STORE] : []), TasksService, TaskHealthService, RunPauseService, RunsQueryService, RunTraceService, RunFilesService, RunReportLinks, RunDeleteService, RunRetentionService, TaskSchedulesService, TaskSummaryService, RunNotifier, RunMetrics, RunEvents, RunEndHooks, TaskDeleteHooks, ActionTokenStore, RunActionTokens, RunReminders],
})
export class TasksModule {}
