# Runs: list, filter, search, count, statistics, delete, export and retention

How a client reads a user's runs when there are thousands of them, and how it deletes them. Every answer is inside the platform's `{ data }` envelope. The read routes (the list, the counts and the statistics) need the `runs:read` permission; [deleting](#deleting-runs) needs `runs:delete`. A user only ever sees, and deletes, their own runs.

## `GET /api/runs`

Without `envelope` the answer is an array: the newest `limit` runs (default 50, at most 200). This is the shape the CLI, the MCP `runs_list` tool and earlier SDK code read.

With `envelope=1` the answer is one page:

```json
{ "data": { "items": [ { "id": "…", "status": "failed", "taskName": "Check fares", "…": "…" } ], "nextCursor": "eyJjIjoi…" } }
```

To read the next page, send the same request with `cursor=<nextCursor>`. `nextCursor` is `null` on the last page, also when the result is empty.

**The cursor is opaque. Do not parse it, build it or store it for long.** It marks a position in one user's list under one order; send it back unchanged, with the same filters and the same `order`. Anything else answers `400 INVALID_CURSOR`: start again from the first page.

Paging is by keyset on `(createdAt, id)`, so a page costs the same at any depth, and a run created while you page never shifts the rows you have not read yet.

### Parameters

All of them work with and without `envelope`.

| Parameter | Value | Meaning |
|---|---|---|
| `envelope` | `1` | Answer `{ items, nextCursor }` instead of an array. |
| `cursor` | string | The previous page's `nextCursor`. |
| `limit` | 1 to 100 with `envelope` (1 to 200 without), default 50 | Rows per page. |
| `order` | `desc` (default) or `asc` | By creation time, then id. `desc` is newest first. |
| `status` | one or more of `queued`, `running`, `waiting_human`, `paused`, `succeeded`, `failed`, `cancelled` | Any of them. |
| `state` | `live` or `finished` | `live` = `queued`, `running`, `waiting_human`, `paused`; `finished` = `succeeded`, `failed`, `cancelled`. Not together with `status`. |
| `taskId` | a task's UUID, or `none` | `none` is the runs without a task (ad-hoc and external runs). A task that is not yours is an empty list. |
| `trigger` | one or more of `manual`, `schedule`, `api`, `mcp`, `external`, `chat`, `email`, `benchmark` | Any of them. Without this parameter the trial runs of a benchmark (`benchmark`, E44) are left out of the list, the counts and a delete by filter; name `benchmark` to select them. |
| `from`, `to` | ISO 8601 date-time with a zone (`2026-06-01T00:00:00Z`) | On the creation time: `from` inclusive, `to` exclusive. |
| `q` | 1 to 200 characters | Case-insensitive substring of the goal or of the run's short title (E55.2). Plain text: `%` and `_` are not wildcards. Empty is ignored. |
| `stopReason` | one or more stop reasons (`finished`, `budget_cost`, `stalled`, …), or `budget` | Any of them. `budget` is every `budget_*` reason. |
| `policyId` | an agent policy id: a UUID or `builtin:<key>` | The runs that ran under that policy. |
| `origin` | one or more of `web`, `android`, `cli`, `api`, `mcp`, `schedule`, `system` | Where the runs were started from (#464; see [Who started a run](#who-started-a-run)). |
| `clientId` | an AI app's OAuth client id (`client.id` of a run, `clientId` of `GET /api/connected-apps`) | The runs that app started. |

A list parameter (`status`, `trigger`, `stopReason`, `origin`) is repeated (`status=failed&status=cancelled`) or comma-separated (`status=failed,cancelled`).

Errors are `400` with a typed `code`:

| Code | When |
|---|---|
| `BAD_REQUEST` | An unknown status, trigger or stop reason, a malformed date or id, `limit` out of range. `details.issues` names the parameter. |
| `INVALID_FILTER` | `status` together with `state`, or `from` after `to`. |
| `INVALID_CURSOR` | A cursor that no page returned. |

### What a list row carries

A row is the run as `GET /api/runs/{id}` returns it (with its short `title`, [below](#the-short-title-e552-1095)), without its steps, plus `taskName` (null for a run without a task). It includes `startedAt`, `finishedAt`, `policy { id, name, version, source, builtin }`, `costUsd`, `costKnown`, `modelCalls`, `stopReason` and `currentTier`.

A list row never carries the run's transcript, its policy snapshot or its `outputs` (E39.5): it has `outputsComplete` only, and the values are on `GET /api/runs/{id}` and `GET /api/tasks/{id}/outputs`. So 50 rows stay well under 100 KB. `budget` is present while a run is live and `null` on a finished run: read a finished run's budget from `GET /api/runs/{id}`.

### Who started a run

Every run carries `origin` and `client` (#464). The server sets them from the request's credential, **never** from a request body or a header a network caller sends (a `clientName` or `origin` in a body is ignored):

| `origin` | Set when |
|---|---|
| `web` | A signed-in session in the console (the Runs page, a task, Home, a chat). |
| `android` | The Android app's own client (a User-Agent with `HexactraAndroid`). The Android app's web view is Chrome and reads as `web`. |
| `cli` | The CLI (`hexactra/<version>` User-Agent). |
| `api` | Any other personal access token caller: the SDK, a script, an agent framework over REST. |
| `mcp` | A call through `POST /api/mcp`: an AI app signed in with OAuth, or any MCP client with a personal access token or a session. |
| `schedule` | A task's schedule. |
| `system` | A worker node or the server itself. |

`client` is `{ id, name, verified }`, or `null` when no AI app started the run:

- An app signed in with **OAuth**: `id` is its OAuth client (`oauth_clients.id`), `name` the client's host at the time (`chatgpt.com`, `claude.ai`; a local app such as Claude Code: its own name), `verified: true`. The run also records the grant (server-side only). An app an administrator removes keeps its name on its runs.
- An MCP client with a **personal access token**: `id: null`, `name` is the MCP `clientInfo.name` it sent (at most 64 characters), `verified: false`. The console shows it with a "?".

Existing runs were backfilled from `trigger` (`manual` and `chat` → `web`, `schedule` → `schedule`, `api` and `external` → `api`, `mcp` → `mcp`). External browser sessions and questions carry the same client fields. A list row carries `origin` and `client`, never the grant or the limits that applied.

## `GET /api/runs/counts`

The number of runs per status, and what they cost, in one query:

```json
{ "data": { "total": 5000, "live": 0, "byStatus": { "queued": 0, "running": 0, "waiting_human": 0, "paused": 0, "succeeded": 3433, "failed": 1139, "cancelled": 428 }, "costUsd": 512.4, "costKnown": false } }
```

It takes the same filter parameters as the list except `status` and `state` (the counts are per status): `taskId`, `trigger`, `from`, `to`, `q`, `stopReason`, `policyId`. `live` is `queued + running + waiting_human + paused`. `costUsd` is the sum over the counted runs, `null` when none of them made a model call; it is a lower bound ("at least") while `costKnown` is false.

## `GET /api/runs/stats`

How a set of runs behaved as a population (E53.1, #1069): counts per status, the success rate, the cost per successful run, and the **distribution** of working time, wall time, steps, model calls, tokens and cost, overall and per group. It answers "what does a run of this task usually cost, and what does a bad one cost?" without reading the runs one by one.

```
GET /api/runs/stats?groupBy=task&from=2026-06-01T00:00:00Z
```

```json
{ "data": {
  "groupBy": "task", "timeZone": "America/Costa_Rica", "scanned": 412, "truncated": false, "groupsTruncated": false,
  "total": { "runs": 412, "finished": 410, "live": 2, "byStatus": { "succeeded": 351, "failed": 41, "cancelled": 18, "queued": 0, "running": 2, "waiting_human": 0, "paused": 0 },
             "successRate": 0.856, "costPerSuccessUsd": 0.0412, "costKnown": true,
             "metrics": { "steps": { "n": 410, "sum": 9840, "mean": 24, "min": 2, "p50": 19, "p90": 52, "max": 131 }, "costUsd": { "…": "…" }, "…": "…" } },
  "groups": [ { "key": "6f1c…", "label": "Check fares", "runs": 120, "…": "the same fields as total" } ]
} }
```

- **Filter.** Every filter parameter of [the list](#parameters) (`status`, `state`, `taskId`, `trigger`, `from`, `to`, `q`, `stopReason`, `policyId`, `origin`, `clientId`, `batchId`), with the same meaning and the same `400`s: the statistics count exactly the runs `GET /api/runs` lists for the same filter (`run-stats.db.spec.ts` compares the two for every parameter). Benchmark runs are left out unless `trigger=benchmark`.
- **`groupBy`** (one): `none` (default; `groups` is empty), `task` (labelled with the task's name; `none` = runs without a task), `policy` (the policy's name; `none` = no policy yet), `stopReason`, `status`, `trigger`, `origin`, `tier` (the model tier the run ended on), `day` or `week` (by creation time; a week starts on Monday). Periods come oldest first and a period with no run is absent; every other grouping comes largest first. At most 400 groups (`groupsTruncated`: the largest groups, or the latest periods, are kept).
- **`tz`**: the IANA time zone of the days and weeks; by default the caller's time zone setting. `timeZone` in the answer says which was used.
- **The measures** (`metrics`), each `{ n, sum, mean, min, p50, p90, max }` or `null` when no finished run has a value:

| Measure | What it is |
|---|---|
| `workingMs` | Time in `running`; waiting for a person never counts (`active_ms`) |
| `wallMs` | From start to finish, waits included; a run that never started is left out (`n` can be smaller) |
| `modelMs` | Time spent waiting for the model, **measured per call** (E54.0, #1081): the model port times each round trip and subtracts the tools that step ran. Runs from before it was measured are left out (`n` can be smaller) |
| `steps`, `modelCalls` | As on the run |
| `inputTokens`, `cachedInputTokens`, `outputTokens`, `totalTokens` | Input includes cached; total = input + output |
| `costUsd` | The run's **stored** cost: the prices of the day it ran, as on the run page and the list ([usage.md](usage.md) prices at today's prices) |

- **Over which runs.** `runs`, `live` and `byStatus` count every matching run. The success rate (succeeded ÷ finished), the cost per successful run (the finished runs' cost ÷ the succeeded runs) and every distribution are over the **finished** runs only: a live run's numbers are still growing. `costKnown` is false when a finished run had a call that could not be priced; the cost is then a lower bound.
- **Percentiles** are computed by the database: `p50` is the median (the mean of the two middle values of an even list, `percentile_cont(0.5)`), `p90` is by the nearest rank (`percentile_disc(0.9)`). The task page's Consistency card uses the same method, so the two never disagree.
- **Size.** It reads the newest 100,000 matching runs at most; beyond that `truncated` is true and `scanned` says how many: narrow `from` and `to` for exact numbers. One user's 50,000 runs grouped by day answer in about 0.3 s (measured in `run-stats.db.spec.ts`).
- **What it never carries.** A goal, a result, a step, a question or another user's run. No model reads anything. The log line `runs stats user=… groupBy=… filters=[names] scanned=… ms=…` names the filters used, never their values.
- **In the console** (E53.5, #1073): Runs → **Analytics** (`/runs/analytics`): tiles (runs, success, p50/p90 of working time and tokens, cost, cost per success), runs per day (or week, for a year) stacked by outcome, and a breakdown by task, policy, stop reason, model tier or trigger whose rows open the runs list with that filter. **Export dataset** starts the [run dataset](#exporting-runs-as-a-dataset) of the period (with steps); it is downloaded from Settings → Export your data. Administrators have **Administration → Runs analytics** (`/admin/runs/analytics`, `run_stats:read_all`): the same over every user, by user first, with no links and no export. The runs list shows a **Tokens** column (input + output) next to Cost on wide screens.
- **Across the deployment** (E53.2, #1070): `GET /api/admin/runs/stats`, permission `run_stats:read_all` (organization administrators by default; no other role), the same parameters and answer over **every user's** runs, plus `groupBy=user` (labelled with the display name, or `User <first 8 of id>`; never an email). It is aggregates only: `groupBy=task` labels another user's task `Task <first 8 of id>` (never its name), no goal, result or step is read, and `q` (a goal search) answers `400`. Each call writes the audit event `runs.stats_admin_read` with `groupBy` and the names of the filters used, never their values. `hexactra runs stats --all` and `hx.runs.statsAll(query)` read it; the per-user route refuses `groupBy=user`.
- **From the other clients** (E53.4, #1072): `hexactra runs stats [--by <group>] [--from 7d|24h|2w|<date>] [--to …] [--task <name|id|none>] [--status …] [--stop-reason …] [--policy …] [--trigger …] [--origin …] [--q …] [--tz …]` prints a table (p50/p90 of steps, working time, tokens and cost, the success rate and cost per success); `--json` prints this answer unchanged, a stable contract for scripts and coding agents. `hx.runs.stats(query)` in the SDK (example `packages/sdk/src/examples/run-stats.ts`), and the MCP tool `runs_stats` (`runs:read`, read-only).
- **Code.** `RunStatsService` (`apps/api/src/run-insights/run-stats.service.ts`) runs one aggregate query with the list's filter as SQL (`runWhereSql`, beside `runWhere` in `apps/api/src/tasks/runs.query.ts`); `run-stats.ts` turns the rows into the answer (pure, `test/run-stats.spec.ts`).

## Deleting runs

Deleting is permanent: the run, its steps, its questions and the stored screenshots of its steps. There is no trash and no undo. All three forms need the `runs:delete` permission (contributors and organization admins have it; a viewer does not). It is separate from `runs:write`, so a role can start and answer runs without being able to erase history.

**A live run is never deleted.** A run that is `queued`, `running`, `waiting_human` or `paused` must be cancelled first (`POST /api/runs/{id}/cancel`). The status is checked again inside the transaction that deletes.

**Deleting runs also removes their cost and stop-reason history from task spend and from alert counts.** A task's `spend30d` and the run-budget, stalled-runs and expensive-run alerts are computed from run rows, so they drop when the rows go. The AI usage report (**Administration → AI Usage**, `/admin/settings/ai/usage`) is not affected: it reads the AI gateway's own records (`ai_usage_events`), never the `runs` table.

| Route | Body | Answer |
|---|---|---|
| `DELETE /api/runs/{id}` | none | `204`. `404 RUN_NOT_FOUND` for an id that is not yours (missing or another user's: the two are not told apart). `409 RUN_LIVE` while the run is live. |
| `POST /api/runs/delete` | `{ "ids": ["…"] }`: 1 to 500 unique ids | `200 { deleted, costUsd, skippedLive, notFound }` |
| `POST /api/runs/delete` | `{ "filter": { … }, "expectedCount": 120 }` | `200 { deleted, costUsd, skippedLive, notFound }` when at most 500 finished runs match; else `202 { jobId, matched, costUsd }` |

Send exactly one of `ids` or `filter`; neither, both, or an unknown key is a `400`.

- **`ids`.** Live runs are skipped and listed in `skippedLive`; ids that are not your runs are listed in `notFound`. Neither fails the call.
- **`filter`** is the list's filter: `status`, `state`, `taskId`, `trigger`, `from`, `to`, `q`, `stopReason`, `policyId` ([parameters](#parameters)), as JSON (a list is an array or a comma-separated string). The server always narrows it to the finished statuses (`succeeded`, `failed`, `cancelled`), so it deletes exactly what `GET /api/runs` lists for the same filter with `state=finished`. A live status in the filter is ignored, not an error. A misspelt filter key is a `400`, never ignored.
- **`expectedCount`** is the number of runs you expect to delete: the count you showed in your confirmation. When the finished runs that match differ from it by more than 5 %, nothing is deleted and the answer is `409 COUNT_CHANGED` with the real count in `details.matched`. Read the count from `GET /api/runs/counts` (the sum of `byStatus.succeeded`, `failed` and `cancelled`).
- **A filter that selects every finished run** (`{}`, `{ "state": "finished" }` or all three finished statuses with nothing else) is accepted only with `expectedCount`.
- **`costUsd`** is the recorded model spend of the deleted runs (of the matched runs in a `202`); `null` when none of them made a model call.

```json
{ "data": { "deleted": 120, "costUsd": 14.2, "skippedLive": [], "notFound": [] } }
```

### More than 500 runs: a queue job

When a filter matches more than 500 finished runs the request deletes nothing and answers `202`:

```json
{ "data": { "jobId": "0b0c…", "matched": 1200, "costUsd": 96.4 } }
```

The `browser.runs.delete` job ("Delete runs by filter" under **Administration → Jobs**) deletes them 200 at a time. It only deletes runs created at or before the request, so a run that starts afterwards is never swept in. If it fails part-way the batches already deleted stay deleted and the retry (three attempts) continues. The same request sent again while the job is pending returns the same `jobId`. To see when it is done, read `GET /api/runs/counts` with the same filter.

### What else changes

- A schedule whose last run was deleted forgets it (`lastRunId` becomes `null`). The deleted run's failure is then not counted towards the schedule's "failing" notice.
- Notifications that link to a deleted run stay; the run page answers "not found".
- A policy's usage counts tasks and schedules, not runs: deleting runs neither blocks nor unblocks deleting a policy.
- Each call writes one line to the API log (`runs.delete user=… mode=single|ids|filter matched=… deleted=… skippedLive=… job=… ms=…`), adds to the `app.runs.deleted` counter (label `mode`) and writes an audit event (`runs.deleted`, or `runs.delete_queued` for a `202`) with the counts and the names of the filter keys. None of them holds goal text, results or step content.
- If a screenshot cannot be removed from object storage, the run is deleted all the same and the API logs how many objects were left.

## Batches (E51.1)

A run can be one row of a **batch**: a saved task run once per row of values, one run after another ([api-tasks-runs.md, "Batches"](api-tasks-runs.md#batches)). Such a run is an ordinary run in every way (`executeTool`, Stop and Pause, the gates, intent recording, the audit trail, masking) and carries `batchId` and `batchSeq`; `GET /api/runs?batchId=<id>` lists a batch's runs, and the runs list shows a small "2 of 5" chip on each.

- **Stop on a batch run stops the batch**: the rows not started are skipped and never get a run.
- **A row whose run ended with a step left `unknown` (or `intent`) stops the batch** ([Crash safety](#crash-safety-e383)): a batch never repeats or carries on past a step that may or may not have happened. The batch's `stopReason` is `unknown_outcome` and `stoppedAtSeq` names the row.
- **A row is never started twice**: it is claimed under a lock on the batch before its run is created, and the reconcile sweep restarts a claimed row only when no run exists for it.

## Stop (E38.1)

`POST /api/runs/{id}/cancel` is the brake. The agent stops acting within about two seconds, and nothing it had decided but not yet done is carried out.

- **How the worker hears it.** The API sets `runs.cancel_requested` and `runs.cancel_requested_at` (the first press only; a second press changes nothing), then publishes a `run.cancel` event on the run event bus. The worker holding the run has one stop signal per job (`runner/stop-signal.ts`): it hears the event at once (the bus is cross-process with the postgres adapter) and also reads the flag every second, so Stop works when the API and the worker are different processes or an event is lost (within 3 seconds at worst). A job that is not running when Stop is pressed (a hop delay between two jobs) cancels at the start of its next job.
- **Before every action.** One wrapper around tool execution checks the signal before every tool (`act`, `look`, the coordinate tools, the handoff tools, `finish`). A tool the model chose before Stop and that has not started is not carried out: it records nothing, the fabric is not called, and the chunk ends. The run ends `cancelled` with `stop_reason: cancelled`; the memory is saved, usage of the interrupted chunk is recorded, the session is released and the closing screenshot is attempted for at most 2 seconds (a failure there never delays the stop).
- **A model call in flight.** The runner passes the signal to `AiService.forUser(...).runTools`, which aborts the provider request (the platform records the aborted call as a `cancelled` usage row); a run that was in a model call ends within the time of the abort, not the time of the call. The platform rejects an aborted call with an `AiError` (`AI_PROVIDER_UNAVAILABLE`, `details.aborted: true`); the runner treats it as the stop, never as a provider failure to fall back from.
- **A wait or an action in flight.** The fabric request is aborted, so a `wait_for` (up to 15 s) returns at once. The fabric has no operation cancel: the host finishes the action it was running by itself, within `ACTION_TIMEOUT_MS`, and the step is recorded as failed with "Stopped by the owner while this was running; its effect on the page is not known". Nothing after it starts. A tool that is itself several fabric calls (signing in from a saved login, typing a saved card) finishes the field it is typing; the next tool does not start.
- **While waiting for a person, between jobs, during a wrap-up.** A run in `waiting_human` is cancelled in the same request (its question is withdrawn, the handoff is cancelled and the session ends). A budget wrap-up call is aborted like any model call and the run ends `cancelled`, not `failed`.
- **A run an outside assistant drives** (`trigger: external`: the MCP browser tools, `/api/browser/sessions`). No worker holds it, so it is cancelled in the same request and its browser session ends, whether or not the assistant ever calls again. The assistant's next call gets 409 `SESSION_CANCELLED`.
- **An outside assistant that goes quiet** (#1636). Such a run ends by itself after **60 minutes** without activity: it is `cancelled` with the reason "No activity: the assistant made no call for 60 minutes", its browser session ends, and the assistant's next call gets 409 `SESSION_ENDED` (it may open a new session). The time you take to answer a question is not counted, and nothing ends while you control the machine. The job is `browser.runs.external_idle_sweep`, checked every 5 minutes; there is no setting.
- **What the result says.** "Stopped by the owner. The last completed step was: 2. navigate …", masked. If a confirmed action was already carried out, its note comes first (#540).
- **What is measured.** `runs.cancel_requested_at` is the time of the first press. When the run reaches a terminal status the API records the histogram `app.runs.stop_latency_ms` (label `status`, no run, user or goal) and writes one log line, `run <id>: Stop took <n> ms (cancelled)`. A run that finished by itself just after Stop is counted too, with its own status.
- **The interface.** The Stop button of the chat browser pane, the run page (Cancel run), the runs list and the MCP run card say "Stopping…" at once and cannot be pressed twice; the run page's activity bar says "Stopping…" instead of the step in progress.

## Pause and Resume (E38.2)

Stop ends a run; **Pause holds it.** The owner freezes a running job from the chat, the run page or the phone, looks at what it is doing, and resumes it. While it is paused the agent does nothing, the browser stays as it is, and no budget time runs.

| Route | Effect |
|---|---|
| `POST /api/runs/{id}/pause` (`runs:write`) | From `running` or `queued`: sets `pause_requested` and answers the run (`pauseRequested: true`); the status becomes `paused` within about a second. From `waiting_human`: sets it; the run becomes `paused` when the question is answered, **before the agent acts on the answer** (the answer is already in its memory). Already paused: the run, unchanged. Finished: `409 RUN_FINISHED`. An external agent's run: `409 RUN_NOT_PAUSABLE` (the console does not drive it). |
| `POST /api/runs/{id}/resume` (`runs:write`) | From `paused`: clears the flag, moves the run to `queued` and enqueues `browser.goal.run` with the reason `resumed`. Not paused: `409 RUN_NOT_PAUSED`. |

Another user's run is `404` on both.

- **The status.** `paused` is a **live** status, not a finished one: `GET /api/runs?state=live`, the counts' `live`, the list chips, the `Needs you` group and the paused tab all include it; a paused run is never deleted (`RUN_LIVE`) and retention never touches it. Transitions: `queued | running | waiting_human → paused → queued (resume) | cancelled | failed`.
- **How the worker hears it.** The same stop signal as Stop (`runner/stop-signal.ts`) carries the pause: the API publishes `run.pause` on the run event bus and the worker also reads `runs.pause_requested` every second. The one wrapper around tool execution checks it before every tool, beside Stop: a tool chosen before the pause and not yet started is not carried out (the model reads "The owner paused the run. This was not done."), and the chunk ends. **An action already sent is never aborted by a pause** (only Stop does that): the host finishes it, and the run pauses after it. A model call in flight is aborted, since nothing was done with its answer.
- **What a pause saves.** After the chunk the memory and the usage are saved (budgets are unchanged: the pause costs nothing and its time is not counted), the status becomes `paused`, `active_since` is cleared (active time stops, as for `waiting_human`) and `paused_at` is set. **The fabric session is kept**: the browser stays where it is, with its tabs and what is typed into forms. A job hop that finds `pause_requested` pauses instead of continuing, and a job that starts on a flagged run (queued, or the next job of a hop) pauses before any model call.
- **Resume.** `advance` starts as after a handoff: it reads the memory, takes a fresh screenshot (the page may have changed while paused) and adds one line to the log: "The owner paused the run and resumed it after N minutes. Look at the page again before acting." If the owner took over the browser while paused, the fabric's takeover rules apply as always (actions wait for the release). A resumed run is not a crashed run: it carries no "interrupted" note, and the `started` notification is not sent again. Guidance typed in the chat while paused is queued and read at the first chunk after resume.
- **A dead session.** The fabric has **no idle limit for sessions** (`crates/hexactra-control/src/runtime/`: a session ends only when it is deleted, or when its host is lost), so no idle limit needs raising for a pause of any length. If the session is gone anyway (the host restarted), resume opens a new one on the same profile and the log says "The browser session was restarted while paused."
- **No automatic resume.** A paused run stays paused until the owner resumes or stops it. After **one hour** the owner gets one notification ("Still paused: <goal>", event `runs.still_paused`); none before. A run paused longer than `runs.maxPausedHours` (the `runs` namespace of the system settings, default **72**, `null` for no limit) is cancelled with the reason "Paused too long: more than 72 hours without being resumed" and the usual finished notification. Both are done by `browser.runs.paused_sweep`, an enqueue-only cron every 5 minutes.
- **Clients that enumerate statuses.** `paused` is new (a run could only be `queued`, `running`, `waiting_human`, `succeeded`, `failed` or `cancelled` before E38.2). A client with a `switch`, a status map, a chart series or a "live" test written from that list must handle it: treat it as **live** (`state=live`), not finished, and not deletable. The OpenAPI enum, the SDK, the CLI and the MCP `run_status` / `run_wait` results already carry it; `runs.paused_at` and `pauseRequested` say since when and whether a pause is pending.
- **Stop while paused** cancels at once (no job holds the run): the browser session is released and the run ends `cancelled`.
- **The interface.** The chat's browser pane and the run page show **Pause** beside Stop while the run works ("Pausing…" until the status changes), and while paused a banner "Paused. Nothing happens until you resume." with **Resume** and **Stop**; the live browser view and Take over stay available. The runs list has a `paused` chip, a **Paused** tab and includes paused runs under **Needs you**. CLI: `hexactra runs pause <id>` and `runs resume <id>` (the Runs screen: `p` and `u`). MCP: `run_pause` and `run_resume` (`runs:write`, not destructive, idempotent); `run_status` and `run_wait` report `paused`.
- **Chat.** The orchestrator has `pause_run` and `resume_run`, so "hold on" and "ok, continue" work in words. A paused run still counts as the chat's live run: no second run is started.

## Retention

Each user has a retention rule; a nightly job deletes the finished runs outside it. What the rule means, its defaults and what is never deleted: [README, Run history and retention](../README.md#run-history-and-retention). Operating it: [runbooks/run-retention.md](runbooks/run-retention.md). All three routes need `runs:delete` and only ever touch the caller's runs.

| Call | Answer |
|---|---|
| `GET /api/runs/retention` | `200 { keepDays, keepPerTask, keepFailedDays, saved, maxKeepDays, floorHours }` |
| `GET /api/runs/retention/preview?keepDays=&keepPerTask=&keepFailedDays=` | `200 { wouldDelete, finished, oldestKept, costUsd, maxKeepDays, capped, floorHours }` |
| `POST /api/runs/retention/apply` | `202 { jobId }` |

- **Reading the rule.** `saved` is `false` while the user never saved one: the values are then the defaults (`keepDays: 90`, the others `null`). `maxKeepDays` is the deployment limit (`null`: none) and `floorHours` the age below which no run is deleted.
- **Saving the rule.** It is the `runs` namespace of the user's settings: `PATCH /api/user-settings` with `{ "runs": { "keepDays": 30, "keepPerTask": 50, "keepFailedDays": null } }`. `keepDays` and `keepFailedDays` are whole numbers from 1 to 3650 or `null`; `keepPerTask` is 1 to 10000 or `null`. `{ "runs": null }` goes back to the defaults.
- **The preview.** A limit left empty or out means none. It counts with the query the job uses, applies the deployment limit to the values given (`capped` is `true` when that shortened one) and deletes nothing. `costUsd` is the recorded spend of the runs that would go, `null` when none of them made a model call. `oldestKept` is when the oldest run that would remain finished.
- **Apply now.** Enqueues `browser.runs.retention.apply` for the caller, which applies their **saved** rule. Sent again while that job is pending, it answers the same `jobId`.
- **The deployment limit.** The `runs` namespace of the system settings: `PATCH /api/system-settings` with `{ "runs": { "maxKeepDays": 180 } }` (`system_settings:write`).

The nightly job (`browser.runs.retention`, 03:20 server time) reads each user's rule, applies the limit and deletes through `RunDeleteService.deleteByIds` with `mode: 'retention'`, at most 20,000 runs per user per night.

## The run trace (epic #536)

The sections below are one chapter: what a run records and when it keeps a picture ([What a run records](#what-a-run-records)), how the run page shows it ([The run page](#the-run-page)), what is masked and what is not ([What is masked](#what-is-masked)), the file and its route ([Exporting a run](#exporting-a-run)), the PDF ([The PDF report](#the-pdf-report)), and how it all is removed ([Retention](#retention); pictures go with their run). In short:

- **Masked always.** Screenshots are masked in the page before they are taken (the extension, `screenshot` with `mask: true`); text is masked when it is read and exported. There is no unmasked image and no unmasked export, for any role.
- **Not masked:** names, addresses, balances and amounts (they are not patterns), and anything inside an image, a canvas or a video that is not a recognised field or text pattern. Reports say "masked", never "anonymised"; export **without screenshots** before sharing a trace outside.
- **Never recorded or exported:** a secret's or a sign-in's value, the model's working memory (`runs.transcript`), tokens, an AI app's grant or limits, object keys.
- **Storage:** 5 to 15 pictures per run, at most 40, about 150 kB each (≈ 1.5 MB per run kept).
- **The trace is not the audit trail.** The durable audit events stay that ([VISION.MD §13.5](../../VISION.MD)).
- **A recording is not the trace.** A run the owner opted into **Record video** also keeps a continuous video of its tab. That video is **not masked**, is owner-only and never in an export: [recordings.md](recordings.md).

## The short title (E55.2, #1095)

A run has a `title`: a few words that name it, such as "Text Valeria: feel better soon", so a list does not have to show the whole goal.

- **Who writes it.** A queue job (`runs.title.write`), queued where a run starts: a saved task's run (after its form is answered, when it has one), a one-off run, a chat's run and an external session. It is not part of the agent loop: the run does not wait for it, and it is not in the run's model calls, tokens or cost. The call appears in AI usage under the feature `run_title`.
- **Which model.** Your **title model** (Settings → How the agent runs → Helper models), else your default AI model. **Write a short title for each run** on the same page switches it off (`aiHelpers.runTitles`).
- **What the model reads.** The goal as the console shows it, masked ([What is masked](#what-is-masked)): each inserted value masked, then the whole text, without the value marks, and only its first 1,500 characters; plus the task's name. Never a step, a result, a page, a secret or a sensitive parameter's value. Its answer is masked again before it is stored, cut to 120 characters.
- **What it is not.** A title is a label. The agent never reads it, no gate reads it, and it changes nothing a run may do.
- **Where it shows.** The Runs list (one line per run), the run page's heading and the Inbox's "For:" line (E55.4, #1097).
- **When there is none.** `title` is `''` until the job has written it (a few seconds), when titles are off, when the model failed, and for every run from before. Show the task's name, or the start of the goal, instead. A failure is logged and never changes the run. Benchmark trials get no title.
- **Written once.** The job writes only while the title is empty.

## What a run records

Every run keeps a trace a person can follow afterwards (#541): its steps (`run_steps`), the questions it asked and the answers given, the owner's guidance from the chat, and **masked screenshots of the key moments**. `GET /api/runs/{id}` returns it; the run's live stream sends the same step fields.

| Step | What it is | An action? |
|---|---|---|
| `action`, `handoff`, `finish`, `error`, `note` | What the agent did, asked, or ended with | yes (counts toward `stepCount` and the actions budget) |
| `handoff` with `action: "answered"` | The owner's answer: "The owner allowed it", "declined", "provided the sign-in", or "answered: …" (masked). A secret, a sign-in or a withheld value never appears. | no |
| `guidance` | A message the owner typed in the chat while the run worked (#490), masked | no |
| `routing` | A tier change, a provider fallback (#405), or the move to a capable model after an unfit one stalled twice (`kind: capable`, E59.6) | no |
| `end` | The closing step; it holds the final screen | no |

**Questions.** A step that asked a person carries `questionId`, and the API adds `question: { id, kind, input, prompt, options, risk, status, answer: { outcome, value?, valueWithheld, channel, answeredAt } | null }`. `prompt`, the option labels and `value` are masked when they are read; `value` is absent for a secret, a sign-in or a withheld answer.

**The missing-values form (E40.2, #686).** A task run that waits for its parameter values before it starts records the form like any question: a `handoff` step that asked (`args: { kind: "other", input: "form" }`), then the answer step ("The owner answered", or "The owner did not answer (expired)" / "declined" when the run ends without its values). The question's `answer.fields` lists each field the owner filled (`{ key, label, value?, provided: true }`): the value as stored, already masked (#538); a field marked sensitive never has a value. The console shows "Provided" and one line per field ("Amount: 40").

**Screenshots: the key moments.** A masked picture is stored when the agent asks a person (`question`; for a confirmation, `before_confirmed`: the screen the owner was asked about), after a confirmed action succeeded (`after_confirmed`), when a stall is signalled (`failure`, on the latest step), and at the end of every run (`final`, on the `end` step). The agent can also keep one on purpose with **`save_screenshot`** (`saved`, on its own `save_screenshot` step, E41.4): the picture it means to attach to an email or save to the owner's files, by that step's number. Expect 5 to 15 per run; at most 40, past which only `before_confirmed`, `after_confirmed`, `final` and `saved` are kept. No picture is taken while a secret is being asked for or typed. Each round tells the agent which steps it can attach (`Screenshots you can attach: steps 4, 9, 20.`, after the steps used).

- **Masked at capture, in the page.** The trace asks the fabric for `{ type: "screenshot", mask: true }` (#539): the extension covers password and code fields and text that looks like a card, account or identity number before the picture is taken, so no unmasked trace image exists anywhere. It never reuses the model's own (unmasked) screenshot. A page that cannot be masked gives no picture at all, never an unmasked one.
- **Never during a secret.** No picture is taken for a `secret` or `credentials` request (the fabric refuses them then anyway, #525).
- **Best effort.** A capture is bounded to 10 seconds and is not an action: it never counts toward `stepCount`, the actions budget or the stall detector. A step without its picture says why in `screenshotNote`: `no_storage` (the storage slice is off), `capped`, `masked_failed` or `unavailable`.
- **Where.** Object storage, key `runs/<userId>/<runId>/<seq>-<moment>.jpg` (prefix `run-traces`), about 150 kB each. Steps return `hasScreenshot` and `screenshotMoment`, never the key. The picture: `GET /api/runs/{id}/steps/{seq}/screenshot` (`runs:read`, the owner only: `404` for another user's run, a missing step or a step without a picture; `Cache-Control: private, max-age=3600`).
- **Removed with the run** by a delete and by the nightly retention; a storage failure never keeps a run.
- **Metrics.** `app.runs.trace_screenshots` (labels `moment`, `result`: `stored`, `skipped`, `failed`) and `app.runs.trace_screenshot_bytes`. The Doctor's `runs.trace_storage` warns when storage is off. No image, key or prompt text is ever logged.

**Phone calls (E64.10).** A run with the phone on records each call as one `phone_call` `action` step, written as an intent before the dial (commit-class): the number masked to its last four digits, the language, the goal masked and the count of facts, never the phone instructions; its summary is the outcome. The call itself is a `run_calls` row with its masked transcript (`run_call_turns`), shown in the run page's **Phone calls** section (below); its cost is added to the run's `costUsd` as it is reported. A step left in `intent` becomes `unknown` and the number is not called again in the run without the owner's approval. Owner guide: [phone-calls.md](phone-calls.md).

**Web search (E50.7).** A run with web search on records `web_search` and `web_fetch` as `action` steps: the query (masked), the count, the freshness and the site of a search, the host and path of a page read; never the text of a result or a page. The run trace file's `usage.web` (`{ searches, reads, estimatedSearchCostUsd }`, absent when the run made no web call) counts the searches and reads that were sent; the search cost is an **estimate** (searches times the provider's cost per call, as the run started) and is never added to `costUsd`, which is the AI cost.

### A slow sign-in, a banner, a stuck page (E58.9, #1223)

- A page still loading after a submit is waited for (up to 3 minutes, checked every 2 s), and the trace has one note: "Waited 40 s for the page to finish loading." The waiting is not a step, an action or a stall.
- Still loading after 3 minutes, the run signs in once more by itself: a sign-in with a saved login gets a fresh browser (the profile kept), the sign-in page again, the login typed again and a real click. Still loading after that, the run ends as failed with the stop reason `site_blocked_signin` and the evidence (the waits, what was retried, the page's title); it never asks you to take over (E59.11, #1317). Another page that keeps loading after the agent's one retry ends as failed with `stalled`.
- A takeover or a question you decline ends the run as failed with the stop reason `owner_declined`.
- A run that got stuck on a page and is about to finish as failed asks you to take over instead, once per run. Hand back and it carries on.
- A click that a banner covered says so: "closed a banner that covered it, then clicked it with the mouse", or "clicked by script as the last resort".
- A click that a dialog or an invisible layer covered (E59.12, #1319; AT&T's "Heads up" dialog, open but transparent, over its saved-user button): the browser waits up to 1.2 s for a fading or invisible layer to go, or presses the dialog's own dismissal control with a real click ("×", "Close", "Got it"; on a notice about staying signed in, its "OK" or "Continue"; never "Cancel" or a control that pays, sends, accepts or orders), then clicks with the mouse. The step says "dismissed a dialog that covered it" or "waited for a layer over it to go". Only when neither works is it clicked by script, and the step says when the layer on top was invisible.
- A code the site sends by email is read from your mailbox (a mail account switched on with read) and typed for you; nobody sees it, and the step says only which domain the email came from.
- When the agent signs in with a saved login, it ticks the page's "Keep me signed in" box, as its own step.
- A sign-in card of a task with saved logins off, while you keep saved logins, links to the task's setting: "Turn on Use my saved logins for this task".

## Health checks

A task's keep-alive runs double as health checks (E59.2, #1293): the owner hears the day something breaks, not at the monthly run.

- **Which tasks.** The task page's **Health check** switch. Its default is on for a task whose name or goal says keep-alive, keep alive
  or session active (`healthCheckDefault`, `src/tasks/task-health.ts`), off otherwise; the owner's switch wins
  (`PUT /api/tasks/{id}/health` with `{ enabled: true | false | null }`, `null` goes back to the default).
- **What fails a check**, from server-recorded facts only (the run's status, stop reason and error, its questions' kinds, its steps'
  action names), never from the model's words, in this order: the site asked for a sign-in, a code, a passkey, a captcha or a
  verification (`asked`; "marriott.com asked for the password (saved login rejected)" when a saved login was typed before); the run
  got stuck (`stalled`: stop reason `stalled` or a stall's takeover request); a connected account's problem named in the error
  (`connection`, worded from the shared connection-problems table, #1245); the run failed (`failed`); the run took over 3× the median
  of the task's last 20 successful runs, with at least 3 of them (`slow`). A run the owner stopped says nothing.
- **What the owner gets.** The notification `tasks.health_check_failed` ("Health check needs attention" in the preferences; on by
  default, browser and push), once per run: the title "Marriott keep-alive needs attention", what broke and the one thing to do, and a
  link to the run. The verdict is kept on the task (`task_health`): the Tasks page's **Health** column, the task page, and Home's
  **Health checks** block, with "signed in as of" per site (the last successful run of a checked task for that site).
- **Reading it.** `GET /api/tasks/health` (`tasks:read`), `hexactra tasks health [--json]`. The admin Doctor's `tasks.health` counts
  the tasks whose last check failed (counts only).

## Crash safety (E38.3)

A run survives its worker dying (a crash, a deploy, a lost lease): it carries on from the last action that really happened, and **a step the owner confirmed (a payment, an order, a message) is never carried out twice.** Code: `console/apps/api/src/runner/` (`lease.ts`, and in `packages/hexactra-agent/src/`: `intent.ts`, `reconcile.ts` and `record` in `steps.ts`).

- **Progress is saved after every action.** `record` writes the step row, `runs.step_count` and the memory (`runs.transcript`, which holds the log the model is shown and `memory.lastSeq`, the highest step it already tells the model about) **in one transaction**. It is one write more than the step row alone cost before: none, because the memory rides on the `step_count` update. Rebuilding the log from `run_steps` was not done: the log also holds lines no step has (the owner's answers, chat guidance, budget and tier notes), so the two are not the same text. The log is cut to its last 200 lines at each write.
- **Reconcile on start.** A job that finds the run `running` and not cleanly handed on (the last job's `runs.worker_token` was never cleared) compares `memory.lastSeq` with the step rows. Steps the memory lacks are appended to the log and counted as actions; the model is told "The run was interrupted and continued. Look at the page before acting." and the next round starts with a fresh screenshot. This is saved at once, so a second crash finds the same state.
- **Step phases.** Every step row has a `phase` (`run_steps.phase`): `done` (the default, every step that cannot commit anything, and a commit-class step whose result was recorded), `intent` (recorded before the action was sent, result not yet known) and `unknown` (an `intent` the next job found unfinished). A live job leaves `intent` only briefly, so a step seen in `intent` on a run no job is driving is a crash, and the next job resolves it to `unknown`. The phase is stored for recovery and for an operator's query ([operations runbook](runbooks/operations.md#a-run-recovered-after-a-restart)); the run page shows the consequence in the agent's log, not the column.
- **Intent records.** An action that can commit something is written as a step in phase `intent` before it is sent, and updated to `done` with its result afterwards. These are: a click the gate classified as risky (a purchase, a payment, a send), every mutating action after an approved confirmation, `type_handoff_secret`, and any tool that declares `commits: true` (`defineRunTool` in `intent.ts`; E37 provider fills and E39 connection tools that send or create use it). `run_steps.phase` is `done` for every other step.
- **A step left in `intent` is `unknown`.** The process died between sending the action and recording its result. The next job marks it `unknown`, **clears the confirmed-target marker and any pending confirmation**, and tells the model: "Step N (press 'Pay') may or may not have happened. Do not repeat it. Check the page and the account's recent activity; if you cannot tell, ask the owner." The gate asks the owner again for that target whatever the model does, and **a saved approval (#555) does not apply to a target whose last attempt is `unknown` in this run** (`memory.unknownSteps`). The owner's fresh approval of the same target ends that.
- **Idempotent fabric calls: not available.** The fabric's `POST /v1/sessions/{id}/actions` takes no client-supplied operation key and cannot answer "that operation already ran", so `unknown` is resolved by the model and the owner, not by the fabric. Follow-up: marinoscar/hexactra#633.
- **One job per run.** `runs.worker_token` is set when `advance` starts and cleared when it ends cleanly. Each action asks "do I still hold the run?" before it is sent, and every step and memory write is conditional on the token. The job that claimed **last** owns the run; a job that finds another token ends as `superseded` without sending or writing anything. A queue retry reclaims a dead job's run this way. The `browser.goal.run` job now has `maxAttempts: 3` so the queue retries a worker that died; a job that reports a failure is still recorded on the run and not retried. A continuation job (`run_continued`) keeps its delay.
- **Answers.** A question answered while no job runs enqueues one job; folding the answer is idempotent (one `answered` step per question, and the answer reaches the memory in the same write that moves the run out of `waiting_human`).
- **Observability.** Counter `app.runs.recovered` (label `unknown_steps`: `0` or `1+`), a warning log per recovery (`run <id>: recovered after an interruption, <n> step(s) reconciled, <m> unknown`), `runs.recoveries`, and the alert rule `hexactra.run_recovered` (kind `hexactra_run_recovered`: one run recovered more than three times in a day).

Not covered: an external site's action cannot be made transactional, and a browser profile lost with its node is not recovered.

**A replayed procedure keeps the same rules.** With the Knowledge Graph on for a task in `reuse` mode ([knowledge-graph.md](knowledge-graph.md)), the learned steps run through the same `executeTool` wrapper, so a commit-class step is intent-recorded before it is sent. The replay's memory (`kgraphReplay`) keeps the step whose intent was recorded; after a crash that step is never invoked again, and the agent and the gates take over ([runner.md, Replay](runner.md#replay-a-saved-procedure-before-the-loop-e469)).

## The run page

The page's heading is the run's short title ([above](#the-short-title-e552-1095)), else its task's name, else the start of its goal cut at a word (`runLabel`, `apps/web/src/components/runLabel.ts`). The goal itself, masked, is the **Goal** section under the heading (`RunGoal`): three lines, with **Show more** when there is more. Below desktop width the page folds its secondary facts into a **Details** section (`RunDetails`, E55.6, #1119): the email that started it, the policy, tier and model chips, the inputs, the memories and skills used, the saved logins and identity details used, and the trace id. It is closed by default, its header lists what it holds, and it is absent when it would be empty. Errors, the goal, the saved cards a run paid with (and the amount-mismatch warning) and the suggested account stay outside it at every width. The Runs list and the Inbox name a run the same way; `GET /api/home/summary` and `GET /api/inbox` carry the run's `title` for it.

The console shows the trace on the run's page (#544; README, "A run's page"): each question with its full masked prompt, its kind and the answer line built from `question.answer` (the outcome, where it was given from `channel`, the time, and how long the agent waited since the question step), the `guidance` steps as "You added: …", the "Confirmed by you" marker from `confirmedActions`, and a lazy thumbnail per step with `hasScreenshot`, fetched with the session from `GET /api/runs/{id}/steps/{seq}/screenshot` and shown through an object URL. A lightbox pages through the run's pictures; a **Pictures** filter keeps only those steps. The captions per `screenshotMoment`:

| `screenshotMoment` | Caption |
|---|---|
| `question`, `before_confirmed` | The screen when the agent asked |
| `after_confirmed` | After the confirmed step |
| `failure` | When it stopped |
| `final` | Final screen |

**Phone calls** (E64.17, epic E64). A run that placed a call shows **Phone call(s)** after its outputs (`RunCalls`, `apps/web/src/components/RunCalls.tsx`, from `GET /api/runs/{id}/calls` and `/calls/{callId}/turns`): one card per call with the masked number (its last 4 digits), the language, the outcome chip (`completed`, `no answer`, `busy`, `voicemail`, `failed`, `transferred to you`, `stopped`, `unknown`) and its sentence, talk and hold time, cost, the summary, the reported facts, and the masked call transcript ("Agent", "Other party", "You", with the time from the start of the call), the first 6 turns until **Show all**, with a line where the owner joined. `unknown` says the call may or may not have gone through and that the agent will not call the number again in the run without the owner. The timeline's `phone_call` step links to its card (`#call-<id>`). The calls are asked for only when the run has a `phone_call` step, so a run without one makes no request and renders as before. The runs list marks a run that placed a call with a phone icon ("Made a phone call"), from the list row's `callCount`. The audio is E64.19.

**The live call** (E64.18, #1521; `apps/web/src/components/RunCallLive.tsx`, `liveCall.ts`). While a call is under way its card is the live view, read every 2 seconds until the call ends: the **status line** (Dialling, Ringing, Talking, In a phone menu, On hold with its timer, Voicemail, Connecting you, or "You're on the call"), the time since the call started and the cost so far; the **live transcript** (`GET …/turns?after=<seq>`: only the new turns, the newest 500 held, following the newest turn unless the owner scrolled up); and the controls. **Hang up** is always shown to the owner during a call: it asks "End this call now?" and is the run's Stop (`POST /api/runs/{id}/cancel`), which hangs the call up at once, so the card then shows `stopped`; Cancel run and Pause are not offered while a call is live (a call cannot wait; the card says so). **Join the call** is shown when the owner has a transfer number and the engine can transfer (`GET …/live`: `join.reason` is neither `CALL_NO_TRANSFER_NUMBER` nor `CALL_TRANSFER_UNAVAILABLE`); it asks "We'll call you at (•••) •••-1234 and connect you." (`join.to`, the last 4 digits only), then shows "Connecting you", "You're on the call. The agent has left." or, after 30 seconds without an answer, that the agent will say the owner will call back. Without a transfer number the card points to Settings → Phone instead. **Listen in** (`ListenIn`, E64.13) is shown when the engine offers it. A control the engine cannot do is not shown. On a phone or tablet, Hang up and Join are in the run's bar above the bottom bar, and the card keeps Listen in. The `calls.transferring` notification opens the run page at the call (`/runs/<id>#call-<callId>`).

| A finished call on a wide screen | A long transcript and an unknown outcome on a phone (360 px) |
|---|---|
| ![The Phone calls section: a call to a masked number, English, transferred to you, talk and hold time and cost, the summary, the reported facts and the first turns of the transcript with Show all](images/run-calls-desktop.png) | ![The end of a collapsed transcript with Show all 301 turns, then a call of unknown outcome with its warning that the agent will not call the number again without the owner](images/run-calls-phone.png) |

**Export.** The run page, the chat's result card and the run list download `GET /api/runs/{id}/export?format=json|pdf&screenshots=embed|none` (PDF also `paper=a4|letter`, from the browser's locale) through the signed-in client, as a blob saved under the name of `Content-Disposition`. "Include screenshots" is remembered per browser (`localStorage`, `hexactra.runs.exportScreenshots`); `413 EXPORT_TOO_LARGE` shows the server's message and suggests turning it off. In the Android app the console runs in Chrome (a Trusted Web Activity, no WebView), so the download goes to Chrome's own download manager.

| The Export menu on a phone |
|---|
| ![The Export menu opened from the run page's sticky bar on a phone: PDF report, JSON trace, Include screenshots and the note](images/run-export-phone.png) |

### Watching the browser live (E59.9, #1300)

While a run is live, its page and the chat's browser pane show its browser as a **live stream**: `GET /api/runs/{id}/live` (`runs:read`, the owner only: `404` for anyone else; `409 RUN_NOT_LIVE` for a run without a live browser). The console asks the node for the newest frame of the session's tab (the fabric action `live_frame`: a CDP screencast in the extension, the recorder's capture path, whether or not the run records) again as soon as one arrives, **at most 10 frames a second** while the page moves, and **about one a second** while it stands still (the extension captures the still page). Frames are the tab's real size up to 1920 px, JPEG quality 85. The body is `application/octet-stream`, a sequence of messages: a 4-byte big-endian header length, a JSON header (`{ type: "frame", seq, width, height, capturedAt, size }`, `withheld`, `keepalive`, `fallback`, `end`), then `size` bytes of JPEG.

- **Only while watched.** The page opens the stream only while the browser is shown in a visible tab, and closes it when the tab is hidden, the pane closes or the page is left. The console shares one feed per fabric session between every page watching it (the run page and the chat pane on two devices make one feed); with nobody watching it stops asking within one ask (0.8 s), and the extension stops the screencast 1.2 s after the last ask: an unwatched run costs nothing.
- **The same picture as the live screenshot.** `GET /api/runs/{id}/screenshot` was never masked (it shows the page as it is on the node, to its owner), and the stream keeps that rule: **not masked**, refused by the fabric while a secret is asked for or a provider's value is being typed, and the extension keeps and captures no frame while a sensitive value is typed (and 0.3 s after). A frame is **never stored**: it lives in memory until the next replaces it, inline in the fabric's answer (never an artifact), with no operation event, and the fabric forgets the operation once answered. It is not the trace (masked, stored) and not the recording (opt-in, stored).
- **Beside the run, not in its way.** `live_frame` runs beside the session's other actions on the node (not in their order), so a long action does not freeze the picture and the picture never delays the run.
- **Older nodes.** An agent that does not name the `live_frame` capability, an extension that does not know the action, or an older control plane answer `unsupported`: the stream sends `fallback` and the page uses the screenshot every 2 s, as before. Nodes get the stream with `hexactra agent update`.
- **Bandwidth.** Measured in real headful Chrome (CI's "Run the live view test (real Chromium)" and the remote-control e2e): about 10 fps on a moving page at 1280 px, about 85–90 kB/s; a still page about 1 frame a second (a few tens of kB/s); a change on the page reaches the console in tens of milliseconds on the node's side. Expect roughly 50–300 kB/s per watched run, more for a 1920 px tab with a lot of motion.

## Where the time went (E58.27, #1278)

The run page and the export file (`timing`) split a run's time, from facts the server recorded (no model judges it):

| Part | From |
|---|---|
| Model thinking | `runs.model_ms`: the sum of each model call's latency (E54.0); "not measured" for a run from before it |
| Browser and tools | each action step's own `duration_ms` |
| Waiting for the site | the run's waits for a page to finish loading (`busy_wait` notes, E58.9) and the agent's `wait_for` and `wait_for_download`; two waits reported side by side count once |
| Waiting for you | the time the run was not running: a question, a takeover, a pause (`total - active_ms`) |
| Other | the rest of the running time: starting up, screenshots, saving |

**Live (#1355).** While a run works, its stream (`GET /runs/:id/stream`) sends `timing` in a `run` event every 10 s (`TIMING_MS`) and once more at the end. Between measures the page ticks the total each second and shows "Live · updates every 10 s"; before the first measure it shows a "Measuring…" card, so a working run never looks stuck.

The owner watching a still browser sees that it was waiting, mostly for the model. The page also names the slowest model the run used, the tier it
served and its seconds per call, from `runs.model_time` (calls and milliseconds per `provider:model`, added at each checkpoint; a run from before
it that used one model reads its totals). Above 8 s per call the model is called slow, and the policy editor warns under each tier whose model
averaged more than that in the owner's runs of the last 30 days (`GET /api/agent-policies/model-speed`): "runs with this policy will feel slow".

## The weekly run review (E59.7, #1298)

Runs → **Weekly review** (`/runs/review`) does every week what the owner and Claude once did by hand: read the runs, find the failure
patterns, propose the fixes. A job (`runs.weekly_review`, enqueued hourly) computes the review of the last complete week (Monday to Sunday in
the owner's profile time zone) on **Monday at 08:00 their time** (later if the console was down), stores it once per owner and week
(`run_reviews`), and in a week with runs sends one notification, `runs.weekly_review` (browser, push and email, on by default), with the top 3
findings and their one-line fixes.

Computed by deterministic rules (`src/run-insights/run-review.ts`) from **server-recorded facts only**: run rows, step rows (tool, ok,
duration, the step's own summary and redacted arguments, a handoff's question kind), the notification results (#1274), the recordings' frame
stats (#1289) and the run findings above. Never a step's `reasoning`, and no goal is copied into it (a goal is read only to tell a keep-alive
task). Benchmark runs are left out. It covers:

| Section | From |
|---|---|
| Failures and stop reasons by task | runs that failed or were cancelled, per task |
| Sign-in problems by site | per registrable domain of the run's last navigation: login and code cards, a code sent by text, saved-login lookups with no match, a saved login the site did not accept, emailed codes that could not be typed, minutes of loading after sign-in |
| Slowest steps | an action's own time, or a page's loading wait, over 5 s |
| Where the time went | the time split of #1278, summed: model, browser and tools, site, waiting for you, other |
| Repeated cards | runs that showed the same kind of card more than once |
| Notifications not delivered | handoff notifications with a channel `failed` or `throttled` |
| Recordings with gaps | ready recordings that stood still over 5 s, and failed ones |
| Health checks | keep-alive tasks (name or goal says keep-alive/session active; E59.2's setting when present) whose run failed, was cancelled, stalled, asked for a sign-in or a code, or took over 3× its task's median time |

Each finding has a fixed one-line fix and a link to where it is done; they are ranked by runs affected times how much the rule costs the owner.
An optional paragraph (AI feature `run_review`) reads only the computed review (no step text) and is absent when AI is off or the call fails.

API (`runs:read`, the caller's own): `GET /api/runs/reviews` (stored weeks), `GET /api/runs/reviews/{week|latest}`, `POST /api/runs/reviews`
(compute last week now, no notification), `GET /api/runs/reviews/{week}/export`: the review plus `datasets.runs.rows` and
`datasets.findings.rows` of the week, the run dataset's shape, so `node scripts/runs/analyze-dataset.mjs <file>` and the analyze-runs skill read
it as they are.

## What happened: run findings (E52.6, #1021)

`GET /api/runs/{id}/diagnostics` answers where a run spent effort it did not need, computed on read from its own step rows: no table, no cache and **no model** (`apps/api/src/run-insights/run-diagnostics.ts`, pure). The run page shows them under the outcome as **What happened**, once the run has ended, each with a link that scrolls the timeline to its steps. Permission `runs:read`; another user's run is a 404. At most 2,000 steps are read (`truncated: true` beyond).

| Code | Severity | When |
|---|---|---|
| `loop` | warn (info when each lap read something new) | A block of 1–8 actions that change the page repeated 3 times or more in a row, one other action allowed between laps. Up to 3 that do not overlap. `stepsSpent` counts every step in the range, reads included. |
| `selector_miss` | info; warn from 3 | Failed steps whose selector matched nothing (`no element matches …`), by selector (clipped to 120 characters). |
| `repeated_click` | warn | The same control (selector, position within 10 px, or the gate's label) clicked again within 12 steps with only reads between. Says so when a click reported no change (E52.3). |
| `observation_heavy` | info | From 20 steps, more than 2 reads (text, elements, scripts, looks) per action that changes the page. |
| `slow_start` | info | More than 30 seconds from the run's start to its first step. |
| `waited_for_owner` | info | The time between each question and its answer, and the number of questions. |
| `budget_pressure` | warn | A budget used to 80% or more (the same budget view as the run page). |
| `failures` | info | 3 or more failed actions. |
| `unknown_outcome` | warn | A step left in `intent` or `unknown` (E38.3). |

Findings read only server-recorded facts (the tool, its redacted arguments, ok, the summary, the phase), **never** `reasoning` (the model's own words). Every text is masked like the trace. Each code is a unit-tested rule (`test/run-diagnostics.spec.ts`); a diagnosis that throws answers no findings and never fails the run page.

### Across a task's runs: consistency (E52.7, #1022)

The task page's **Consistency** card (`GET /api/tasks/{id}/consistency`, [api-tasks-runs.md](api-tasks-runs.md)) puts a task's runs side by side: "Usually 35 steps; the longest of the last 5 took 124", the median and range of steps, cost and working time, the share that succeeded, and one bar per run with its first warning finding. Its label is `steady`, `varies`, `erratic` or "Not enough runs yet" (fewer than 3). Pure maths in `apps/api/src/run-insights/task-consistency.ts`; no model.

## Traces (OpenTelemetry)

With the telemetry slice on, every job of a run is one OpenTelemetry trace (E38.4, #585): the job, its chunks, each model call, each tool call, each fabric action and each question, in the deployment's own collector. The run keeps the ids: `GET /api/runs/{id}` has `traceId` (the latest job's; null before the first job and with the slice off), the run page shows it as a copyable **Trace id**, and the JSON export lists every job's in `run.traceIds` (the newest 100). A queued chat run holds the chat turn's trace id until its first job starts. The span tree, the attributes, how to find a run by id and what a trace never holds are in the operations runbook, [Reading a run's trace](runbooks/operations.md#find-a-runs-trace-and-read-it). A trace is telemetry, not the audit trail: the durable record is the steps above.

**Tool choice (E41.1).** Which tools a run reached for is measured by family: each tool span carries `hexactra.tool.family` (`browser`, `desktop`, `accounts`, `mcp:<connection id>`, `human`, `control`, ...), a job's root span `hexactra.run.families_offered` and `hexactra.run.families_used`, and the counter `app.runs.tool_calls{family, outcome}` counts calls by family (every MCP server is the literal `mcp`, so the label stays bounded) and outcome (`ok`, `error`, `refused` by a gate). The family of a tool is `toolFamilyOf` in `@marinoscar/hexactra-agent`.

## What is masked

A run's trace, its JSON export, its PDF report and the extension's screenshot masking hide sensitive text with one pattern table, so they cannot disagree. The table is `console/packages/shared/sensitive-patterns.js` (`@app/shared/sensitive-patterns`, version `SENSITIVE_PATTERNS_VERSION`); the API applies it with `maskSensitive(text)` and `maskValue(value)` (`apps/api/src/tasks/mask.ts`), and the extension reads a generated copy, `packages/contracts/sensitive-patterns.json` at the repository root (`node scripts/gen-sensitive-patterns.mjs` writes it; CI fails when it is stale). Masking hides text in what is shown and exported; it does not change what the model sees during a run.

The patterns are applied in this order, most specific first. A pattern with a check masks a match only when the checksum passes; a number that fails it can still be masked by a later pattern (a 9-digit number with no banking word nearby is masked by `digits`).

<!-- masked-patterns:start -->
| Order | Pattern | What matches | Check | Shown as |
|---|---|---|---|---|
| 1 | `token` | The console's and the fabric's credentials (`pat_`, `oat_`, `hxs_`, …), `Bearer …` values, JWTs, and `sk-…`, `key-…` style API keys | — | `[redacted token]` |
| 2 | `urlSecret` | The query and fragment of an `http(s)` URL (they can carry tokens); origin and path stay | — | `https://example.test/path (query removed)` |
| 3 | `email` | An email address | — | `o•••@example.test` |
| 4 | `iban` | An IBAN: country code, two check digits, 11 to 30 letters and digits (grouped by four or not), passing the mod-97 check | `mod97` | `GB•• •••• 3456` |
| 5 | `card` | A payment card number: 13 to 19 digits, plain or in groups split by spaces or dashes, passing the Luhn check | `luhn` | `•••• 4242` |
| 6 | `ssn` | A US Social Security number `ddd-dd-dddd`, and 9 digits after the words SSN or Social Security | — | `•••-••-6789` |
| 7 | `routing` | A US routing number: 9 digits passing the ABA checksum, after the words routing, ABA or RTN | `aba` | `•••••6789` |
| 8 | `account` | An account number: 6 to 17 digits after the words account, acct, checking, savings or IBAN, or after a "#" | — | `••••0659` |
| 9 | `phone` | A phone number: US forms (`(555) 123-4567`, `555-123-4567`, `+1 555 123 4567`) and international forms with a leading `+` | — | `•••-•••-6020` |
| 10 | `digits` | Any other run of 9 or more digits | — | `••••1234` |
<!-- masked-patterns:end -->

- Text a page already shortened, such as "checking ending 0659" or "phone ending 6020", is left as it is.
- Dates, times, prices, step numbers, CSS selectors and ids, UUIDs and run ids, and pixel sizes are not masked.
- **Names, addresses, balances and amounts are not patterns** and are not masked. Reports therefore say "masked", never "anonymised".
- Masking is deterministic and idempotent: masking masked text changes nothing.

The table above is generated from the pattern table; after changing a pattern (and bumping `SENSITIVE_PATTERNS_VERSION`), rewrite it and the extension's copy:

```bash
cd console/apps/api && UPDATE_MASK_DOCS=1 npx jest --config ./test/jest.config.js mask
node scripts/gen-sensitive-patterns.mjs   # from the repository root
```

## Exporting a run

One JSON file holds everything about a run that is safe to share (#542): for your own records, or to hand to a developer or a coding agent when something went wrong. It is always masked; there is no unmasked export, for any role.

```
GET /api/runs/{id}/export?format=json&screenshots=embed|none
```

(`format=pdf` answers the same run as a PDF report: [The PDF report](#the-pdf-report).)

- **Permission** `runs:read`, the owner only: `404 RUN_NOT_FOUND` for a run that is not yours, exactly as for one that does not exist.
- **Answer** the file itself, not the `{ data }` envelope: `Content-Type: application/json`, `Content-Disposition: attachment; filename="hexactra-run-<first 8 of id>-<yyyymmdd>.json"`, `Cache-Control: no-store`.
- **`screenshots=embed`** (the default) puts each stored trace picture in `steps[].screenshot.data` as base64; the pictures are already masked ([What a run records](#what-a-run-records)). **`screenshots=none`** keeps the picture facts (`moment`, `masked`, `note`, `contentType`) and leaves the images out.
- **Size.** A file over 50 MB answers `413 EXPORT_TOO_LARGE`: export it again with `screenshots=none`.
- **Rate limit.** 10 exports a minute per user, JSON and PDF together; the next answers `429 EXPORT_RATE_LIMITED` with `details.retryAfterS`.
- **A live run** (queued, running, waiting for you) exports what it has so far, with `partial: true`.
- **Recorded.** The audit event `runs.exported` (`runId`, `format`, `screenshots`, `bytes`, `partial`), the counter `app.runs.exported` (labels `format`, `screenshots`) and one log line `runs.export user=… run=… format=json screenshots=… bytes=… ms=…`. None of them carries the goal, the result or any step text.

The same file from the other clients: `hexactra runs export <id> [--no-screenshots] [-o <file>]` (writes the console's file name in the current directory and prints the path and size), `hx.runs.export(id, { screenshots })` in the SDK (example: `packages/sdk/src/examples/run-export.ts`), and the MCP tool `run_export` (below).

### The file

`type: "hexactra.run-trace"`, `formatVersion: 2` (version 2 added `findings`, #1047 and #1071; a version 1 file, with no `findings`, still validates). Its JSON Schema is `packages/sdk/run-trace.schema.json`, generated from the API's zod schema (`apps/api/src/tasks/run-trace.schemas.ts`); `apps/api/test/run-trace-export.spec.ts` fails when the two differ (`UPDATE_RUN_TRACE_SCHEMA=1` rewrites it), and `apps/api/test/run-export.db.spec.ts` validates a real export against it.

| Key | What it holds |
|---|---|
| `exportedAt`, `partial`, `console.version` | When, whether the run was live, and which console wrote it |
| `masking` | `applied: true`, the pattern table's `patternsVersion`, and `hits`: how many matches of each pattern were masked (patterns with none are left out) |
| `run` | `id`, `goal`, `status`, `stopReason`, `result`, `error`, `trigger`, `origin`, `client` (the AI app's name, never its grant), `taskId`, `taskName`, `conversationId`, `profile`, `traceIds` (the OpenTelemetry trace ids of the run's jobs, oldest first: [Traces](#traces-opentelemetry)), `host: { id, name }`, the three times, `confirmedActions` (#540) and `usage` (steps, model calls, tokens, cost, active time) |
| `outputs`, `outputsComplete` | What the run returned (E39.5, [api-tasks-runs.md](api-tasks-runs.md#task-outputs)): the task's outputs as they were when the run started, each with `key`, `label`, `type`, `required`, `sensitive`, `value`, `ok` and `note`; a sensitive value is `[hidden]`. `null` for a run without outputs; absent from a file written before they existed |
| `policy` | The agent policy as snapshotted at the run's start: `id`, `name`, `version`, `builtin`, `source`, `spec` |
| `budget` | The run budget: effective limits, use, percent, source, enforcement, `over` |
| `models` | The tiers the run used, in order, with their model; `calls` is the run's model calls when it used one tier, `null` when it used several (calls are counted per run) |
| `steps` | Every step: `seq`, `at`, `kind`, `action`, `args`, `ok`, `summary`, `reasoning`, `durationMs`, `question` (the question it asked or answered, with the answer's outcome, channel and time), on a handoff step that asked `notified` (what the owner's notification did, E58.26: `{ at, channels: { browser, push, email } }`, each `sent`, `throttled`, `failed` or `off`; absent until the dispatch settled) and `screenshot` (`moment`, `masked`, `note`, `contentType`, `bytes`, and `data` with `screenshots=embed`) |
| `run.usage.markCoverage` | E55.5 (optional): what the numbered marks covered over the run's page screenshots, counts only (`shots`, `marks`, `unnamed`, `capped`, `deep`, `crossFrames`, `namedByChrome`); absent for a run from before they were counted |
| `run.usage.modelMs`, `run.usage.modelsServed` | E54.0 (optional, so the file stays version 2): how long the run waited for the model, measured per call, and which models served it; absent for a run from before they were recorded |
| `findings` | Version 2: the run's findings ([What happened](#what-happened-run-findings-e526-1021)): the same rules, first 2,000 steps and masking as `GET /api/runs/{id}/diagnostics`, so the file says what went wrong without the console. Absent in a version 1 file |
| `calls` | E64.17 (optional, so the file stays version 2): the phone calls the run placed, oldest first, as `GET /api/runs/{id}/calls` has them (`toMasked` is the number's last 4 digits; never the full number or its hash), each with its masked call transcript `turns` (`seq`, `speaker`, `text`, `at`; the first 2,000, `turnsOmitted` counts the rest). Never the audio or a link to it. Absent for a run without a call; `run_export` drops the turns with the reasoning (`truncation.callTurnsDropped`) |
| `chat` | The messages of the run's conversation (a chat run): `seq`, `role`, `kind`, `text`, `at`; the newest 1,000. Empty for any other run |

**Masked at export time.** Every string in the file goes through `maskValue` ([What is masked](#what-is-masked)) when the file is built, so a run recorded before masking existed is masked too. Step arguments are the stored, already redacted ones, masked again.

**Never in the file:** `runs.transcript` (the model's working memory), any token or cookie, the value of a `secret` or `credentials` answer or of a withheld answer, the grant or the limits of an AI app (#464), a screenshot's object key, another user's data, and the node's enrollment data (the host is its id and name only).

### From an AI assistant: `run_export`

The MCP tool `run_export` (title "Export a run's trace", scope `runs:read`, read-only) returns the same file **without images** as structured content. To fit the tool result size limit ([mcp.md](mcp.md)), it first sets every step's `reasoning` to `null`, then leaves out the oldest steps, and only once no step is left the oldest chat messages, and says so: `truncated: true` and `truncation: { reasoningDropped, stepsOmitted, chatOmitted }`. The result is marked untrusted (step summaries and the result come from web pages) and passes the same secret redaction as every tool.

### For code in this repository

`RunTraceService.build(userId, runId, { screenshots, maxBytes? })` (`apps/api/src/tasks/run-trace.service.ts`, exported by `TasksModule`) is the one builder of the trace: the JSON file here and the PDF report read it. It returns a `RunTrace` (`run-trace.schemas.ts`), reads the run through `prisma.forUser`, and refuses with `413 EXPORT_TOO_LARGE` as soon as the embedded images pass `maxBytes`. `exportJson` adds the rate limit, the audit event, the counter and the log line.

## Exporting runs as a dataset

Many runs in one file, for analysis in a spreadsheet, a notebook or by a coding agent (E53.3, #1071): "which steps do my failed runs spend their effort on?". It is a source of the platform's exports slice, so the file is made by a queue job, stored, and fetched through a short-lived signed link.

```
POST /api/exports   { "source": "run-dataset", "format": "json" | "csv" | "xlsx", "request": { … } }   → 202 { id, status: "pending" }
GET  /api/exports/{id}                                                                         → status; while ready, download { url, expiresAt }
hexactra runs dataset export [--from 7d] [--to 2026-06-30] [--status finished|succeeded|failed|cancelled|all] [--task <name|id|none>] [--stop-reason …] [--trigger …] [--steps] [--format json|csv|xlsx] [-o file]
hexactra runs dataset status <export id> [--json]
hx.runs.dataset(request, { format }) / hx.runs.datasetStatus(id)          (example packages/sdk/src/examples/run-dataset.ts)
```

- **The request** (all optional): `from`, `to` (days, `YYYY-MM-DD`, in your time zone; `to` is inclusive), `status` (`finished`, the default, or one status, or `all`), `taskId` (or `none`), `stopReason` and `trigger` (comma-separated, as the list's), `includeSteps` (default `false`). The filter is the runs list's (`runWhere`), so the file holds exactly what `GET /api/runs` lists for it, newest first, **5,000 runs at most**. Benchmark runs are left out unless `trigger=benchmark`. An unknown value answers `400`.
- **The tables.** `runs`: one row per run (`run_id`, times, `status`, `stop_reason`, `trigger`, `origin`, `task_id`, `task_name`, `policy_id`, `policy_name`, `policy_version`, `tier`, `escalations`, `recoveries`, `steps`, `model_calls`, `model_ms` (the model time, measured since E54.0; empty before), `models` (the `provider:model`s that served it, comma-separated), the mark coverage counts (E55.5: `mark_shots`, `marks`, `unnamed_marks`, `capped_shots`, `deep_marks`, `cross_frames`, `named_by_chrome`; empty before), input, cached, output and total tokens, `cost_usd`, `cost_known`, `working_ms`, `wall_ms`, and the masked `goal`, `result` and `error`). `findings`: one row per finding of a run, as [What happened](#what-happened-run-findings-e526-1021) computes it (`run_id`, `code`, `severity`, `title`, `detail`, `seq_from`, `seq_to`, `steps_spent`). `steps` (with `includeSteps`): one row per step (`run_id`, `seq`, `kind`, `action`, `ok`, `phase`, `duration_ms`, `created_at`, and the masked `summary`, `args` as JSON text, and `reasoning`). JSON holds `datasets.<table>` with its `columns` and `rows`; CSV is a zip of one file per table; XLSX one sheet per table.
- **Masked like the trace.** Every text passes the same pattern table (`maskSensitive`; the goal also `maskRunGoal`). Never a screenshot, a recording, `runs.transcript`, a secret or sign-in value, a token or an object key: none is read. `run-dataset.db.spec.ts` plants a card number in every text field and finds none in the file.
- **Your runs only, for every role.** The source is `scope: user` and every query filters on the requester. An administrator's cross-user view is the statistics of #1070 (aggregates), never another person's runs.
- **Limits, audit and the link** are the exports slice's: at most 3 exports in progress per account (`429` beyond), the file kept 7 days, the download link valid 5 minutes, an audit event when the file is made (source, format, row counts and size; never a value), and an `export.ready` notification. The CLI fetches the signed link without your token; `runs dataset status` never prints the link.
- **`round_states`** (with `includeSteps`, and only when one of the runs kept [the masked round record](#the-masked-round-record-e623-1398); without one the file is exactly as before): one row per model round (`run_id`, `round`, `seq`, `tier`, `url`, `plan_item_id`, `plan_item`, `shown`, `marks`, `created_at`), masked again on the way out.
- **Code.** `apps/api/src/run-insights/run-dataset.source.ts` (registered in `apps/api/src/platform/exports/app.export-sources.ts`); tested through the platform's own JSON and CSV writers in `apps/api/test/run-dataset.db.spec.ts`.

## The masked round record (E62.3, #1398)

The run dataset records what each step did, not what the agent **saw** when it chose it. The offline replay of a decision backend (epic E62, [decision record](decisions/decision-model.md)) needs that: it asks the backend the same question the round put to the model and compares its pick with the step the model took. So an owner can opt in to a masked record of each round.

- **The switch.** Settings → Cost and history → **Run history**: **Help improve the agent: keep a masked record of what the agent saw**. Off by default. It is `captureRounds` in the `decisionModel` namespace of the user's settings (`PATCH /api/user-settings { "decisionModel": { "captureRounds": true } }`); the namespace's merge changes only the keys a patch names, so the decision model's other user settings (E62.15) are kept. Read in `apps/api/src/decision-model/capture.settings.ts`. Switching it off stops the record; it deletes nothing (the rows go with their runs).
- **What is kept**, in `dm_round_states`, one row per model round of the owner's runs while the switch is on:
  - `marks`: the mark list exactly as the round's input listed it (the browser toolset's `describeView`), with two changes: a field's mark (an input, a text area, a select or a text box) keeps its name, kind, placeholder and state but never its text, which can be what the field holds; and the address on its first line has no query. A round that sent no new screenshot because the page had not changed (E54.3) keeps the last one's marks with `shown: false`.
  - `url`: the page's address without its query, fragment or credentials.
  - `plan_item_id`, `plan_item`: the [plan](runner.md) item in progress (`doing`), or none. The model's own words: data.
  - `tier`: the tier the round ran on.
  - `round` and `seq`, **the join key** to `run_steps`: `round` is the run's round counter (unique per run) and `seq` the sequence the round's first step takes, so the steps that followed round *r* are those with `seq` from round *r*'s `seq` up to round *r + 1*'s, exclusive (a round that recorded nothing has no step at its `seq`).
- **Masked like the trace.** Every text passes the trace's pattern table (`maskSensitive`) before it is stored, after the inspector's own masking of the marks (E37.6, E55.2). Never a screenshot, a typed value, a secret or a field's value. A password printed as plain words in a page's text is not something a pattern can recognise; it is no more and no less visible here than in the model's input. `round-states.db.spec.ts` plants a card number and an email in a page's labels, a password in a field and a query in the address, and finds none of them in the rows or the export.
- **Kept with the run.** The rows are deleted with their run (by hand, by filter, and so by the [retention](#retention) job) and with their user; the user-owned data registry lists the table (purge: delete; export: include).
- **Off is byte-identical.** With the switch off nothing is built or called: the harness's `RoundStatePort` is not bound and `runner-characterisation.db.spec.ts` passes unchanged. With it on, the run is the same run: a failing write is logged once and never changes it.
- **Benchmarks.** An isolated benchmark trial never reads the owner's switch; it keeps the record only when its benchmark asked for it (`captureRounds` in the trial's context, written by the server's run starter).
- **Code.** The harness's port `RoundStatePort` (`packages/hexactra-agent/src/ports/round-state.ts`), called once per round by `runLoop` before the model call; the browser toolset's `roundStateView` (`packages/hexactra-browser-agent/src/round.ts`); the host's binding `apps/api/src/runner/host/round-states-port.ts`.

## The PDF report

A clean, printable record of one run (#543): what was asked, what the agent did step by step, what it asked you and what you answered, the screens at the key moments, and how it ended. Keep it, or send it to someone. It is masked exactly like the JSON file, always.

```
GET /api/runs/{id}/export?format=pdf&screenshots=embed|none&paper=a4|letter
hexactra runs export <id> --pdf [--no-screenshots] [--paper letter] [-o <file>]
```

![Page 1 of a generated run's report: the cover block, the outcome with the confirmed step, the questions and answers](images/run-report-page1.png)

- **Same route, same rules** as the JSON file: permission `runs:read`, the owner only (`404 RUN_NOT_FOUND` otherwise), the same rate limit, `413 EXPORT_TOO_LARGE` past 50 MB of screenshots, the audit event `runs.exported` (`format: "pdf"`, `screenshots`, `paper`, `partial`), the counter `app.runs.exported` with `format=pdf` and the log line `runs.export user=… run=… format=pdf screenshots=… paper=… bytes=… ms=…` (written when the file has been sent).
- **Answer** `Content-Type: application/pdf`, `Content-Disposition: attachment; filename="hexactra-run-<first 8 of id>-<yyyymmdd>.pdf"`, `Cache-Control: no-store`, streamed.
- **One source.** The report is rendered from the masked trace that `RunTraceService.build` returns for the JSON file. There is no second query and no second masking: what the JSON hides, the report hides.
- **`screenshots=none`** renders the report without any image. **`paper`** is `a4` (the default) or `letter`; margins are 18 mm.
- **A live run** prints a "Run in progress: partial report" banner at the top.

What it holds, in order:

1. **Cover block** (top of page 1): the Hexactra mark and "Run report", the goal as the title, an outcome chip (Succeeded, Failed, Stopped, Ended after a confirmed step, In progress) and the facts: started, finished, duration (and working time), started from (chat, a task, a schedule, an AI app, the console), node, browser profile, policy and models, steps, model calls and cost ("at least" when part of the run could not be priced).
2. **Outcome**: the stop reason, the result and the error in full; a boxed note listing every step you confirmed that the run carried out (#540).
3. **What happened** (#1047): the run's findings, warnings first, each with the steps it is about ("Warning: The run went round in a loop (steps 3 to 9)."); "Nothing in the steps points to wasted effort." when there are none. Left out for a live run and a version 1 trace.
4. **Questions and answers**: every request to you in order, with its time, what was asked, the answer (Allowed, Declined, Provided, the chosen option; a secret or withheld value prints "Provided (not recorded)"), where it was answered (console, notification, inbox) and how long it waited.
5. **Budget**: used, limit and percent of each budget; a chat run's limits are marked "not enforced (chat run)" (#537).
6. **Timeline**: every step with its number, time, the step's summary and its duration. Failed steps are red and start with "✗ Failed:", so they read in greyscale too; two or more page observations in a row fold into one line ("54–55. Observed the page (2 steps)"), as on the run page; the agent's stated reason is a smaller "Why:" line; your guidance is a call-out. A key-moment screenshot follows its step with a caption ("Step 57 · the screen when the agent asked for confirmation · 2 areas masked"), scaled to the page width and never split across pages; a key moment without a picture says why in the caption.
7. **Footer on every page**: the run id (first 8), "Page x of y", the export time and "Sensitive data masked. Not a bank or legal record."

Times are UTC. The PDF's metadata is title "Run report: <goal, 80 characters>" and author "Hexactra" (never your email); text is selectable, and each section is a bookmark in the reader's outline.

**How it is made.** `apps/api/src/tasks/run-report.pdf.ts`: `buildReportDefinition(trace, { paper, screenshots })` is pure and returns the [pdfmake](https://github.com/bpampuch/pdfmake) document (snapshot-tested in `apps/api/test/run-report-pdf.spec.ts`); `renderPdf(definition)` lays it out and returns a stream. pdfmake is pure JavaScript (on pdfkit): no browser in the API image. The font is Inter (the web app's text face; SIL Open Font License 1.1, which allows embedding), vendored in `apps/api/assets/fonts/` with its licence; every URL and local file access is refused at render time, so nothing is fetched. A JPEG wider than 1,600 px is re-encoded at 1,600 px before it is embedded (jpeg-js); a PNG is embedded as stored. A run of 500 steps with 40 pictures renders in about 1.5 s in the test suite (bound: 10 s, 300 MB). Glyphs Inter lacks (for example CJK text copied from a page) print as empty boxes: the report is English only.

## Sample data for development

```bash
npm run seed:runs --workspace=api -- --user you@example.test --count 5000
```

Creates five tasks ("Seed task 1" to "Seed task 5", reused on the next call) and that many finished runs for an existing user: mixed statuses and stop reasons, spread over 120 days, each with 3 to 10 steps, a cost and an agent policy (mostly `builtin:balanced`). It reads the database from `POSTGRES_*` like the `prisma:*` scripts and refuses to run with `NODE_ENV=production`.

## For code in this repository

`runFilterSchema` (`apps/api/src/tasks/runs.schemas.ts`) is the one definition of "which runs", and `runWhere(filter)` (`apps/api/src/tasks/runs.query.ts`) turns it into the database condition. Anything that acts on "the runs this filter shows" builds its condition with `runWhere` and runs it through `prisma.forUser({ userId })`, so a list and an action on it cannot disagree.

`RunDeleteService` (`apps/api/src/tasks/run-delete.service.ts`, exported by `TasksModule`) is the one place runs are deleted. `deleteMatching(userId, filter, { createdAtOrBefore?, mode? })` deletes every finished run that matches, with no size limit: call it from a queue job. `deleteByIds(userId, ids, { mode? })` takes any number of ids. Both skip live runs and are safe to repeat. A new table or column that holds a run id must cascade or be cleared there; `apps/api/test/run-relations.spec.ts` fails until it is.

## In the OpenAPI document and the SDK

`GET /api/runs` is documented with its array answer, so code typed against the earlier contract keeps compiling. The page shape is the `RunPageResponseDto` schema (`components['schemas']['RunPageResponseDto']` in `@hexactra/console-sdk`): cast the data to it when you send `envelope=1`. The counts are `RunCountsResponseDto`.

`POST /api/runs/delete` documents both answers: `RunsDeletedResponseDto` (200) and `RunsDeleteQueuedResponseDto` (202); its body is `DeleteRunsDto`. The SDK wraps them as `hx.runs.delete(id)` and `hx.runs.deleteMany(...)`, and a page of runs as `hx.runs.list(...)`; the CLI has `hexactra runs delete <id>` and `runs delete --older-than <days>`. An MCP tool that deletes runs does not exist, on purpose ([api-tasks-runs.md](api-tasks-runs.md#client-parity)).

The retention routes answer `RetentionSettingsResponseDto`, `RetentionPreviewResponseDto` and `RetentionApplyResponseDto`. `RunRetentionService` (`apps/api/src/tasks/run-retention.service.ts`, exported by `TasksModule`) holds the one query that decides which runs a rule deletes; `preview` and `apply` both use it.
