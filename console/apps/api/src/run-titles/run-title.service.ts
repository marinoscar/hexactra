import { Injectable, Logger, Optional } from '@nestjs/common';
import { AiError, AiService, aiErrorLogDetails } from '@marinoscar/platform-api/ai';

import { HelperModels } from '../ai-helpers/helper-models';
import { PrismaService } from '../prisma/prisma.service';
import { RUN_TITLE_FEATURE_ID } from './run-title.feature';
import { cleanTitle, TITLE_INSTRUCTIONS, titleInput } from './title-text';

export type RunTitleOutcome = 'written' | 'off' | 'kept' | 'gone' | 'empty' | 'failed';

/**
 * Writes a run's short title (E55.2, #1095), in its own job, outside the
 * agent loop.
 *
 * - It reads the MASKED goal and the task's name only (`titleInput`): never a
 *   step, a result, a page or a secret, and never the stored goal's values.
 * - The answer is cleaned and masked (`cleanTitle`) and written only while the
 *   title is still empty.
 * - It is a label: the runner, the gates and the chat never read it, so a run
 *   is the same with or without it (`runner-characterisation.db.spec.ts`).
 * - Nothing here can fail a run: every failure is an outcome and a log line.
 * - The model is the owner's title model (`aiHelpers.titleModel`), else their
 *   default; off with `aiHelpers.runTitles`. The call is recorded by the AI
 *   gateway under the feature `run_title`; it is not part of the run's cost.
 */
@Injectable()
export class RunTitleService {
  private readonly log = new Logger(RunTitleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly helpers: HelperModels,
    @Optional() private readonly ai?: AiService,
  ) {}

  async write(runId: string, userId: string, orgId: string | null): Promise<RunTitleOutcome> {
    try {
      if (!this.ai) return 'off';
      if (!(await this.helpers.settings(userId)).runTitles) return 'off';
      const db = this.prisma.forUser({ userId });
      const run = await db.run.findFirst({ where: { id: runId }, select: { goal: true, title: true, task: { select: { name: true } } } });
      if (!run) return 'gone';
      if (run.title) return 'kept';
      if (!run.goal.trim()) return 'empty';
      const target = await this.helpers.target(userId, 'title');
      const response = await this.ai.forUser(userId, { feature: RUN_TITLE_FEATURE_ID, ...(orgId ? { orgId } : {}) }).respond({ ...target, instructions: TITLE_INSTRUCTIONS, input: titleInput(run.goal, run.task?.name), maxOutputTokens: 400 });
      const title = cleanTitle(response.outputText);
      if (!title) return 'empty';
      const wrote = await db.run.updateMany({ where: { id: runId, title: '' }, data: { title } });
      return wrote.count ? 'written' : 'kept';
    } catch (e) {
      const detail = e instanceof AiError ? `(${e.code}) ${aiErrorLogDetails(e)}`.trimEnd() : e instanceof Error ? e.message : String(e);
      this.log.warn(`run ${runId}: no title written: ${detail}`);
      return 'failed';
    }
  }
}
