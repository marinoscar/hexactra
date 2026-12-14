// The tools a run is offered, in the order the model has always been offered them (E41.1, #698). One function, called by the host
// (`build-context.ts`) and by the scenario kit (`test/replay/run-scenario.ts`), so what a scenario measures is what a run gets.
import { browserFamilies } from '@marinoscar/hexactra-browser-agent/families';
import { browserTools } from '@marinoscar/hexactra-browser-agent/tools';
import { notesTool, planTool, ToolRegistry, type AnyContext, type RunnerTool, type ToolFamily } from '@marinoscar/hexactra-agent';
import { accountsFamily, connectionTools } from './tools/connections';
import { typeEmailCode } from './tools/email-code';

export interface RunToolsOptions<C extends AnyContext> {
  /** A task that never opens a browser (E39.7) is offered no browser tool: only the question tool, the connections and `finish`. */
  needsBrowser: 'auto' | 'always' | 'never';
  /** `propose_memory` (when the deployment has memory proposals). */
  proposeMemory?: RunnerTool<C> | null;
  /** `propose_saving_login` (when the run may offer to save a sign-in). */
  proposeSavingLogin?: RunnerTool<C> | null;
  savedLogins?: readonly RunnerTool<C>[] | null;
  savedIdentity?: readonly RunnerTool<C>[] | null;
  savedCards?: readonly RunnerTool<C>[] | null;
  /** Hexactra passkeys (E47.5): offered only when saved sign-ins are on and the owner's provider keeps passkeys. */
  passkeys?: readonly RunnerTool<C>[] | null;
  /** The run lists a connection and the deployment has the connections module (E39.7). */
  connections: boolean;
  /** The tools of the owner's MCP servers the run lists (E39.9), already built, and one family per server (E41.2). */
  mcp: readonly RunnerTool<C>[];
  mcpFamilies?: readonly ToolFamily<C>[];
  /**
   * Web search (E50.7): `web_search` and `web_fetch` and the web family, given ONLY when the run's snapshot says web search is on. Registered
   * after the MCP tools and before `finish`; null or absent, the run is offered exactly the tools, in the order, it was before.
   */
  web?: { tools: readonly RunnerTool<C>[]; family: ToolFamily<C> } | null;
  /**
   * Agent files (E57.12): the file tools and the files family, given ONLY when the run's snapshot says files are on. Registered after the
   * web tools and before `finish`; null or absent, the run is offered exactly the tools, in the order, it was before. A tool of the list
   * whose port the host has not bound is hidden by its own `available`, so a new file tool needs no change here.
   */
  files?: { tools: readonly RunnerTool<C>[]; family: ToolFamily<C> } | null;
  /**
   * The phone (E64.10): `phone_call` and the phone family, given ONLY when the run's snapshot says the phone is on. Registered after the
   * file tools and before `finish`; null or absent, the run is offered exactly the tools, in the order, it was before.
   */
  voice?: { tools: readonly RunnerTool<C>[]; family: ToolFamily<C> } | null;
  /**
   * The owner's learned procedures (E46.22): given ONLY when the run's Knowledge Graph mode is `reuse`, and registered after every other tool,
   * so a run with the feature off is offered exactly the tools, in the order, it was before.
   */
  procedures?: { tools: readonly RunnerTool<C>[]; family: ToolFamily<C> } | null;
  /**
   * The agent's site fact proposals (E46.31): given ONLY when the run's Knowledge Graph mode is `learn` or `reuse` (or `everyday`, #850),
   * and registered after every other tool, the procedures included, so a run with the feature off is offered exactly what it was before.
   */
  siteFacts?: { tools: readonly RunnerTool<C>[]; family: ToolFamily<C> } | null;
  /**
   * `skill_read` (#1008): given ONLY when the run has a fitting skill of its owner and the switches are on, and registered after every
   * other tool, so a run without one is offered exactly what it was before.
   */
  skills?: { tools: readonly RunnerTool<C>[]; family: ToolFamily<C> } | null;
}

/**
 * Registers the run's tools on a new registry, in the fixed order (part of the stable prefix the provider caches), and the tool families that
 * describe them (E41.2): the owner's accounts, each MCP server, the browser and the desktop. Only a family with a tool offered is shown.
 */
export function registerRunTools<C extends AnyContext>(o: RunToolsOptions<C>): ToolRegistry<C> {
  const registry = new ToolRegistry<C>();
  const noBrowser = o.needsBrowser === 'never';
  const core = browserTools.core as unknown as RunnerTool<C>[];
  registry.registerAll(noBrowser ? core.filter((t) => t.name === 'request_human') : core);
  if (o.proposeMemory) registry.register(o.proposeMemory);
  if (o.proposeSavingLogin && !noBrowser) registry.register(o.proposeSavingLogin);
  if (!noBrowser) registry.register(browserTools.typeSecret as unknown as RunnerTool<C>);
  if (o.savedLogins && !noBrowser) registry.registerAll(o.savedLogins);
  if (o.savedIdentity && !noBrowser) registry.registerAll(o.savedIdentity);
  if (o.savedCards && !noBrowser) registry.registerAll(o.savedCards);
  if (o.passkeys && !noBrowser) registry.registerAll(o.passkeys);
  // The owner's connections (E39.7): offered only when the run has one with the capability switched on (`available`).
  if (o.connections) registry.registerAll(connectionTools as unknown as RunnerTool<C>[]);
  // E58.9: a code a site emailed, typed from the owner's mailbox by the fabric (offered with a mail account that reads, and a browser).
  if (o.connections && !noBrowser) registry.register(typeEmailCode as unknown as RunnerTool<C>);
  // The tools of the owner's MCP servers (E39.9): the ones the owner enabled on the connections the run lists, namespaced by the connection.
  registry.registerAll(o.mcp);
  // Web search (E50.7): offered to every run of an owner who set it up and switched it on, a run that never opens a browser too.
  if (o.web) registry.registerAll(o.web.tools);
  // Agent files (E57.12): offered to every run of an owner while files are switched on, a run that never opens a browser too.
  if (o.files) registry.registerAll(o.files.tools);
  // The phone (E64.10): offered to every run of an owner who set it up and switched it on, a run that never opens a browser too.
  if (o.voice) registry.registerAll(o.voice.tools);
  // The run's working notes (E59.16, #1329): offered to every run, a run without a browser and a benchmark trial too (they are the run's own).
  registry.register(notesTool as unknown as RunnerTool<C>);
  // The run plan (E60.1, #1333): offered unless the run's policy switched planning off (`available`), a run without a browser too.
  registry.register(planTool as unknown as RunnerTool<C>);
  registry.register(browserTools.finish as unknown as RunnerTool<C>);
  if (o.procedures) registry.registerAll(o.procedures.tools);
  const siteFacts = o.siteFacts && !noBrowser ? o.siteFacts : null;
  if (siteFacts) registry.registerAll(siteFacts.tools);
  if (o.skills) registry.registerAll(o.skills.tools);
  registry.registerFamilies([accountsFamily as unknown as ToolFamily<C>, ...(o.mcpFamilies ?? []), ...(o.web ? [o.web.family] : []), ...(o.files ? [o.files.family] : []), ...(o.voice ? [o.voice.family] : []), ...(browserFamilies as unknown as ToolFamily<C>[]), ...(o.procedures ? [o.procedures.family] : []), ...(siteFacts ? [siteFacts.family] : []), ...(o.skills ? [o.skills.family] : [])]);
  return registry;
}
