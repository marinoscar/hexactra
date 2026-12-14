// Agent files: the rules of epic E57 (#1133, "Design rules") pinned mechanically (E57.24, #1158; threat model `docs/security-files.md`).
// Each rule is a function over (file, source) pairs or over the registries, so this spec also proves that every rule FIRES:
//   1. a file action reaches the fabric only through the runner host's file ports (`runner/host/files/`): no other code sends a download,
//      an upload, a page save or a transfer request;
//   2. the file tools are registered once, through `registerRunTools` in `build-context.ts`, and no code calls a file tool's `execute`
//      itself (that would skip `executeTool`: Stop, Pause, the gates, intent recording, the span). The chat's own model has no file tool;
//   3. a file's storage key never leaves the store: only the store, its retention jobs and the run delete name it;
//   4. no export, delivery, run-files or report code reads agent files;
//   5. Hexactra's MCP server lists and deletes files only: two tools, no scope that carries `files:download` or `files:write`, no route
//      that returns bytes or a link, no output field that could carry one;
//   6. no file name, handle, hash, address or byte reaches a span or a metric attribute: the file code's attribute keys are a closed list;
//   7. every worker thread the API starts to parse an untrusted file is held by the memory watch (Node 24 does not bind `resourceLimits`);
//   8. the web and browser toolsets do not import the files toolset (the files toolset's own import rule is its `imports.spec.ts`).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { filesTools } from '@marinoscar/hexactra-files-agent';
import { z } from 'zod';

import { agentFileView } from '../../src/agent-files/agent-files.schemas';
import { CHAT_CONNECTION_TOOLS } from '../../src/chat/chat-connection-tools';
import { MCP_SCOPES } from '../../src/mcp/mcp.scopes';
import { MCP_TOOLS } from '../../src/mcp/mcp.tools';
import { FILE_ACTIONS } from '../../src/runner/host/files-port';
import { connectionTools } from '../../src/runner/host/tools/connections';
import { TOOL_ATTRIBUTES } from '../../src/runner/trace-attributes';

const CONSOLE = join(__dirname, '../../../..');
const SRC = join(CONSOLE, 'apps/api/src');
const posix = (p: string) => p.split(sep).join('/');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(p) && !/\.d\.ts$/.test(p) ? [p] : [];
  });
}
/** Every source file of the API as `[path under src/, source]`. */
const sources = (): [string, string][] => walk(SRC).map((p) => [posix(relative(SRC, p)), readFileSync(p, 'utf8')]);

// --- 1. file actions only through the ports ---

/** The fabric's file actions (E57.10, E57.11, E57.14, E57.15). */
const FILE_ACTION_TYPES = ['downloads_poll', 'download_url', 'download_cancel', 'download_release', 'download_pull', 'upload_file', 'print_pdf', 'save_dialog_accept', 'save_pull'];
const FILE_ACTION = new RegExp(`\\btype\\s*:\\s*['"\`](${FILE_ACTION_TYPES.join('|')})['"\`]`);
const TRANSFER_ROUTE = /['"`][^'"`\n]*\/transfers\b/;
const PORT_HOME = /^runner\/host\/files\//;

export function fabricViolations(rel: string, source: string): string[] {
  if (PORT_HOME.test(rel)) return [];
  const out: string[] = [];
  if (FILE_ACTION.test(source)) out.push(`${rel}: sends a file action to the fabric; only the file ports (runner/host/files/) do, behind executeTool`);
  if (TRANSFER_ROUTE.test(source)) out.push(`${rel}: calls the fabric's transfer routes; only the file ports (runner/host/files/) do`);
  return out;
}

// --- 2. registered once, executed only by the loop ---

/** What the files toolset and the two host tools that store or upload a file are called in code. */
const FILE_TOOL_SYMBOLS = ['filesTools', 'filesList', 'fileInfo', 'fileRead', 'waitForDownload', 'downloadUrl', 'uploadFile', 'fileDelete', 'savePagePdf', 'saveDialogAccept', 'fileGet', 'mailAttachmentToBrowser'];
const EXECUTE = new RegExp(`\\b(${FILE_TOOL_SYMBOLS.join('|')})\\s*(\\??\\.)\\s*execute\\s*\\(`);
const WIRING = 'runner/host/build-context.ts';

export function registrationViolations(rel: string, source: string): string[] {
  const out: string[] = [];
  if (EXECUTE.test(source)) out.push(`${rel}: calls a file tool's execute itself; every call goes through executeTool`);
  if (/\bfilesTools\b/.test(source) && rel !== WIRING) out.push(`${rel}: uses filesTools; they are registered once, through registerRunTools in ${WIRING}`);
  if (rel === WIRING && !(/\bregisterRunTools\b/.test(source) && /tools:\s*filesTools\b/.test(source))) out.push(`${rel}: filesTools must be handed to registerRunTools`);
  if (/^chat\//.test(rel) && /\bbindWebSave\b/.test(source)) out.push(`${rel}: the chat's own model keeps no file (web_fetch save)`);
  return out;
}

// --- 3. the storage key stays in the store ---

/** The files that may name a file's storage key, each with its reason. */
const STORAGE_KEY_FILES = new Set([
  'agent-files/agent-files.service.ts', // the store: writes, reads and deletes the object
  'agent-files/agent-files-retention.jobs.ts', // retention and the orphan sweep delete objects
  'tasks/run-delete.service.ts', // deleting a run deletes its files' objects (#1136)
  'platform/storage/storage-profile-images.ts', // the platform's own storage objects (profile pictures), not agent files
  'platform/db-backup/restore-carry-over.ts', // a comment about the platform's storage_objects table
]);

export function storageKeyViolations(rel: string, source: string): string[] {
  if (STORAGE_KEY_FILES.has(rel)) return [];
  return /\bstorageKey\b|\bstorage_key\b/.test(source) ? [`${rel}: names a storage key; it never leaves the store (no route, tool, step or export holds it)`] : [];
}

// --- 4. exports, deliveries, run files and reports do not read agent files ---

const NO_FILES_HOME = /^(deliveries\/|tasks\/run-files\.service\.ts$|tasks\/run-trace[^/]*\.ts$|tasks\/run-report[^/]*\.ts$|mcp\/run-export\.ts$|platform\/email\/templates\/)/;
const READS_FILES = /\bAgentFilesService\b|\bagentFiles?\b|\bagentFile\.|agent-files\/|\bagent_files\b|\bGivenFilesService\b/;

export function exportViolations(rel: string, source: string): string[] {
  return NO_FILES_HOME.test(rel) && READS_FILES.test(source) ? [`${rel}: reads agent files; no export, delivery, run-files or report code does`] : [];
}

// --- 6. no file name or content in an attribute ---

/** Where the file code lives: the store, the ports, the connection file port, the files toolset. */
const FILE_CODE = /^(apps\/api\/src\/(agent-files\/|runner\/host\/files\/|runner\/host\/files-port\.ts$|runner\/host\/web-save-port\.ts$|connections\/files\/|runner\/host\/tools\/connections\/files\.ts$)|packages\/hexactra-files-agent\/src\/)/;
/** The span attribute keys the file code may set directly (`setAttribute`). */
const FILE_SPAN_KEYS = new Set(['agent_files.source', 'agent_files.size_bucket', 'agent_files.outcome']);
/** The metric labels the file code may use. */
const FILE_METRIC_LABELS = new Set(['source', 'state', 'reason']);
/** An expression that would put a file's text or identity into telemetry. */
const LEAKY = /\b(name|fileName|handle|originDomain|origin|sha256|storageKey|url|path|bytes|text|content)\b/;

export function telemetryViolations(rel: string, source: string): string[] {
  if (!FILE_CODE.test(rel)) return [];
  const out: string[] = [];
  for (const m of source.matchAll(/\.setAttribute\(\s*['"`]([^'"`]+)['"`]\s*,([^)]*)\)/g)) {
    if (!FILE_SPAN_KEYS.has(m[1]!)) out.push(`${rel}: span attribute '${m[1]}' is not one of the file code's closed keys`);
    if (LEAKY.test(m[2]!)) out.push(`${rel}: span attribute '${m[1]}' is set from '${m[2]!.trim()}'`);
  }
  if (/\.setAttributes\(/.test(source)) out.push(`${rel}: setAttributes takes any key; the file code sets its closed keys one by one`);
  for (const m of source.matchAll(/metrics\??\.(?:add|record)\(\s*['"`][^'"`]+['"`]\s*,[^,]+,\s*\{([^}]*)\}/g)) {
    for (const label of m[1]!.split(',').map((x) => x.split(':')[0]!.trim()).filter(Boolean)) if (!FILE_METRIC_LABELS.has(label)) out.push(`${rel}: metric label '${label}' is not one of the file code's closed labels`);
  }
  return out;
}

// --- 7. a parser thread is watched ---

export function workerViolations(rel: string, source: string): string[] {
  return /\bnew\s+Worker\s*\(/.test(source) && !/\bwatchWorkerMemory\s*\(/.test(source) ? [`${rel}: starts a worker thread without the memory watch (Node 24 does not bind resourceLimits)`] : [];
}

describe('agent files: the epic rules (E57.24)', () => {
  const all = sources();

  it('reads the API sources', () => {
    expect(all.length).toBeGreaterThan(300);
  });

  describe('1. a file action reaches the fabric only through the file ports', () => {
    it('holds in every file of src/', () => {
      expect(all.flatMap(([rel, s]) => fabricViolations(rel, s))).toEqual([]);
    });
    it('fires', () => {
      expect(fabricViolations('runner/host/tools/connections/mail.ts', "await browser.act({ type: 'upload_file', target, files }, 60_000);")).toHaveLength(1);
      expect(fabricViolations('chat/chat-turn.service.ts', 'const op = { type: "download_pull", download_id: 3 };')).toHaveLength(1);
      expect(fabricViolations('runner/host/build-context.ts', 'await fabric.request(`POST`, `/v1/sessions/${id}/transfers`, {});')).toHaveLength(1);
      expect(fabricViolations('runner/host/files/download-port.ts', "await act({ type: 'download_pull', download_id: 3 });")).toEqual([]);
      expect(fabricViolations('runner/host/files-port.ts', "export const FILE_ACTIONS = ['download_url', 'upload_file'] as const;")).toEqual([]);
    });
  });

  describe('2. file tools are registered once and run only through executeTool', () => {
    it('holds in every file of src/', () => {
      expect(all.flatMap(([rel, s]) => registrationViolations(rel, s))).toEqual([]);
    });
    it('every file tool is a files-group tool of the files family, with its step action indexed', () => {
      expect(filesTools.length).toBeGreaterThanOrEqual(5);
      for (const t of filesTools) {
        expect([t.name, t.group, t.family]).toEqual([t.name, 'files', 'files']);
        expect(FILE_ACTIONS as readonly string[]).toContain(t.name);
      }
    });
    it('the save tools of #1148 are file tools like the others: neither commit-class nor gated; upload_file is the one commit-class file tool', () => {
      const names = filesTools.map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(['save_page_pdf', 'save_dialog_accept', 'file_read', 'upload_file']));
      for (const n of ['save_page_pdf', 'save_dialog_accept']) {
        const t = filesTools.find((x) => x.name === n)!;
        expect([n, Boolean(t.commits), t.gated ?? null]).toEqual([n, false, null]);
      }
      expect(filesTools.filter((t) => t.commits).map((t) => t.name)).toEqual(['upload_file']);
    });
    it("the chat's own model is offered no file tool (it reads only)", () => {
      const fileTools = new Set([...filesTools.map((t) => t.name), 'file_get', 'mail_attachment_to_browser']);
      expect(CHAT_CONNECTION_TOOLS.map((t) => t.name).filter((n) => fileTools.has(n))).toEqual([]);
      // The two host tools that store or upload a file are connection tools of a run, registered with the others.
      expect(connectionTools.map((t) => t.name)).toEqual(expect.arrayContaining(['file_get', 'mail_attachment_to_browser']));
    });
    it('fires', () => {
      expect(registrationViolations('chat/chat-files.ts', 'const out = await fileRead.execute(ctx, args, {});')).toHaveLength(1);
      expect(registrationViolations('runner/host/x.ts', 'const out = await uploadFile?.execute(ctx, a);')).toHaveLength(1);
      expect(registrationViolations('chat/chat-web-tools.ts', "import { filesTools } from '@marinoscar/hexactra-files-agent';")).toHaveLength(1);
      expect(registrationViolations('chat/chat-web-tools.ts', 'const save = bindWebSave(d, o);')).toHaveLength(1);
      expect(registrationViolations(WIRING, "import { filesTools } from '@marinoscar/hexactra-files-agent';\nconst r = somethingElse(filesTools);")).toHaveLength(1);
      expect(registrationViolations(WIRING, 'const r = registerRunTools({ files: files ? { tools: filesTools, family } : null });')).toEqual([]);
    });
  });

  describe("3. a file's storage key never leaves the store", () => {
    it('holds in every file of src/', () => {
      expect(all.flatMap(([rel, s]) => storageKeyViolations(rel, s))).toEqual([]);
    });
    it('the view every route and tool answers with has no storage key, whatever the row holds', () => {
      const row = { id: '00000000-0000-4000-8000-000000000001', handle: 'file_0123456789', userId: 'u', trialId: null, runId: null, chatId: null, source: 'download', name: 'a.pdf', contentType: 'application/pdf', mismatch: false, size: 3, sha256: null, originDomain: null, state: 'ready', failureCode: null, storageKey: 'agent-files/u/00000000-0000-4000-8000-000000000001', expiresAt: new Date(), createdAt: new Date() };
      const view = JSON.stringify(agentFileView(row as never));
      expect(view).not.toContain('agent-files/');
      expect(view).not.toMatch(/storage|userId|trialId/i);
    });
    it('fires', () => {
      expect(storageKeyViolations('agent-files/agent-files.controller.ts', 'return { ...view, storageKey: row.storageKey };')).toHaveLength(1);
      expect(storageKeyViolations('mcp/mcp.tools.ts', 'storage_key: f.storage_key')).toHaveLength(1);
      expect(storageKeyViolations('agent-files/agent-files.service.ts', 'await this.objects.delete(row.storageKey);')).toEqual([]);
    });
  });

  describe('4. no export, delivery, run-files or report code reads agent files', () => {
    it('holds, and the places it looks exist', () => {
      const looked = all.filter(([rel]) => NO_FILES_HOME.test(rel)).map(([rel]) => rel);
      expect(looked).toEqual(expect.arrayContaining(['tasks/run-files.service.ts', 'mcp/run-export.ts', 'tasks/run-trace.service.ts']));
      expect(looked.some((r) => r.startsWith('deliveries/'))).toBe(true);
      expect(all.flatMap(([rel, s]) => exportViolations(rel, s))).toEqual([]);
    });
    it('fires', () => {
      expect(exportViolations('deliveries/deliveries.service.ts', "import { AgentFilesService } from '../agent-files/agent-files.service';")).toHaveLength(1);
      expect(exportViolations('tasks/run-files.service.ts', 'const f = await this.prisma.agentFile.findMany({});')).toHaveLength(1);
      expect(exportViolations('tasks/run-trace.view.ts', 'const steps = run.steps;')).toEqual([]);
      expect(exportViolations('runner/host/files/store-port.ts', "import { AgentFilesService } from '../../../agent-files/agent-files.service';")).toEqual([]);
    });
  });

  describe("5. Hexactra's MCP server lists and deletes files, nothing more", () => {
    it('two tools under files:manage, and no other tool names a file of the store', () => {
      expect(MCP_TOOLS.filter((t) => t.scope === 'files:manage').map((t) => t.name)).toEqual(['files_list', 'files_delete']);
      expect(MCP_TOOLS.filter((t) => /^files?_/.test(t.name)).map((t) => t.name)).toEqual(['files_list', 'files_delete']);
    });
    it('no scope carries files:download or files:write', () => {
      for (const s of MCP_SCOPES) expect([s.id, s.permissions.filter((p) => p === 'files:download' || p === 'files:write')]).toEqual([s.id, []]);
      expect(MCP_SCOPES.find((s) => s.id === 'files:manage')!.permissions).toEqual(['files:read', 'files:delete']);
    });
    it("the file tools' outputs have no field that could carry bytes, a hash, a link or a key", () => {
      for (const t of MCP_TOOLS.filter((x) => x.scope === 'files:manage')) {
        const props = JSON.stringify(z.toJSONSchema(t.output!, { io: 'output' }));
        expect([t.name, props.match(/"(url|link|href|content|bytes|data|text|sha256|hash|storage_key|storageKey|path|token)":/g)]).toEqual([t.name, null]);
      }
    });
    it('no MCP code calls a files route that returns bytes or a link, or adds a file', () => {
      const mcp = all.filter(([rel]) => rel.startsWith('mcp/'));
      expect(mcp.length).toBeGreaterThan(5);
      expect(mcp.flatMap(([rel, s]) => mcpRouteViolations(rel, s))).toEqual([]);
      expect(mcpRouteViolations('mcp/mcp.tools.ts', "await ctx.api('POST', `/files/${id}/link`);")).toHaveLength(1);
      expect(mcpRouteViolations('mcp/mcp.tools.ts', "await ctx.api('GET', '/files/content/' + token);")).toHaveLength(1);
      expect(mcpRouteViolations('mcp/mcp.tools.ts', "await ctx.api('POST', '/files', body);")).toHaveLength(1);
      expect(mcpRouteViolations('mcp/mcp.tools.ts', "await ctx.api('GET', `/files?${q}`);\nawait ctx.api('DELETE', `/files/${id}`);")).toEqual([]);
    });
  });

  describe('6. no file name, handle, hash, address or byte in a span or a metric', () => {
    const pkg = join(CONSOLE, 'packages/hexactra-files-agent/src');
    const fileCode = [...walk(SRC), ...walk(pkg)].map((p) => [posix(relative(CONSOLE, p)), readFileSync(p, 'utf8')] as [string, string]).filter(([rel]) => FILE_CODE.test(rel));
    it('holds in the file code', () => {
      expect(fileCode.length).toBeGreaterThan(20);
      expect(fileCode.flatMap(([rel, s]) => telemetryViolations(rel, s))).toEqual([]);
    });
    it("a tool's own attributes are the closed, content-free list", () => {
      const files = TOOL_ATTRIBUTES.filter((a) => a.startsWith('hexactra.files.'));
      expect(files).toEqual(['hexactra.files.outcome', 'hexactra.files.count', 'hexactra.files.size_bucket']);
      for (const a of TOOL_ATTRIBUTES) expect(a).not.toMatch(/name|handle|path|url|hash|sha/);
    });
    it('fires', () => {
      const rel = 'apps/api/src/agent-files/agent-files.service.ts';
      expect(telemetryViolations(rel, "span.setAttribute('agent_files.name', row.name);")).toHaveLength(2);
      expect(telemetryViolations(rel, "span.setAttribute('agent_files.outcome', row.originDomain);")).toHaveLength(1);
      expect(telemetryViolations(rel, 'span.setAttributes({ a: 1 });')).toHaveLength(1);
      expect(telemetryViolations(rel, "this.metrics?.add('agentFilesBytes', bytes, { source, name });")).toHaveLength(1);
      expect(telemetryViolations(rel, "span.setAttribute('agent_files.size_bucket', sizeBucket(size));\nthis.metrics?.add('agentFilesCount', 1, { state: 'ready' });")).toEqual([]);
      expect(telemetryViolations('apps/api/src/memories/memories.service.ts', "span.setAttribute('memory.label', memory.name);")).toEqual([]);
    });
  });

  describe('7. a thread that parses an untrusted file is held by the memory watch', () => {
    it('holds in every file of src/, and both parser threads are found', () => {
      const starters = all.filter(([, s]) => /\bnew\s+Worker\s*\(/.test(s)).map(([rel]) => rel);
      expect(starters).toEqual(expect.arrayContaining(['agent-files/extract/worker-host.ts', 'web-search/fetch/extract.ts']));
      expect(all.flatMap(([rel, s]) => workerViolations(rel, s))).toEqual([]);
    });
    it('fires', () => {
      expect(workerViolations('web-search/fetch/extract.ts', 'const w = new Worker(SRC, { resourceLimits: { maxOldGenerationSizeMb: 256 } });')).toHaveLength(1);
      expect(workerViolations('web-search/fetch/extract.ts', 'const w = new Worker(SRC);\nconst stop = watchWorkerMemory(w, limits, end);')).toEqual([]);
    });
  });

  describe('8. the web and browser toolsets do not import the files toolset', () => {
    it('holds in their sources', () => {
      for (const p of ['hexactra-web-agent', 'hexactra-browser-agent', 'hexactra-agent']) {
        const files = walk(join(CONSOLE, 'packages', p, 'src'));
        expect(files.length).toBeGreaterThan(5);
        expect(files.filter((f) => /hexactra-files-agent/.test(readFileSync(f, 'utf8'))).map((f) => posix(relative(CONSOLE, f)))).toEqual([]);
      }
    });
  });
});

/** Rule 5's route half: the MCP code may call only the listing, the usage, one file's metadata and the delete. */
export function mcpRouteViolations(rel: string, source: string): string[] {
  const out: string[] = [];
  if (/['"`]\/files\/[^'"`\n]*\/link\b/.test(source)) out.push(`${rel}: asks for a file's download link`);
  if (/['"`]\/files\/content\b/.test(source)) out.push(`${rel}: reads a file's bytes`);
  if (/['"`]POST['"`]\s*,\s*['"`]\/files['"`?]/.test(source)) out.push(`${rel}: adds a file`);
  return out;
}
