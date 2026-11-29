import { Body, Controller, Get, Put } from '@nestjs/common';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentUser } from '@marinoscar/platform-api/identity';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { FilesAdminSettingsResponseDto, PutFilesAdminSettingsDto } from './agent-files-admin.schemas';
import { AgentFilesAdminService } from './agent-files-admin.service';

/** Agent files for an administrator (E57.3, #1136): the system settings' `files` namespace and what is stored right now. */
@ApiTags('Agent files')
@Controller('admin/files')
export class AgentFilesAdminController {
  constructor(private readonly admin: AgentFilesAdminService) {}

  @Get('settings')
  @ApiDataResponse(FilesAdminSettingsResponseDto)
  @Auth({ permissions: ['system_settings:read'] })
  @ApiOperation({
    summary: 'The agent files settings and current usage',
    description: 'Whether the agent may hold files, how many hours a file is kept, the largest file and the storage one owner may hold (the system setting `files`), with the files and bytes stored right now over every owner. Counts only: never a file or its name.',
  })
  get() {
    return this.admin.get();
  }

  @Put('settings')
  @ApiDataResponse(FilesAdminSettingsResponseDto)
  @Auth({ permissions: ['system_settings:write'] })
  @ApiOperation({
    summary: 'Change the agent files settings',
    description: 'The fields sent change; the others keep their value. A new number of hours applies to files stored afterwards; a lower one also shortens the files already held, on the next hourly cleanup, and a higher one never extends a file.',
  })
  put(@CurrentUser('id') userId: string, @Body() body: PutFilesAdminSettingsDto) {
    return this.admin.put(userId, body);
  }
}
