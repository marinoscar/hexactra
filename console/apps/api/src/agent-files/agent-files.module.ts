import { Module, type DynamicModule } from '@nestjs/common';

import { isSliceEnabled } from '../platform/slices/manifest';
import { AgentFilesAdminController } from './agent-files-admin.controller';
import { AgentFilesAdminService } from './agent-files-admin.service';
import { AgentFilesController } from './agent-files.controller';
import { AgentFilesOrphanHandler, AgentFilesRetentionDoctorCheck, AgentFilesRetentionHandler, AgentFilesRetentionTask, AgentFilesUserRemoval } from './agent-files-retention.jobs';
import { AgentFileMetrics } from './agent-files.metrics';
import { agentFileObjectsProvider } from './agent-files.objects';
import { AgentFilesService } from './agent-files.service';
import { GivenFilesService } from './given-files';
import { PdfReaderDoctorCheck } from './pdf-reader.doctor-check';

const objects = agentFileObjectsProvider(isSliceEnabled('storage'));

/**
 * Agent files (epic E57, #1133; docs/files.md): the one owner-scoped store for every file the agent holds (E57.2, #1135), its
 * retention jobs, Doctor check and administrator settings (E57.3, #1136), and the owner's Files API (E57.4, #1137). The files tools (#1146), `file_read`
 * (#1152) and the connection file port (#1153) import it and use `AgentFilesService`.
 */
@Module({
  imports: [...(objects.imports as NonNullable<DynamicModule['imports']>)],
  controllers: [AgentFilesController, AgentFilesAdminController],
  providers: [
    AgentFilesService,
    GivenFilesService,
    AgentFileMetrics,
    AgentFilesAdminService,
    AgentFilesRetentionHandler,
    AgentFilesOrphanHandler,
    AgentFilesRetentionTask,
    AgentFilesRetentionDoctorCheck,
    PdfReaderDoctorCheck,
    AgentFilesUserRemoval,
    ...objects.providers,
  ],
  exports: [AgentFilesService, AgentFileMetrics, GivenFilesService],
})
export class AgentFilesModule {}
