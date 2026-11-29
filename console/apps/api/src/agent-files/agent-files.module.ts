import { Module, type DynamicModule } from '@nestjs/common';

import { isSliceEnabled } from '../platform/slices/manifest';
import { AgentFileMetrics } from './agent-files.metrics';
import { agentFileObjectsProvider } from './agent-files.objects';
import { AgentFilesService } from './agent-files.service';

const objects = agentFileObjectsProvider(isSliceEnabled('storage'));

/**
 * Agent files (epic E57, #1133; docs/files.md): the one owner-scoped store for every file the agent holds. This module is the
 * store only (E57.2, #1135): no route, tool or page. Retention (#1136), the API (#1137), the files tools (#1146), `file_read`
 * (#1152) and the connection file port (#1153) import it and use `AgentFilesService`.
 */
@Module({
  imports: [...(objects.imports as NonNullable<DynamicModule['imports']>)],
  providers: [AgentFilesService, AgentFileMetrics, ...objects.providers],
  exports: [AgentFilesService, AgentFileMetrics],
})
export class AgentFilesModule {}
