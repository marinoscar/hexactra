// The `timing` of a run (E58.27, #1278) as the run page (`GET /runs/{id}`) and the export file show it.
import { z } from 'zod';

const ms = (text: string) => z.number().int().min(0).describe(text);
const modelTimeSchema = z.object({
  model: z.string().describe('The model, as provider:model'),
  tiers: z.array(z.enum(['fast', 'standard', 'frontier'])).describe("The policy tiers this model served in the run, from its policy snapshot; empty when not known"),
  calls: z.number().int().describe('Model calls it served'),
  avgMs: ms('Average milliseconds per call'),
});

export const runTimingSchema = z
  .object({
    totalMs: ms('From the start of the run to its end (or now, while it runs); 0 before it started'),
    parts: z.object({
      modelMs: ms('Waiting for the model (the sum of each call\'s latency)').nullable().describe('Waiting for the model; null for a run from before it was measured'),
      toolsMs: ms('The browser and the tools acting: each action step\'s own time'),
      siteMs: ms('Waiting for the site: waits for a page to finish loading, and for an element or a download'),
      ownerMs: ms('Waiting for the owner: a question, a takeover or a pause'),
      otherMs: ms('The rest of the running time: starting up, screenshots, saving, the run\'s own checks'),
    }),
    models: z.array(modelTimeSchema).describe('Per model, slowest first; empty when no call was measured'),
    slowest: modelTimeSchema
      .extend({ slow: z.boolean().describe('Averaged more than 8 seconds per call: runs on this model feel slow') })
      .nullable()
      .describe('The slowest model the run used, with the tier it served'),
  })
  .describe('Where the run\'s time went (E58.27): the model thinking, the browser and tools, the site, the owner, and the rest; computed from recorded facts');
