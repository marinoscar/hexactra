// @hexactra/console-sdk: the Hexactra Console REST API, typed from its
// OpenAPI document (openapi.json → src/schema.d.ts, `npm run generate`).
//
//   const hx = createConsoleClient({ baseUrl: 'https://console.example.test', token: process.env.HEXACTRA_TOKEN! });
//   const task = await hx.data(hx.api.POST('/api/tasks', { body: { name: 'Fares', goal: 'Find a fare' } }));
//
// `api` is an openapi-fetch client: every path, parameter, body and response
// is checked against the spec. `data()` unwraps the console's `{ data }`
// envelope and turns an error response into a `ConsoleApiError`.
import createClient, { type Client } from 'openapi-fetch';

import type { components, paths } from './schema.js';

export type { components, paths } from './schema.js';
/** A schema of the document, by name: `Schema<'TaskResponseDto'>`. */
export type Schema<K extends keyof components['schemas']> = components['schemas'][K];

/** The spec of an agent policy: models and tiers, budgets, stall detection, context (the `spec` of a policy). */
export type AgentPolicySpec = Schema<'AgentPolicyResponseDto'>['spec'];
/** An agent policy as the API returns it. */
export type AgentPolicy = Schema<'AgentPolicyResponseDto'>;
/** What a task sends when a run ends (`GET /api/tasks/{id}/deliveries`, E39.6): an email with the PDF report, a signed webhook, a spreadsheet row, files in a folder. */
export type TaskDelivery = Schema<'DeliveryResponseDto'>;
/** What was sent for one run (`GET /api/runs/{id}/deliveries`): status, attempts and a closed reason; never content. */
export type RunDelivery = Schema<'RunDeliveryResponseDto'>;
/** A page of tasks: what `GET /api/tasks?envelope=1` returns in `data` (the document types that route as the plain array). */
export type TaskPage = Schema<'TaskPageResponseDto'>;
/** A task with its `summary` (`include=summary`; also what creating a task returns). */
export type TaskWithSummary = Schema<'TaskWithSummaryResponseDto'>;
/** A task's run statistics (`GET /api/tasks/{id}/stats`). */
export type TaskStats = Schema<'TaskStatsResponseDto'>;
/** What a task's finished runs returned (`GET /api/tasks/{id}/outputs`): the columns, the runs newest first with their values by key, and the next cursor. */
export type TaskOutputsPage = Schema<'TaskOutputsPageResponseDto'>;
/** A page of runs: what `GET /api/runs?envelope=1` returns in `data`. */
export type RunPage = Schema<'RunPageResponseDto'>;
/** Which runs: the filter of `GET /api/runs`, `GET /api/runs/counts` and a delete by filter. */
export type RunFilter = NonNullable<Schema<'DeleteRunsDto'>['filter']>;
/** What deleting runs answers: the runs deleted now, or (more than 500 matches) the queue job that deletes them. */
export type RunsDeleted = Schema<'RunsDeletedResponseDto'> | Schema<'RunsDeleteQueuedResponseDto'>;
/** What a schedule means and when it fires next, or why it would be refused (`POST /api/schedules/preview`). */
export type SchedulePreview = Schema<'SchedulePreviewResponseDto'>;
/** The portable file `policies.export` returns and `policies.import` takes. */
export type AgentPolicyFile = Schema<'PolicyFileDto'>;
/** A run trace file (`hexactra.run-trace`, formatVersion 1): what `runs.export` returns. Its JSON Schema is `run-trace.schema.json` in this package. */
export type RunTrace = Schema<'RunTraceDto'>;
/** What to do on a name clash when importing. */
export type PolicyConflictMode = 'rename' | 'skip' | 'replace';

export interface ConsoleClientOptions {
  /** The console's origin, e.g. `https://console.example.test` (the API is at `/api`). */
  baseUrl: string;
  /** A personal access token (`pat_…`) or an access token. Never logged by the SDK. */
  token: string;
  /** A fetch implementation (default: the global one). */
  fetch?: typeof fetch;
}

/** An error response of the console: `statusCode`, `code` (stable) and `message` (prose). */
export class ConsoleApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ConsoleApiError';
  }
}

type Result<T> = Promise<{ data?: T; error?: unknown; response: Response }>;

export interface ConsoleClient {
  /** The typed client over every route of the document. */
  api: Client<paths>;
  /** Awaits a call, unwraps `{ data }`, throws `ConsoleApiError` on an error status. */
  data<T>(call: Result<T>): Promise<T extends { data: infer D } ? D : T>;
  /** Agent policies: the budgets and model tiers a run follows (`/api/agent-policies`). */
  policies: PoliciesClient;
  /** Tasks, with the `policyId` option. */
  tasks: TasksClient;
  /** Runs: start one, read a page, delete finished ones. */
  runs: RunsClient;
  /** Schedules: check an expression before saving it. */
  schedules: SchedulesClient;
  /** Proposals for better task goals (E52.8): read and dismiss. Applying one is the task form's Save, in the console. */
  taskImprovements: TaskImprovementsClient;
  /** Agent files (E57.4): the files your agent holds. List, read, upload, download and delete; they are temporary. */
  files: FilesClient;
  /** The decision model's settings (E62.15, experimental): yours, and the deployment's for administrators. */
  decisionModel: DecisionModelClient;
}

/** Your decision model settings (`GET|PUT /api/me/decision-model`). */
export type DecisionModelSettings = Schema<'DecisionModelMeResponseDto'>;
/** The deployment's decision model settings (`GET|PUT /api/admin/decision-model`): never a key, only whether one is set. */
export type DecisionModelAdminSettings = Schema<'DecisionModelAdminResponseDto'>;
/** A Test of the decision backend: pass or fail, a closed code and the latency. */
export type DecisionModelTest = Schema<'DecisionModelTestResponseDto'>;
/** A task's decision model settings (`GET|PUT /api/tasks/{id}/decision-model`, E62.8): Safe to run twice, and what its next run takes from its policy (E62.16). */
export type TaskAgentMode = Schema<'TaskAgentModeResponseDto'>;
/** Your agent mode for a policy (`GET|PUT /api/agent-policies/{id}/decision-model`, E62.16): your setting and what a run under it takes. */
export type PolicyAgentMode = Schema<'PolicyAgentModeResponseDto'>;
/** A run's agent mode (E62.8): today's agent, the decision model, or the two compared. */
export type AgentMode = 'standard' | 'decision_model' | 'compare';
/** A comparison of the two agent modes on a task (E62.12): its two runs (ids, modes, statuses) and its status. */
export type Comparison = Schema<'ComparisonResponseDto'>;
/** A comparison's report (E62.13): both runs side by side, who decided each step, and the two timelines. */
export type ComparisonReport = Schema<'ComparisonReportResponseDto'>;
/** A task's runs per agent mode (E62.13): each measure per mode, read as better, worse, same or within noise. */
export type TaskModes = Schema<'TaskModesResponseDto'>;

export interface DecisionModelClient {
  /** Your switch and default way of running. */
  get(): Promise<DecisionModelSettings>;
  /** Change them; the fields not given keep their value. 409 `DECISION_MODEL_OFF` while the administrator's switch is off. */
  set(body: Schema<'PutDecisionModelMeDto'>): Promise<DecisionModelSettings>;
  /** The deployment's switch, backend, model and key status (`system_settings:read`). */
  admin(): Promise<DecisionModelAdminSettings>;
  /** Change the deployment's settings (`system_settings:write`); turning it on needs a key (409 `DECISION_MODEL_NO_KEY`). */
  setAdmin(body: Schema<'PutDecisionModelAdminDto'>): Promise<DecisionModelAdminSettings>;
  /** One synthetic question to the backend (the saved one, or the one given). */
  test(body?: Schema<'DecisionModelTestBodyDto'>): Promise<DecisionModelTest>;
  /**
   * Your agent mode for a policy (E62.16): `builtin:<key>` or the id of one of your policies. A run's mode is its own `agentMode`, else
   * the setting of the policy it runs under, else your default. 409 `DECISION_MODEL_OFF` while the administrator's switch or yours is off.
   */
  policy(policyId: string): Promise<PolicyAgentMode>;
  /** Set your agent mode for a policy (`default`, `decision_model`, `standard`, `compare`); built-ins included, and the policy itself is unchanged. */
  setPolicy(policyId: string, body: Schema<'PutPolicyAgentModeDto'>): Promise<PolicyAgentMode>;
  /** A task's settings (E62.8): Safe to run twice, and what its next run takes from its policy. 409 `DECISION_MODEL_OFF` while a switch is off. */
  task(taskId: string): Promise<TaskAgentMode>;
  /** Set a task's Safe to run twice flag. A task has no agent mode of its own (E62.16): set its policy's with {@link setPolicy}. */
  setTask(taskId: string, body: Schema<'PutTaskAgentModeDto'>): Promise<TaskAgentMode>;
  /**
   * Compare now (E62.12): the task runs twice, back to back, once in each mode, with the same values, node and profile; the second run is
   * queued until the first ends. 409 `COMPARE_NOT_SAFE` unless the task's Safe to run twice is on, 409 `COMPARISON_LIVE` while one runs.
   * In the second run every send, payment, upload or account write asks you, and no saved approval covers it.
   */
  compare(taskId: string, options?: Schema<'CompareNowDto'>): Promise<Comparison>;
  /** A comparison: `first_running` means the second run is queued. */
  comparison(comparisonId: string): Promise<Comparison>;
  /** A task's comparisons, newest first (paired and alternate). */
  comparisons(taskId: string): Promise<Comparison[]>;
  /** Stop a comparison: its live run is cancelled and no run of it starts any more. */
  stopComparison(comparisonId: string): Promise<Comparison>;
  /**
   * A comparison's report (E62.13): outcome, time, model calls, tokens and cost (the decision model's an estimate), steps and who decided
   * each (`llm`, `decision_model`, `procedure`), hand-backs, stalls, questions, findings and the two timelines. Computed from the run rows.
   */
  comparisonReport(comparisonId: string): Promise<ComparisonReport>;
  /** A task's runs per mode (E62.13): each measure per mode over its newest finished runs (`last`, 2 to 200, default 50). */
  modes(taskId: string, options?: { last?: number }): Promise<TaskModes>;
}

/** A file your agent holds (`GET /api/files`): metadata only. `name` is text a web page may have chosen: show it as text. */
export type AgentFile = Schema<'AgentFileResponseDto'>;
/** A page of files: `items` newest first, and `nextCursor` (null at the end). */
export type AgentFilePage = Schema<'FilePageResponseDto'>;
/** How much file storage you use, and the limits (`GET /api/files/usage`). */
export type AgentFileUsage = Schema<'FileUsageResponseDto'>;
/** A short-lived download link (`POST /api/files/{id}/link`): `url` is a path on the console, valid until `expiresAt`. */
export type AgentFileLink = Schema<'FileLinkResponseDto'>;
/** The filter of `files.list`. */
export type AgentFileQuery = NonNullable<paths['/api/files']['get']['parameters']['query']>;
/** What `files.upload` takes: a `Blob` or `File` (browsers and Node), bytes, or a stream of bytes (Node; sent as it is read). */
export type AgentFileBody = Blob | Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

export interface FilesClient {
  /** One page of your stored files, newest first. Filter with `runId` and `source`; pass `nextCursor` back as `cursor`. Needs `files:read`. */
  list(query?: AgentFileQuery): Promise<AgentFilePage>;
  /** One file's details, by id or handle (`file_…`). 404 `FILE_NOT_FOUND`; 410 `FILE_EXPIRED` once it is past its expiry. */
  get(id: string): Promise<AgentFile>;
  /**
   * Give your agent a file of your own (`source: owner`). A stream is sent as it is read, never held whole; `name` is the file's name
   * (a `File` brings its own). 413 `FILE_TOO_LARGE` over the largest file allowed (500 MB by default); 409 `QUOTA_EXCEEDED` with no
   * room left. Needs `files:write`. Example: `src/examples/files.ts`.
   */
  upload(body: AgentFileBody, options?: { name?: string }): Promise<AgentFile>;
  /**
   * A file's bytes as a stream, with its details: asks for a link (valid 15 minutes) and opens it. Read `stream` to its end or cancel
   * it. Needs `files:download`.
   */
  download(id: string): Promise<{ file: AgentFile; stream: ReadableStream<Uint8Array> }>;
  /** A link to the bytes, for a browser or another program: no token is sent to it. Needs `files:download`. */
  link(id: string): Promise<AgentFileLink>;
  /** Delete a file now. Needs `files:delete`. */
  delete(id: string): Promise<void>;
  /** Your files and bytes, your quota, the largest file allowed and how many hours a file is kept. `enabled: false` while agent files are switched off. */
  usage(): Promise<AgentFileUsage>;
}

/** A policy reference: an own policy's UUID, or `builtin:economy|balanced|thorough|unlimited`. */
export type PolicyRef = string;

export interface PoliciesClient {
  /** The built-in policies and your own. `{ enabled: true }` lists only those that are on (what the pickers offer, #1453). */
  list(options?: { enabled?: boolean }): Promise<AgentPolicy[]>;
  get(id: PolicyRef): Promise<AgentPolicy>;
  create(input: { name: string; description?: string | null; spec: AgentPolicySpec }): Promise<AgentPolicy>;
  /** Pass `version` (the policy's `version`) to be refused with 412 `POLICY_VERSION_CONFLICT` when it moved meanwhile. */
  update(id: PolicyRef, spec: AgentPolicySpec, version?: number, fields?: { name?: string; description?: string | null }): Promise<AgentPolicy>;
  /** `null` goes back to `builtin:balanced`. */
  setDefault(id: PolicyRef | null): Promise<{ policyId: string; explicit: boolean }>;
  /**
   * Turn a policy on or off for the pickers (#1453). One that is off still runs
   * where it is named; your default cannot be turned off (409 `POLICY_IS_DEFAULT`).
   */
  setEnabled(id: PolicyRef, enabled: boolean): Promise<AgentPolicy>;
  /** The portable file of the chosen policies (default: the built-ins and all of your own). */
  export(options?: { ids?: PolicyRef[]; includePins?: boolean }): Promise<AgentPolicyFile>;
  import(file: AgentPolicyFile | Record<string, unknown>, options?: { onConflict?: PolicyConflictMode }): Promise<Schema<'ImportPoliciesResponseDto'>>;
}

export interface TasksClient {
  /** `schedules` (at most 10) creates the task with its schedules in one transaction; one invalid schedule creates nothing. */
  create(body: Schema<'CreateTaskDto'>): Promise<TaskWithSummary>;
  update(id: string, body: Schema<'UpdateTaskDto'>): Promise<Schema<'TaskResponseDto'>>;
  /**
   * Run a task now; `policyId` runs it under another policy for this run only, `agentMode` (E62.8, experimental) in another agent mode
   * (400 `AGENT_MODE_UNAVAILABLE` while the decision model is off for you).
   */
  run(id: string, options?: { policyId?: PolicyRef; agentMode?: AgentMode }): Promise<Schema<'RunResponseDto'>>;
  /**
   * What the task's finished runs returned (E39.5): `columns` are the task's outputs, `items` the runs newest first with their `values`
   * by key (a sensitive value reads `[hidden]`). Pass `nextCursor` back as `cursor`; `null` is the end. 404 for a task that is not yours.
   */
  outputs(id: string, query?: { limit?: number; cursor?: string }): Promise<TaskOutputsPage>;
  /** What the task sends when a run ends, in the order it is sent (E39.6). Recipients and destinations are fixed here, by you: nothing in a run can change one. */
  deliveries(id: string): Promise<TaskDelivery[]>;
  /** Send a clearly marked TEST with sample values to one delivery's destination. A failure answers `ok: false` with a `code`; no run is read. */
  testDelivery(id: string, deliveryId: string): Promise<Schema<'DeliveryTestResponseDto'>>;
  /** Pause every schedule of the task ("disable" it): it still runs when started by hand, the API or MCP. 409 `NO_SCHEDULES` without one. */
  pauseSchedules(id: string): Promise<Schema<'TaskSchedulesChangedResponseDto'>>;
  /** Resume every schedule of the task; `skipped` lists the schedules that could not be resumed. */
  resumeSchedules(id: string): Promise<Schema<'TaskSchedulesChangedResponseDto'>>;
  /**
   * How consistent the task's runs are (E52.7): the spread of steps, model calls, working time and cost over its newest finished runs
   * (`last`: 3 to 50, default 20; `since`: an ISO time), the success rate and a label. Needs `tasks:read` and `runs:read`.
   */
  consistency(id: string, query?: { last?: number; since?: string }): Promise<Schema<'TaskConsistencyResponseDto'>>;
  /**
   * Ask for a proposal of a better goal (E52.8): an AI reads the task's recent finished runs (or `runIds`, 1 to 10) and proposes a goal,
   * each change cited to steps. It never changes the task: the owner applies a proposal by saving the task form. 409 while one is being
   * made; 429 above 20 a day. Needs `tasks:write`.
   */
  improve(id: string, options?: { runIds?: string[] }): Promise<{ id: string; status: 'queued' }>;
  /** The task's proposals, newest first, without their changes. */
  improvements(id: string): Promise<TaskImprovement[]>;
}

/** A proposal for a better goal (E52.8). `changes` and `siteFacts` are present when read one by one. */
export type TaskImprovement = Schema<'ImprovementResponseDto'>;

export interface TaskImprovementsClient {
  /** One proposal, with its summary, goal, changes and their evidence, and site facts. */
  get(id: string): Promise<TaskImprovement>;
  /** Set a `ready` proposal aside. */
  dismiss(id: string): Promise<TaskImprovement>;
}

export interface RunsClient {
  /** Run an ad-hoc goal; `policyId` picks the agent policy (default: yours), `agentMode` the agent mode (E62.8, experimental). */
  start(body: { goal: string; profile?: string; hostId?: string | null; hostFallback?: boolean; policyId?: PolicyRef; agentMode?: AgentMode }): Promise<Schema<'RunResponseDto'>>;
  /** One page of runs, newest first (`envelope=1`): pass `nextCursor` back as `cursor`; `null` is the end. */
  list(query?: RunFilter & { cursor?: string; limit?: number; order?: 'desc' | 'asc' }): Promise<RunPage>;
  /** Delete one finished run, permanently. 409 `RUN_LIVE` for a queued, running, waiting or paused run: cancel it first. Needs `runs:delete`. */
  delete(id: string): Promise<void>;
  /**
   * Delete many finished runs, permanently: `{ ids }` (1 to 500), or `{ filter, expectedCount }` for every finished run a
   * filter matches. More than 500 matches answer with a `jobId`: a queue job deletes them. Needs `runs:delete`.
   */
  deleteMany(body: { ids: string[] } | { filter: RunFilter; expectedCount?: number }): Promise<RunsDeleted>;
  /**
   * One run as a masked trace file (`GET /api/runs/{id}/export`): the run, its policy, budget, steps with their questions
   * and answers, the trace screenshots (base64; `screenshots: 'none'` leaves them out) and its chat. Needs `runs:read`.
   * 413 `EXPORT_TOO_LARGE` over 50 MB with screenshots; 429 `EXPORT_RATE_LIMITED` past 10 a minute.
   */
  export(id: string, options?: { screenshots?: 'embed' | 'none' }): Promise<RunTrace>;
  /** What was sent for the run (E39.6): one entry per delivery with its status, attempts and a closed `errorCode`. */
  deliveries(id: string): Promise<RunDelivery[]>;
  /** Retry a delivery that failed (or is stuck): it gets a fresh set of attempts. 409 `DELIVERY_NOT_RETRYABLE` otherwise. */
  retryDelivery(id: string, runDeliveryId: string): Promise<RunDelivery>;
  /**
   * What happened in a run (E52.6): findings computed from its steps with no model (loops, selectors that matched nothing, repeated
   * clicks, reads per action, a slow start, waiting for the owner, budget pressure, failures, unknown outcomes). Needs `runs:read`.
   */
  diagnostics(id: string): Promise<Schema<'RunDiagnosticsResponseDto'>>;
  /**
   * How your runs behaved as a population (E53.1): counts per status, the success rate, cost per successful run, and the distribution
   * (n, sum, mean, min, p50, p90, max) of working time, wall time, steps, model calls, tokens and cost over the finished runs, overall
   * and per `groupBy`. Takes the runs list's filters. Needs `runs:read`. Example: `src/examples/run-stats.ts`.
   */
  stats(query?: RunStatsQuery): Promise<Schema<'RunStatsResponseDto'>>;
  /**
   * The same statistics over every user's runs (E53.2), aggregates only, plus `groupBy: 'user'`; no goal search. Needs
   * `run_stats:read_all` (organization administrators by default).
   */
  statsAll(query?: AdminRunStatsQuery): Promise<Schema<'RunStatsResponseDto'>>;
  /**
   * Start the run dataset (E53.3): your runs as one masked file for analysis (tables `runs`, `findings` and, with
   * `includeSteps`, `steps`), made by a queue job of the exports slice. Poll `datasetStatus(id)` until `ready`, then fetch
   * `download.url` (a short-lived signed link; send no token to it). Needs `runs:read`. Example: `src/examples/run-dataset.ts`.
   */
  dataset(request?: RunDatasetRequest, options?: { format?: 'json' | 'csv' | 'xlsx' }): Promise<Schema<'ExportResponseDto'>>;
  /** Where a dataset export is: `pending`, `running`, `ready` (with `download`), `expired` or `failed`. */
  datasetStatus(id: string): Promise<Schema<'ExportResponseDto'>>;
}

/** The request of `runs.dataset` (docs/runs.md, "Exporting runs as a dataset"). Days are cut in your time zone; `to` is inclusive. */
export interface RunDatasetRequest {
  from?: string;
  to?: string;
  status?: 'finished' | 'succeeded' | 'failed' | 'cancelled' | 'all';
  taskId?: string;
  stopReason?: string;
  trigger?: string;
  includeSteps?: boolean;
}

/** The query of `runs.statsAll`. */
export type AdminRunStatsQuery = NonNullable<paths['/api/admin/runs/stats']['get']['parameters']['query']>;

/** The query of `runs.stats`: the runs list's filters, `groupBy` and `tz`. */
export type RunStatsQuery = NonNullable<paths['/api/runs/stats']['get']['parameters']['query']>;

export interface SchedulesClient {
  /** Always resolves: `{ valid: true, description, next, … }` or `{ valid: false, code, message }`. Saves nothing. */
  preview(body: { cron: string; timezone?: string; count?: number }): Promise<SchedulePreview>;
}

/** One multipart file part around a stream of bytes, as a stream: nothing is held but the chunk in hand. */
function multipartStream(body: Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, name: string, boundary: string): ReadableStream<Uint8Array> {
  const text = new TextEncoder();
  // The name travels in a quoted header value: no quote, backslash or line break in it. The console sanitises it again.
  const safe = name.replace(/["\\\r\n]/g, '_');
  const head = text.encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safe}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = text.encode(`\r\n--${boundary}--\r\n`);
  async function* parts(): AsyncGenerator<Uint8Array> {
    yield head;
    if (body instanceof Uint8Array) yield body;
    else if (Symbol.asyncIterator in body) yield* body as AsyncIterable<Uint8Array>;
    else {
      const reader = (body as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        yield value;
      }
    }
    yield tail;
  }
  const source = parts();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await source.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await source.return(undefined);
    },
  });
}

export function createConsoleClient(options: ConsoleClientOptions): ConsoleClient {
  const api = createClient<paths>({
    baseUrl: options.baseUrl.replace(/\/+$/, ''),
    headers: { authorization: `Bearer ${options.token}` },
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  async function data<T>(call: Result<T>): Promise<T extends { data: infer D } ? D : T> {
    const { data, error, response } = await call;
    if (!response.ok) {
      const e = (error ?? {}) as { code?: string; message?: string; details?: unknown };
      throw new ConsoleApiError(response.status, e.code, e.message ?? `HTTP ${response.status}`, e.details);
    }
    const body = data as { data?: unknown } | undefined;
    return (body && typeof body === 'object' && 'data' in body ? body.data : body) as never;
  }
  // The helpers are thin: each is one typed call of `api`, so they cannot drift from the document.
  const policies: PoliciesClient = {
    list: (o) =>
      data(api.GET('/api/agent-policies', o?.enabled === undefined ? {} : { params: { query: { enabled: o.enabled ? 'true' : 'false' } } })) as Promise<AgentPolicy[]>,
    get: (id) => data(api.GET('/api/agent-policies/{id}', { params: { path: { id } } })) as Promise<AgentPolicy>,
    create: (input) => data(api.POST('/api/agent-policies', { body: input })) as Promise<AgentPolicy>,
    update: (id, spec, version, fields) =>
      data(
        api.PATCH('/api/agent-policies/{id}', {
          params: { path: { id } },
          ...(version !== undefined ? { headers: { 'if-match': String(version) } } : {}),
          body: { ...fields, spec },
        } as never),
      ) as Promise<AgentPolicy>,
    setDefault: (id) => data(api.PUT('/api/agent-policies/default', { body: { policyId: id } })) as Promise<{ policyId: string; explicit: boolean }>,
    setEnabled: (id, enabled) => data(api.PUT('/api/agent-policies/{id}/enabled', { params: { path: { id } }, body: { enabled } })) as Promise<AgentPolicy>,
    export: (o) =>
      data(
        api.GET('/api/agent-policies/export', {
          params: { query: { ids: o?.ids?.length ? o.ids.join(',') : 'all', includePins: o?.includePins === false ? 'false' : 'true' } },
        } as never),
      ) as Promise<AgentPolicyFile>,
    import: (file, o) => data(api.POST('/api/agent-policies/import', { body: { file: file as Record<string, unknown>, onConflict: o?.onConflict ?? 'rename' } })) as never,
  };
  const tasks: TasksClient = {
    create: (body) => data(api.POST('/api/tasks', { body })) as never,
    update: (id, body) => data(api.PATCH('/api/tasks/{id}', { params: { path: { id } }, body })) as never,
    run: (id, o) => data(api.POST('/api/tasks/{id}/runs', { params: { path: { id } }, body: { ...(o?.policyId ? { policyId: o.policyId } : {}), ...(o?.agentMode ? { agentMode: o.agentMode } : {}) } } as never)) as never,
    outputs: (id, query) => data(api.GET('/api/tasks/{id}/outputs', { params: { path: { id }, query: { ...query } } } as never)) as never,
    deliveries: (id) => data(api.GET('/api/tasks/{id}/deliveries', { params: { path: { id } } })) as never,
    testDelivery: (id, deliveryId) => data(api.POST('/api/tasks/{id}/deliveries/{deliveryId}/test', { params: { path: { id, deliveryId } } })) as never,
    pauseSchedules: (id) => data(api.POST('/api/tasks/{id}/schedules/pause', { params: { path: { id } } })) as never,
    resumeSchedules: (id) => data(api.POST('/api/tasks/{id}/schedules/resume', { params: { path: { id } } })) as never,
    consistency: (id, query) => data(api.GET('/api/tasks/{id}/consistency', { params: { path: { id }, query: { ...query } } } as never)) as never,
    improve: (id, o) => data(api.POST('/api/tasks/{id}/improvements', { params: { path: { id } }, body: o?.runIds?.length ? { runIds: o.runIds } : {} } as never)) as never,
    improvements: async (id) => ((await data(api.GET('/api/tasks/{id}/improvements', { params: { path: { id } } }))) as { items: TaskImprovement[] }).items,
  };
  const runs: RunsClient = {
    start: (body) => data(api.POST('/api/runs', { body } as never)) as never,
    // The document types this route as the plain array; with `envelope` it answers a page.
    list: (query) => data(api.GET('/api/runs', { params: { query: { ...query, envelope: '1' } } } as never)) as never,
    delete: async (id) => {
      await data(api.DELETE('/api/runs/{id}', { params: { path: { id } } }));
    },
    deleteMany: (body) => data(api.POST('/api/runs/delete', { body })) as never,
    // The file is not wrapped in `{ data }`: `data()` passes it through as it is.
    export: (id, o) => data(api.GET('/api/runs/{id}/export', { params: { path: { id }, query: { format: 'json', screenshots: o?.screenshots ?? 'embed' } } } as never)) as Promise<RunTrace>,
    deliveries: (id) => data(api.GET('/api/runs/{id}/deliveries', { params: { path: { id } } })) as never,
    retryDelivery: (id, runDeliveryId) => data(api.POST('/api/runs/{id}/deliveries/{runDeliveryId}/retry', { params: { path: { id, runDeliveryId } } })) as never,
    diagnostics: (id) => data(api.GET('/api/runs/{id}/diagnostics', { params: { path: { id } } })) as never,
    stats: (query) => data(api.GET('/api/runs/stats', { params: { query: { ...query } } } as never)) as never,
    statsAll: (query) => data(api.GET('/api/admin/runs/stats', { params: { query: { ...query } } } as never)) as never,
    dataset: (request, o) => data(api.POST('/api/exports', { body: { source: 'run-dataset', format: o?.format ?? 'json', request: { ...request } } } as never)) as never,
    datasetStatus: (id) => data(api.GET('/api/exports/{id}', { params: { path: { id } } } as never)) as never,
  };
  const taskImprovements: TaskImprovementsClient = {
    get: (id) => data(api.GET('/api/task-improvements/{id}', { params: { path: { id } } })) as never,
    dismiss: (id) => data(api.POST('/api/task-improvements/{id}/dismiss', { params: { path: { id } } })) as never,
  };
  const decisionModel: DecisionModelClient = {
    get: () => data(api.GET('/api/me/decision-model')) as never,
    set: (body) => data(api.PUT('/api/me/decision-model', { body })) as never,
    admin: () => data(api.GET('/api/admin/decision-model')) as never,
    setAdmin: (body) => data(api.PUT('/api/admin/decision-model', { body })) as never,
    test: (body) => data(api.POST('/api/admin/decision-model/test', { body: body ?? {} })) as never,
    policy: (id) => data(api.GET('/api/agent-policies/{id}/decision-model', { params: { path: { id } } })) as never,
    setPolicy: (id, body) => data(api.PUT('/api/agent-policies/{id}/decision-model', { params: { path: { id } }, body })) as never,
    task: (id) => data(api.GET('/api/tasks/{id}/decision-model', { params: { path: { id } } })) as never,
    setTask: (id, body) => data(api.PUT('/api/tasks/{id}/decision-model', { params: { path: { id } }, body })) as never,
    compare: (id, o) => data(api.POST('/api/tasks/{id}/decision-model/compare', { params: { path: { id } }, body: o ?? {} } as never)) as never,
    comparison: (id) => data(api.GET('/api/decision-model/comparisons/{id}', { params: { path: { id } } })) as never,
    comparisons: async (id) => ((await data(api.GET('/api/tasks/{id}/decision-model/comparisons', { params: { path: { id } } }))) as { items: Comparison[] }).items,
    stopComparison: (id) => data(api.POST('/api/decision-model/comparisons/{id}/stop', { params: { path: { id } } })) as never,
    comparisonReport: (id) => data(api.GET('/api/decision-model/comparisons/{id}/report', { params: { path: { id } } })) as never,
    modes: (id, o) => data(api.GET('/api/tasks/{id}/decision-model/modes', { params: { path: { id }, query: o?.last !== undefined ? { last: o.last } : {} } } as never)) as never,
  };
  const schedules: SchedulesClient = {
    preview: (body) => data(api.POST('/api/schedules/preview', { body })) as never,
  };
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const rawFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  /** An error answer of a route called outside `api` (a multipart upload, the bytes of a link). */
  async function refused(response: Response): Promise<ConsoleApiError> {
    let e: { code?: string; message?: string; details?: unknown } = {};
    try {
      e = (await response.json()) as typeof e;
    } catch {
      // not JSON: the status says enough
    }
    return new ConsoleApiError(response.status, e.code, e.message ?? `HTTP ${response.status}`, e.details);
  }
  const files: FilesClient = {
    list: (query) => data(api.GET('/api/files', { params: { query: { ...query } } } as never)) as never,
    get: (id) => data(api.GET('/api/files/{id}', { params: { path: { id } } })) as never,
    upload: async (body, o) => {
      const authorization = `Bearer ${options.token}`;
      let response: Response;
      if (typeof Blob !== 'undefined' && body instanceof Blob) {
        // A Blob or File: the platform's own multipart encoding (it streams a File from disk in browsers and in Node).
        const form = new FormData();
        form.append('file', body, o?.name ?? (body as { name?: string }).name ?? 'file');
        response = await rawFetch(`${baseUrl}/api/files`, { method: 'POST', headers: { authorization }, body: form });
      } else {
        // A boundary no file contains by chance: random for every upload.
        const boundary = `----hexactra-console-sdk-${globalThis.crypto.randomUUID()}`;
        response = await rawFetch(`${baseUrl}/api/files`, {
          method: 'POST',
          headers: { authorization, 'content-type': `multipart/form-data; boundary=${boundary}` },
          body: multipartStream(body as Exclude<AgentFileBody, Blob>, o?.name ?? 'file', boundary),
          // A streamed request body: fetch asks for this.
          duplex: 'half',
        } as RequestInit);
      }
      if (!response.ok) throw await refused(response);
      return ((await response.json()) as { data: AgentFile }).data;
    },
    link: (id) => data(api.POST('/api/files/{id}/link', { params: { path: { id } } })) as never,
    download: async (id) => {
      const file = await files.get(id);
      const link = await files.link(file.id);
      // The link carries its own authority: the token is not sent to it.
      const response = await rawFetch(new URL(link.url, `${baseUrl}/`).toString());
      if (!response.ok || !response.body) throw await refused(response);
      return { file, stream: response.body };
    },
    delete: async (id) => {
      await data(api.DELETE('/api/files/{id}', { params: { path: { id } } }));
    },
    usage: () => data(api.GET('/api/files/usage')) as never,
  };
  return { api, data, policies, tasks, runs, schedules, taskImprovements, files, decisionModel };
}
