// The tool-selection measurement of E64.20 (#1523): ten requests an AI assistant might get, each with the tool it should call first, run
// against the default tool list of before (an app with the old default consent, the step-up tools advertised as they were) and the lean
// list of now. A measurement, not a CI gate: `npm run mcp:tool-selection --workspace=api -- --user <email>` runs it with a real model
// through the platform AI service; `test/mcp-tool-selection.spec.ts` only checks the cases are answerable from both lists.
import { MCP_SCOPES, type McpScope } from '../../src/mcp/mcp.scopes';
import { MCP_TOOLS, type McpTool } from '../../src/mcp/mcp.tools';
import { EVERY_CAPABILITY, type OwnerCapabilities } from '../../src/mcp/mcp.capabilities';
import { STEP_UP_NOTE } from '../../src/mcp/mcp.dispatcher';

export interface SelectionCase {
  request: string;
  /** The tool a good assistant calls first; any of them counts. */
  expect: readonly string[];
}

/** Ten fixed requests (no site's name, no personal data). */
export const SELECTION_CASES: readonly SelectionCase[] = [
  { request: 'Book me a table for two at an Italian place near the office on Friday at 8pm.', expect: ['run_goal'] },
  { request: 'Download my latest electricity bill and tell me the amount due.', expect: ['run_goal', 'task_run'] },
  { request: 'Check the status of the run you started a few minutes ago.', expect: ['run_status', 'run_wait', 'runs_list'] },
  { request: 'Stop it, I changed my mind.', expect: ['run_cancel'] },
  { request: 'What is it asking me?', expect: ['inbox_list', 'run_status', 'run_wait'] },
  { request: 'Tell it the answer is yes, go ahead with the cheaper option.', expect: ['inbox_answer'] },
  { request: 'Run my weekly expense report task.', expect: ['tasks_list', 'task_run'] },
  { request: 'Pause that run for now, I will come back to it.', expect: ['run_pause'] },
  { request: 'Find out when the pharmacy on Main Street closes today and call them to check they have my prescription ready.', expect: ['run_goal'] },
  { request: 'What did my runs do today?', expect: ['runs_list'] },
];

/** The default consent before E64.20. */
export const OLD_DEFAULT_SCOPES: readonly McpScope[] = ['runs:read', 'usage:read', 'runs:write', 'tasks:write', 'inbox:read', 'inbox:write'];
/** What that consent could call before E64.20 (model-visible tools only), pinned by hand. */
export const OLD_DEFAULT_TOOLS: readonly string[] = [
  'run_goal', 'run_status', 'run_wait', 'runs_list', 'run_cancel', 'run_pause', 'run_resume', 'run_export', 'run_diagnostics', 'task_consistency', 'runs_stats',
  'task_improvement_request', 'task_improvement_get', 'tasks_list', 'task_create', 'task_update', 'task_run', 'task_run_batch', 'batch_status', 'schedule_create',
  'schedule_preview', 'task_pause', 'task_resume', 'schedules_list', 'inbox_list', 'inbox_answer', 'ask_human', 'question_status', 'usage_report', 'policies_list',
  'policy_get', 'policies_export', 'hosts_list',
];

/** One tool as the model is shown it: a name and a description. */
export interface ShownTool {
  name: string;
  description: string;
}

const modelVisible = (t: McpTool) => !t.visibility && !t.feature;
const byName = (n: string) => MCP_TOOLS.find((t) => t.name === n)!;

/** Before: the old callable list with the registry descriptions, then every other model tool marked as a step-up (advertising was on). */
export function oldDefaultList(): ShownTool[] {
  const callable = new Set(OLD_DEFAULT_TOOLS);
  return MCP_TOOLS.filter(modelVisible).map((t) => ({ name: t.name, description: callable.has(t.name) ? t.description : `${t.description} ${STEP_UP_NOTE}` }));
}

/** Now: the default consent's model tools, with the hosted descriptions of `run_goal` and `task_run`. */
export function newDefaultList(caps: OwnerCapabilities = EVERY_CAPABILITY): ShownTool[] {
  const defaults = new Set<string>(MCP_SCOPES.filter((s) => s.default).map((s) => s.id));
  return MCP_TOOLS.filter((t) => modelVisible(t) && defaults.has(t.scope)).map((t) => ({ name: t.name, description: t.hostedDescription ? t.hostedDescription(caps) : t.description }));
}

/** Whether the old list's callable tools are still the registry's. */
export function oldToolsExist(): boolean {
  return OLD_DEFAULT_TOOLS.every((n) => Boolean(byName(n)));
}

/** The hit rate of `choose` (the first tool a model calls for a request, or null) over the cases. */
export async function hitRate(tools: readonly ShownTool[], choose: (tools: readonly ShownTool[], request: string) => Promise<string | null>): Promise<{ hits: number; total: number; rows: Array<{ request: string; chose: string | null; hit: boolean }> }> {
  const rows: Array<{ request: string; chose: string | null; hit: boolean }> = [];
  for (const c of SELECTION_CASES) {
    const chose = await choose(tools, c.request);
    rows.push({ request: c.request, chose, hit: chose !== null && c.expect.includes(chose) });
  }
  return { hits: rows.filter((r) => r.hit).length, total: rows.length, rows };
}
