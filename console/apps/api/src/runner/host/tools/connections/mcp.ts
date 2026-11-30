// The tools of the owner's MCP servers (E39.9, #606): one `RunnerTool` per tool the owner enabled (E50.17: on every active server), built when
// a job starts from the stored catalogue (`McpRunService.toolsFor`) and registered like any other tool (group `connection:<id>`).
//
//   * The model's name is `<label_slug>__<tool_name>` and its description is prefixed with the connection's label; every description is
//     cleaned and capped. One fixed line in the instructions says these tools come from third parties (`MCP_TRUST_LINE`).
//   * `read` tools (the OWNER marked them) are called without asking. `write` tools go through the connection gate of #604: a card the
//     server builds from the validated arguments, the same call once approved, and "Don't ask again" per connection and tool. They are
//     commit-class: an intent step before the request, and an unknown outcome is never repeated blindly.
//   * Arguments are validated against the tool's stored JSON schema BEFORE any request, then redacted of every credential. The result is
//     redacted, capped, marked untrusted and wrapped; images, audio and resource links are dropped, unless the run has agent files (E57.21):
//     then a returned image, audio clip or blob is stored (source `mcp`) and named by handle, and a resource link is listed, never fetched.
//   * E57.21: a WRITE tool's field that the schema marks as file content (`contentEncoding: base64`, `format: byte`) takes a stored file's
//     handle; the card names the file, and its content is read and put in only after the approval, after redaction. Never a read tool.
//   * At the moment of a call the stored tool is checked again (same hash, same mode, enabled): a tool the owner switched off, or that
//     changed, since the job started is refused.
import { Readable } from 'node:stream';

import { z } from 'zod';

import type { QuestionAction } from '../../../../questions/questions.contract';
import { fieldName, fileFields, valueAt, withValueAt } from '../../../../connections/mcp/mcp-files';
import type { McpResultFile } from '../../../../connections/mcp/mcp-result';
import { checkArguments, offeredParameters, type ArgsCheck } from '../../../../connections/mcp/mcp-validate';
import { redactArgs } from '../../../../connections/mcp/mcp-redact';
import { labelSlug, modelToolName } from '../../../../connections/mcp/mcp-text';
import { MCP_FILE_ARGUMENT_DEFAULT_MB, MCP_MAX_TOOLS_PER_RUN, MCP_TRUST_LINE } from '../../../../connections/mcp/mcp.constants';
import type { McpRunTool } from '../../../../connections/mcp/mcp-run.service';
import type { SnapshotConnection } from '../../../../policies/policy-snapshot';
import { clip, defineRunnerTool, LEASE_LOST_TEXT, type RunnerTool, type ToolFamily } from '@marinoscar/hexactra-agent';
import { FILE_SPAN_ATTRS, cleanName, fileErrorCode, fileErrorText, fileRef, formatBytes, sizeBucket, stepFile, type FileView } from '@marinoscar/hexactra-files-agent';
import { ATTR } from '../../../trace-attributes';
import type { HostContext } from '../../context';
import type { HostDeps } from '../../deps';
import { settle } from './commit';
import { connectionFileBytesLeft, countConnectionFileBytes } from './file-support';
import { isOpen, openToolboxTool, toolboxesFamily, type Toolbox } from './toolbox';
import { CONNECTION_GATE, hashArgs, openCallIntent, recordStep, refusal, takeRead, wrapMcpContent, type ConnectionDecision, type ConnectionGateRequest } from './support';

/** The most a read returns before the run's own read caps apply. */
const READ_CHARS = 20_000;
const WRITE_CHARS = 4_000;
const FIELDS_ON_CARD = 20;

const asArgs = (raw: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(raw ?? {})) as Record<string, unknown>;
const invalid = (v: Extract<ArgsCheck, { ok: false }>): string =>
  v.unsupported ? "This tool's schema cannot be checked, so it was not called." : `The arguments are not valid for this tool (${v.issues.join('; ')}). Fix them and retry. Nothing was sent.`;

/** What a step may keep about arguments: their names and the size or kind of each value, never a value. */
export function summarizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args).slice(0, 30)) {
    out[k.slice(0, 60)] = typeof v === 'string' ? `${v.length} characters` : Array.isArray(v) ? `${v.length} items` : v !== null && typeof v === 'object' ? 'an object' : v;
  }
  return out;
}

const shown = (v: unknown): string => clip(typeof v === 'string' ? v : JSON.stringify(v), 300);

/** The card's fields, from the validated arguments: a readable list, values truncated. */
function fieldLines(args: Record<string, unknown>): { label: string; value: string }[] {
  const entries = Object.entries(args);
  const lines = entries.slice(0, FIELDS_ON_CARD).map(([k, v]) => ({ label: clip(k, 60), value: shown(v) }));
  return entries.length > FIELDS_ON_CARD ? [...lines, { label: 'More', value: `${entries.length - FIELDS_ON_CARD} more fields not shown` }] : lines;
}

const nameOf = (t: McpRunTool): string => t.title || t.name;

// ---------------------------------------------------------------------------------------------------------------------------
// Files (E57.21): a file a tool returns is stored; a stored file can be given to a write tool's file field

const MB = 1024 * 1024;
const NO_FILES = 'Stored files cannot be given to a tool in this job: agent files are not available. Nothing was sent. Tell the owner.';

/** A stored file named by its handle in a field the tool's schema marks as file content. */
interface FileArgument {
  path: string[];
  file: FileView;
}

/** The largest stored file a tool may be given (`files.mcpFileArgumentMb`), read at the moment of the call. */
async function fileArgumentLimit(ctx: HostContext): Promise<number> {
  try {
    const settings = (await ctx.ext.d.agentFiles?.settings()) as { mcpFileArgumentMb?: number } | undefined;
    return (settings?.mcpFileArgumentMb ?? MCP_FILE_ARGUMENT_DEFAULT_MB) * MB;
  } catch {
    return MCP_FILE_ARGUMENT_DEFAULT_MB * MB;
  }
}

const fileShown = (f: FileView): string => `file "${cleanName(f.name)}" (${formatBytes(f.size)}, stored file${f.originDomain ? ` from ${f.originDomain}` : ''})`;

/**
 * The stored files the arguments give the tool: a handle in a field its schema marks as file content (`fileFields`), never anywhere else (a
 * handle in an ordinary string field is that text). Checked against the limit from the size alone; no byte is read here.
 */
async function planFileArguments(ctx: HostContext, def: McpRunTool, safe: Record<string, unknown>): Promise<FileArgument[] | string> {
  const out: FileArgument[] = [];
  for (const path of fileFields(def.inputSchema)) {
    const v = valueAt(safe, path);
    const ref = typeof v === 'string' ? fileRef(v.trim()) : null;
    if (!ref) continue;
    const files = ctx.ext.files;
    if (!files?.connectionFiles?.read) return NO_FILES;
    let file: FileView;
    try {
      file = await files.store.info(ref);
    } catch (e) {
      return `${fileErrorText(fileErrorCode(e))} Nothing was sent.`;
    }
    const limit = await fileArgumentLimit(ctx);
    if (file.size > limit) return `"${cleanName(file.name)}" is ${formatBytes(file.size)}, larger than a file a tool may be given (${formatBytes(limit)}). Nothing was sent.`;
    out.push({ path, file });
  }
  return out;
}

const resultLine = (f: FileView): string => `The tool returned a file: ${f.handle} "${cleanName(f.name)}" (${f.contentType}, ${formatBytes(f.size)})`;

/** Stores the files a result carried (source `mcp`), under the run's allowance for files from connections. A file that cannot be stored is a line too. */
async function storeResultFiles(ctx: HostContext, files: readonly McpResultFile[]): Promise<{ lines: string[]; stored: ReturnType<typeof stepFile>[] }> {
  const port = ctx.ext.files?.connectionFiles;
  const lines: string[] = [];
  const stored: ReturnType<typeof stepFile>[] = [];
  if (!port) return { lines, stored };
  for (const f of files) {
    const bytes = Buffer.from(f.data, 'base64');
    try {
      const file = await port.save({ source: 'mcp', name: f.name, size: bytes.length, stream: Readable.from([bytes]), maxBytes: connectionFileBytesLeft(ctx) });
      countConnectionFileBytes(ctx, file.size);
      stored.push(stepFile(ctx as never, file));
      lines.push(resultLine(file));
      ctx.ports.telemetry.toolAttributes({ [FILE_SPAN_ATTRS.outcome]: 'stored', [FILE_SPAN_ATTRS.count]: stored.length, [FILE_SPAN_ATTRS.sizeBucket]: sizeBucket(file.size) });
    } catch (e) {
      const code = fileErrorCode(e);
      lines.push(`The tool returned a file that was not stored ("${cleanName(f.name)}", ${f.mimeType}): ${fileErrorText(code)}`);
      ctx.ports.telemetry.toolAttributes({ [FILE_SPAN_ATTRS.outcome]: code });
    }
  }
  return { lines, stored };
}

/** What a result adds for the model besides its text: the stored files' lines and the resource links (never fetched). */
const resultExtras = (saved: { lines: string[] }, links: readonly string[]) => ({ ...(saved.lines.length ? { files: saved.lines } : {}), ...(links.length ? { links } : {}) });

interface WritePlan {
  request: ConnectionGateRequest;
  safe: Record<string, unknown>;
  stepArgs: Record<string, unknown>;
  /** E57.21: the stored files the call gives the tool, read once it is approved. */
  fileArgs: FileArgument[];
}

async function planWrite(ctx: HostContext, def: McpRunTool, name: string, raw: unknown): Promise<WritePlan | string> {
  const mcp = ctx.ext.d.mcp!;
  const live = await mcp.check(ctx.run.userId, def.connectionId, def.name, { hash: def.hash, mode: 'write' });
  if (!live.ok) return live.text;
  const args = asArgs(raw);
  const valid = checkArguments(def.hash, def.inputSchema, args);
  if (!valid.ok) return invalid(valid);
  const safe = redactArgs(args, await mcp.exactSecrets(ctx.run.userId));
  const fileArgs = await planFileArguments(ctx, def, safe);
  if (typeof fileArgs === 'string') return fileArgs;
  // The card names each file given to the tool (its name, size and origin) where its handle is; the owner's data goes to a third party.
  const shownArgs = fileArgs.reduce((a, f) => withValueAt(a, f.path, fileShown(f.file)), safe);
  const what = `call "${clip(nameOf(def), 100)}" on "${def.connectionLabel}"`;
  const action: QuestionAction = {
    connectionId: def.connectionId,
    connectionLabel: def.connectionLabel,
    tool: name,
    display: what,
    summary: `call ${clip(nameOf(def), 100)} on ${def.connectionLabel}`,
    lines: [
      { label: 'Server', value: def.connectionLabel },
      { label: 'Tool', value: clip(nameOf(def), 200) },
      ...(fileArgs.length ? [{ label: 'Files sent', value: fileArgs.map((f) => `${fieldName(f.path)}: ${fileShown(f.file)}`).join(', ') }] : []),
      ...fieldLines(shownArgs),
    ],
    hash: hashArgs({ tool: name, connection: def.connectionId, version: def.hash, args: safe, ...(fileArgs.length ? { files: fileArgs.map((f) => `${fieldName(f.path)}:${f.file.id}:${f.file.size}`) } : {}) }),
  };
  const request: ConnectionGateRequest = { tool: name, connection: { id: def.connectionId, label: def.connectionLabel, provider: 'mcp' }, action, summary: `Call ${clip(nameOf(def), 100)} on ${def.connectionLabel}` };
  // `sent_files`, not `files`: the run page reads `files` as the files a step STORED.
  const sent = fileArgs.map((f) => ({ ...stepFile(ctx as never, f.file), field: fieldName(f.path) }));
  return { request, safe, fileArgs, stepArgs: { connection: def.connectionLabel, tool: def.name, arguments: summarizeArgs(safe), ...(sent.length ? { sent_files: sent } : {}) } };
}

const calledOn = (def: McpRunTool): string => `called ${clip(nameOf(def), 100)} on ${def.connectionLabel}`;
const attrs = (ctx: HostContext, effect: 'read' | 'write'): void => ctx.ports.telemetry.toolAttributes({ [ATTR.connectionProvider]: 'mcp', [ATTR.connectionEffect]: effect });
const notes = (out: { truncated: boolean; dropped: string }, extra = false): string[] => [...(out.truncated || extra ? ['The result was cut at the size limit.'] : []), ...(out.dropped ? [`Dropped (not text): ${out.dropped}.`] : [])];

async function runRead(ctx: HostContext, def: McpRunTool, name: string, raw: unknown): Promise<string> {
  const refused = await ctx.preflight();
  if (refused) return refused;
  const started = Date.now();
  const args = asArgs(raw);
  const stepArgs = { connection: def.connectionLabel, tool: def.name, arguments: summarizeArgs(args) };
  const valid = checkArguments(def.hash, def.inputSchema, args);
  if (!valid.ok) {
    await recordStep(ctx, name, started, stepArgs, false, 'the arguments were not valid; nothing was sent');
    return invalid(valid);
  }
  attrs(ctx, 'read');
  const mcp = ctx.ext.d.mcp!;
  const safe = redactArgs(args, await mcp.exactSecrets(ctx.run.userId));
  const keepFiles = ctx.ext.files?.connectionFiles != null;
  const out = await mcp.call(ctx.run.userId, def.connectionId, def.name, safe, { expect: { hash: def.hash, mode: 'read' }, signal: ctx.ports.control.abortSignal, maxChars: READ_CHARS, ...(keepFiles ? { keepFiles } : {}) });
  if (out.kind !== 'ok') {
    await recordStep(ctx, name, started, stepArgs, false, clip(out.text, 300));
    return out.text;
  }
  const taken = takeRead(ctx, { chars: out.text.length });
  if (taken.refused) {
    await recordStep(ctx, name, started, stepArgs, false, 'a read cap of the run was reached');
    return taken.refused;
  }
  const text = out.text.slice(0, taken.chars);
  const saved = await storeResultFiles(ctx, out.files ?? []);
  await recordStep(ctx, name, started, saved.stored.length ? { ...stepArgs, files: saved.stored } : stepArgs, !out.isError, out.isError ? `${def.connectionLabel} reported an error` : calledOn(def), { content: text });
  return wrapMcpContent(def.connectionLabel, { result: text, ...(out.isError ? { isError: true } : {}), ...resultExtras(saved, out.links ?? []), ...(notes(out, taken.cut).length ? { notes: notes(out, taken.cut) } : {}) });
}

async function runWrite(ctx: HostContext, def: McpRunTool, name: string, raw: unknown, decision: ConnectionDecision): Promise<string> {
  const plan = await planWrite(ctx, def, name, raw);
  if (typeof plan === 'string') return plan;
  const refused = await ctx.preflight();
  if (refused) return refused;
  const started = Date.now();
  // A stored file's content is read only now, once the owner approved (or a saved approval covered) this exact call. Nothing is sent without it.
  const insert: { path: string[]; value: string }[] = [];
  for (const f of plan.fileArgs) {
    const read = ctx.ext.files?.connectionFiles?.read;
    if (!read) return NO_FILES;
    try {
      const got = await read(f.file.id, { maxBytes: await fileArgumentLimit(ctx), signal: ctx.ports.control.abortSignal });
      insert.push({ path: f.path, value: got.bytes.toString('base64') });
    } catch (e) {
      const code = fileErrorCode(e);
      return code === 'FILE_TOO_LARGE' ? `"${cleanName(f.file.name)}" is larger than a file a tool may be given. Nothing was sent.` : `${fileErrorText(code)} Nothing was sent.`;
    }
  }
  await ctx.setActivity('acting', { action: { type: name }, timeoutMs: 60_000 });
  const seqBefore = ctx.state.seq;
  const check = "check with one of this server's read tools whether it happened";
  const intent = await openCallIntent(ctx, name, def.connectionId, plan.stepArgs, `call "${clip(nameOf(def), 100)}" on "${def.connectionLabel}"; before anything else, ${check}`);
  if (intent === null) return LEASE_LOST_TEXT;
  attrs(ctx, 'write');
  const unknownApproval = (): void => void ((ctx.memory.connections ??= {}).approved = null);
  try {
    const keepFiles = ctx.ext.files?.connectionFiles != null;
    const out = await ctx.ext.d.mcp!.call(ctx.run.userId, def.connectionId, def.name, plan.safe, { expect: { hash: def.hash, mode: 'write' }, signal: ctx.ports.control.abortSignal, maxChars: WRITE_CHARS, ...(keepFiles ? { keepFiles } : {}), ...(insert.length ? { insert } : {}) });
    if (out.kind === 'ok') {
      const saved = await storeResultFiles(ctx, out.files ?? []);
      await recordStep(ctx, name, started, saved.stored.length ? { ...plan.stepArgs, files: saved.stored } : plan.stepArgs, !out.isError, out.isError ? `${def.connectionLabel} reported an error` : calledOn(def), { intent });
      await settle(ctx, decision, name, seqBefore);
      return wrapMcpContent(def.connectionLabel, { result: out.text, ...(out.isError ? { isError: true } : {}), ...resultExtras(saved, out.links ?? []), ...(notes(out).length ? { notes: notes(out) } : {}) });
    }
    if (out.kind === 'failed' && out.unknown) {
      await recordStep(ctx, name, started, plan.stepArgs, false, `${clip(out.text, 200)} The outcome is not known.`, { intent });
      unknownApproval();
      return `${out.text} It may or may not have happened. Do not repeat it blindly: ${check}, and if you cannot tell, ask the owner.`;
    }
    // Certainly nothing was done (not allowed, not signed in, the arguments refused): the owner's approval stands for a retry.
    await recordStep(ctx, name, started, plan.stepArgs, false, clip(out.text, 300), { intent });
    return out.text;
  } finally {
    await ctx.setActivity('thinking');
  }
}

function describe(def: McpRunTool, files = false): string {
  const title = def.title ? `${def.title}. ` : '';
  // E57.21: with agent files, a write tool's file fields say they take a stored file (fixed text; the field names are the server's).
  const fields = files && def.mode === 'write' ? fileFields(def.inputSchema).map((p) => clip(fieldName(p), 60)) : [];
  const hint = fields.length ? ` [Files: ${fields.join(', ')} take${fields.length === 1 ? 's' : ''} a stored file's handle (file_ and ten characters); its content is sent only after the owner approves.]` : '';
  return clip(`[${def.connectionLabel}] ${title}${def.description}`.trim(), 700 - hint.length) + hint;
}

function build(def: McpRunTool, name: string, parameters: z.ZodTypeAny, first: boolean, deferred: boolean, files = false): RunnerTool<HostContext> {
  const family = mcpFamilyId(def.connectionId);
  const common = {
    name,
    group: `connection:${def.connectionId}`,
    family,
    description: describe(def, files),
    parameters,
    strict: false as const,
    ...(first ? { usage: MCP_TRUST_LINE } : {}),
    // Over the cap (E50.17): offered once the run opened its server's toolbox (`open_toolbox`); never dropped.
    available: (ctx: HostContext) => Boolean(ctx.ext.d.mcp) && ctx.ext.connections.list.some((c) => c.connectionId === def.connectionId) && (!deferred || isOpen(ctx, family)),
  };
  if (def.mode === 'read') return defineRunnerTool({ ...common, execute: (ctx: HostContext, args: unknown) => runRead(ctx, def, name, args) }) as unknown as RunnerTool<HostContext>;
  return defineRunnerTool({
    ...common,
    commits: true,
    gated: {
      [CONNECTION_GATE]: async (ctx: HostContext, args: unknown): Promise<ConnectionGateRequest> => {
        const plan = await planWrite(ctx, def, name, args);
        return typeof plan === 'string' ? refusal(name, plan) : plan.request;
      },
    },
    execute: (ctx: HostContext, args: unknown, gate: Readonly<Record<string, unknown>>) => runWrite(ctx, def, name, args, gate[CONNECTION_GATE] as ConnectionDecision),
  }) as unknown as RunnerTool<HostContext>;
}

/** The family id of an MCP server's tools (E41.2): one family per server. */
export const mcpFamilyId = (connectionId: string): string => `mcp:${connectionId}`;

/**
 * One family per MCP server the run is offered tools of (E41.2): the owner's label as the title, the server's own `instructions` (third-party
 * text: cleaned and capped when stored, and only ever in this line, under `MCP_TRUST_LINE`) or, when it gave none, the first tool titles.
 */
export function mcpFamilies(defs: readonly McpRunTool[]): ToolFamily<HostContext>[] {
  const byServer = new Map<string, McpRunTool[]>();
  for (const d of defs) byServer.set(d.connectionId, [...(byServer.get(d.connectionId) ?? []), d]);
  return [...byServer.values()].map((tools) => {
    const first = tools[0]!;
    const names = tools.slice(0, 5).map((t) => clip(t.title || t.name, 60));
    const own = first.serverInstructions?.trim();
    return {
      id: mcpFamilyId(first.connectionId),
      title: first.connectionLabel,
      whenToUse: own || `Tools the owner added from "${first.connectionLabel}": ${names.join(', ')}${tools.length > 5 ? ', …' : ''}.`,
      rank: 20,
      toolbox: () => `"${first.connectionLabel}" (${tools.length} tool${tools.length === 1 ? '' : 's'})`,
    };
  });
}

/**
 * The tools of the run's MCP connections and their families (E41.2). Over the per-run cap (E50.17) every server is a closed toolbox: its tools
 * are registered but offered only once `open_toolbox` opened it, and the toolboxes family names each with its purpose and tool count.
 */
export async function mcpToolset(d: Pick<HostDeps, 'mcp'>, userId: string, list: readonly SnapshotConnection[], opts: { files?: boolean } = {}): Promise<{ tools: RunnerTool<HostContext>[]; families: ToolFamily<HostContext>[] }> {
  const { tools, defs, deferred } = await buildMcp(d, userId, list, opts.files === true);
  const families = mcpFamilies(defs);
  if (!deferred) return { tools, families };
  const boxes: Toolbox[] = families.map((f) => ({ familyId: f.id, label: f.title, purpose: f.whenToUse, tools: defs.filter((x) => mcpFamilyId(x.connectionId) === f.id) }));
  return { tools: [...tools, openToolboxTool(boxes)], families: [...families, toolboxesFamily(boxes)] };
}

/**
 * The tools of the run's MCP connections, in the order of the list and then by name. Over the per-run cap they are deferred (`mcpToolset`),
 * never dropped. A tool whose schema cannot be both offered to a model and checked here is left out. Empty without the connections module, with the deployment switch off, or with none.
 */
export async function mcpTools(d: Pick<HostDeps, 'mcp'>, userId: string, list: readonly SnapshotConnection[]): Promise<RunnerTool<HostContext>[]> {
  return (await buildMcp(d, userId, list)).tools;
}

async function buildMcp(d: Pick<HostDeps, 'mcp'>, userId: string, list: readonly SnapshotConnection[], files = false): Promise<{ tools: RunnerTool<HostContext>[]; defs: McpRunTool[]; deferred: boolean }> {
  const chosen = list.filter((c) => c.provider === 'mcp');
  if (!d.mcp || chosen.length === 0) return { tools: [], defs: [], deferred: false };
  const defs = await d.mcp.toolsFor(userId, chosen.map((c) => ({ connectionId: c.connectionId, access: c.access })));
  const usable: { def: McpRunTool; parameters: z.ZodTypeAny }[] = [];
  for (const def of defs) {
    const parameters = offeredParameters(def.hash, def.inputSchema);
    if (parameters) usable.push({ def, parameters });
  }
  // Over the cap the trust line goes with `open_toolbox`, which is offered for the whole run; otherwise with the first tool, as before.
  const deferred = usable.length > MCP_MAX_TOOLS_PER_RUN;
  const taken = new Set<string>();
  const tools = usable.map(({ def, parameters }, i) => build(def, modelToolName(labelSlug(def.connectionLabel), def.name, taken), parameters, !deferred && i === 0, deferred, files));
  return { tools, defs: usable.map((u) => u.def), deferred };
}

