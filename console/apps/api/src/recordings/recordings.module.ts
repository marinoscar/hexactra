import { Module } from '@nestjs/common';

import { TasksModule } from '../tasks/tasks.module';
import { CallRecordingLinkController, CallRecordingUploadController, RunCallRecordingController } from './call-recordings.controller';
import { CallRecordingsService } from './call-recordings.service';
import { RecordingLinkController, RunRecordingController } from './recordings.controller';
import { RecordingsRetentionDoctorCheck, RecordingsRetentionHandler, RecordingsRetentionTask } from './recording-retention.jobs';
import { RecordingsFinalizeHandler, RecordingsFinalizeTask } from './recordings.jobs';
import { RecordingsService } from './recordings.service';

/**
 * Run recordings (epic #755, docs/recordings.md): the finalize job, and (E45.5, E45.6) playback and retention. Call audio (E64.19,
 * #1522): the worker's upload by handle, the owner's playback, and the same retention.
 */
@Module({
  imports: [TasksModule],
  controllers: [RunRecordingController, RecordingLinkController, CallRecordingUploadController, RunCallRecordingController, CallRecordingLinkController],
  providers: [RecordingsService, CallRecordingsService, RecordingsFinalizeHandler, RecordingsFinalizeTask, RecordingsRetentionHandler, RecordingsRetentionTask, RecordingsRetentionDoctorCheck],
  exports: [RecordingsService, CallRecordingsService],
})
export class RecordingsModule {}
