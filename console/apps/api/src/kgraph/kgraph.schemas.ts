import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const taskKgraphSchema = z.object({
  taskId: z.string().uuid(),
  mode: z.enum(['off', 'learn', 'reuse']).describe('`off`: AI only, nothing captured. `learn`: the AI runs as before and a procedure is compiled, never executed. `reuse`: compiled steps run without the model; the AI repairs.'),
  available: z.boolean().describe('Both the deployment and your own switch are on. While false, the stored mode is kept and unused.'),
  autoReuse: z
    .object({
      state: z.enum(['switched', 'ready']).describe('`switched`: the task switched to reuse by itself after two clean runs matched its learned steps (E59.8); setting another mode undoes it for good. `ready`: the learned steps are ready but have a step that sends, pays, uploads or writes, so only you switch it.'),
      versionNumber: z.number().int(),
      reasons: z.array(z.string()).describe('Why a `ready` procedure waits for you, in plain words. Empty for `switched`.'),
      at: z.string(),
    })
    .optional()
    .describe('Automatic reuse (E59.8): present only while the task is in reuse after the automatic switch (`switched`) or in Learn only with a procedure ready for you (`ready`).'),
});
export const putTaskKgraphSchema = z.object({ mode: z.enum(['off', 'learn', 'reuse']) }).strict();
export const kgraphStatusSchema = z.object({
  deployment: z.boolean().describe('Your administrator allows the Knowledge Graph (system setting `kgraph.enabled`).'),
  user: z.boolean().describe('You turned it on (your setting `kgraph.enabled`).'),
  available: z.boolean().describe('Both are on.'),
  everyday: z.boolean().describe('You turned on "Use what was learned in chats and one-off runs" (your setting `kgraph.everyday`). Effective only while `available`: such a run is offered your saved procedures that fit its goal; a saved task is unaffected.'),
  autoApproveFacts: z.boolean().describe('You turned on "Approve facts from server records automatically" (your setting `kgraph.autoApproveFacts`, E46.36). Effective only while `available`: a newly derived navigation, timing or quirk fact becomes active without a review. Sign-in facts, agent proposals and imported facts always wait for you.'),
});
export const kgraphPurgeSchema = z.object({
  deleted: z.object({ procedures: z.number(), versions: z.number(), nodes: z.number(), edges: z.number(), tasks: z.number(), runs: z.number(), reviews: z.number(), evidence: z.number(), traces: z.number(), ledger: z.number(), siteFacts: z.number() }),
});

export class TaskKgraphResponseDto extends createZodDto(taskKgraphSchema) {}
export class PutTaskKgraphDto extends createZodDto(putTaskKgraphSchema) {}
export class KgraphStatusResponseDto extends createZodDto(kgraphStatusSchema) {}
export class KgraphPurgeResponseDto extends createZodDto(kgraphPurgeSchema) {}

export const restoreVersionSchema = z.object({ versionId: z.string().min(1).max(200) }).strict();
export const restoredSchema = z.object({
  procedureId: z.string(),
  restoredFrom: z.string().describe('The retired or suspended version chosen.'),
  versionId: z.string().describe('The new candidate copy: its first run is a verification run (it asks before every commit-class step), then it is active.'),
});
export const forgottenSchema = z.object({ procedureId: z.string(), retired: z.number().describe('Versions retired: the task learns again.') });
export class RestoreVersionDto extends createZodDto(restoreVersionSchema) {}
export class RestoredResponseDto extends createZodDto(restoredSchema) {}
export class ForgottenResponseDto extends createZodDto(forgottenSchema) {}

export const forgetManySchema = z
  .object({ procedureIds: z.union([z.array(z.string().min(1).max(200)).min(1).max(1000), z.literal('all')]).describe("The procedures to forget, or `'all'` for every one of yours.") })
  .strict();
export const forgottenManySchema = z.object({
  procedures: z.number().describe('Your procedures forgotten (an id that is not yours is skipped).'),
  retired: z.number().describe('Versions retired in all: each task learns again from its next successful run. Site facts are kept.'),
});
export class ForgetManyDto extends createZodDto(forgetManySchema) {}
export class ForgottenManyResponseDto extends createZodDto(forgottenManySchema) {}
