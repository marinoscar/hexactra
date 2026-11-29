import { Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { SystemSettingsService } from '@marinoscar/platform-api/settings';
import type { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import type { FilesAdminSettings } from './agent-files-admin.schemas';
import { readFilesSettings, type FilesSettings } from './agent-files.settings';

/** The audit action of a change to the `files` settings. */
export const FILES_SETTINGS_CHANGED_AUDIT_ACTION = 'files.settings.changed';

/**
 * Reads and writes the system settings' `files` namespace (E57.3, #1136): the same document `/api/system-settings` edits, through
 * the platform's service, with what is stored right now. The audit event carries the keys changed and the new values, which are a
 * switch and three numbers.
 *
 * A change to `keepHours` applies to files stored afterwards. A lower value also shortens the files already held, on the next
 * hourly retention pass (`agent.files.retention`); a higher value never extends one.
 */
@Injectable()
export class AgentFilesAdminService {
  private readonly log = new Logger(AgentFilesAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly settings?: SystemSettingsService,
  ) {}

  private service(): SystemSettingsService {
    if (!this.settings) throw new ServiceUnavailableException('System settings are not available');
    return this.settings;
  }

  private async read(): Promise<FilesSettings> {
    return readFilesSettings(await this.service().getNamespace('files'));
  }

  async get(now = new Date()): Promise<FilesAdminSettings> {
    const settings = await this.read();
    const live: Prisma.AgentFileWhereInput = { state: 'ready', expiresAt: { gt: now } };
    const [total, owners] = await Promise.all([
      this.prisma.agentFile.aggregate({ where: live, _sum: { size: true }, _count: true }),
      this.prisma.agentFile.findMany({ where: live, distinct: ['userId'], select: { userId: true } }),
    ]);
    return { ...settings, usage: { files: total._count, bytes: Number(total._sum.size ?? 0), owners: owners.length } };
  }

  async put(userId: string, patch: Partial<FilesSettings>): Promise<FilesAdminSettings> {
    const before = await this.read();
    const next = { ...before, ...patch };
    await this.service().patchSettings({ files: next } as never, userId);
    const changed = (Object.keys(patch) as (keyof FilesSettings)[]).filter((k) => before[k] !== next[k]);
    if (changed.length) {
      try {
        await this.prisma.auditEvent.create({
          data: { actorUserId: userId, action: FILES_SETTINGS_CHANGED_AUDIT_ACTION, targetType: 'system_settings', targetId: 'files', meta: { changed, ...next } as Prisma.InputJsonValue },
        });
      } catch (err) {
        this.log.warn(`${FILES_SETTINGS_CHANGED_AUDIT_ACTION}: the audit record could not be written: ${err instanceof Error ? err.name : 'error'}`);
      }
    }
    return this.get();
  }
}
