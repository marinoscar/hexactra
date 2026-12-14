// `npm run mcp:tool-selection --workspace=api -- --user owner@example.test [--runs 3]` (E64.20, #1523): how often one model picks the right
// first tool for ten fixed assistant requests, shown the default MCP tool list of before (the old default consent, step-up tools advertised)
// and the lean list of now. A measurement for the pull request, not a CI gate; it costs a few model calls.
//
// It needs a console database that already has AI configured (a deployment key and the model tiers: runtime settings in the admin UI) and a
// user whose AI settings the run may use (`--user`). Each request is one model turn with the tools offered and the same short system text;
// the first tool the model calls is recorded and the turn stops there. Nothing is executed.
import { AiService, defineTool } from '@marinoscar/platform-api/ai';
import { z } from 'zod';

import { CHAT_ORCHESTRATOR_FEATURE_ID } from '../src/chat/chat-orchestrator.feature';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { INSTR_HOSTED, instructionsFor } from '../src/mcp/mcp.tools';
import { OLD_DEFAULT_SCOPES, hitRate, newDefaultList, oldDefaultList, type ShownTool } from '../test/support/mcp-tool-selection';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

class Chosen extends Error {
  constructor(readonly tool: string) {
    super(tool);
  }
}

async function main(): Promise<number> {
  const email = arg('user');
  if (!email) throw new Error('--user <email>: the account whose AI settings the measurement uses');
  const runs = Number(arg('runs') ?? 1);
  const app = await createApp();
  await app.init();
  try {
    const user = await app.get(PrismaService).user.findFirst({ where: { email } });
    if (!user) throw new Error(`--user: no account with the email ${email}`);
    const ai = app.get(AiService);
    const choose = (instructions: string) => async (tools: readonly ShownTool[], request: string): Promise<string | null> => {
      const defined = tools.map((t) =>
        defineTool({
          name: t.name,
          description: t.description,
          parameters: z.object({}),
          execute: async () => {
            throw new Chosen(t.name);
          },
        }),
      );
      try {
        await ai.forUser(user.id, { feature: CHAT_ORCHESTRATOR_FEATURE_ID }).runTools({ instructions, input: request, tools: defined, maxSteps: 1 });
        return null;
      } catch (e) {
        if (e instanceof Chosen) return e.tool;
        throw e;
      }
    };
    // The old list read the old instructions: the old default consent's text, which is today's non-hosted text for those scopes plus the
    // hosted sentences (byte for byte what an app with the old default consent read before E64.20).
    const oldScopes = new Set<string>([...OLD_DEFAULT_SCOPES, 'runs:analyze', 'schedules:read', 'policies:read', 'fleet:read']);
    const oldInstructions = `${instructionsFor((s) => oldScopes.has(s))}\n${INSTR_HOSTED}`;
    const newInstructions = instructionsFor((s) => ['runs:read', 'runs:write', 'inbox:read', 'inbox:write'].includes(s), { hosted: true });
    const lines = ['| List | Tools shown | Hits | Rate |', '|---|---|---|---|'];
    for (const [label, list, instructions] of [['before', oldDefaultList(), oldInstructions], ['lean default', newDefaultList(), newInstructions]] as const) {
      let hits = 0;
      let total = 0;
      for (let i = 0; i < runs; i += 1) {
        const r = await hitRate(list, choose(instructions));
        hits += r.hits;
        total += r.total;
        for (const row of r.rows) process.stdout.write(`${label}\t${row.hit ? 'hit ' : 'miss'}\t${row.chose ?? '(none)'}\t${row.request}\n`);
      }
      lines.push(`| ${label} | ${list.length} | ${hits}/${total} | ${Math.round((100 * hits) / total)}% |`);
    }
    process.stdout.write(`\n${lines.join('\n')}\n`);
    return 0;
  } finally {
    await app.close();
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    process.exit(1);
  },
);
