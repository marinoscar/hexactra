# Tasks, schedules, runs and Home: the API behind the console's pages

Every route epic E32 (#418) added or changed, with its parameters, answers, permission and error codes, and what the other clients (CLI, TUI, MCP, SDK) do with it. All routes are under `/api`, answer `{ "data": … }`, need a signed-in caller (an access token or a personal access token in `Authorization: Bearer`) and only ever read or change the caller's own data: another user's task or run answers `404`. An error is `{ statusCode, code, message, details? }`; `code` is stable.

The per-endpoint reference is the OpenAPI document the API serves (`/api/docs`, `/api/openapi.json`). This page and that document are checked against each other: see [How this page was checked](#how-this-page-was-checked). Runs have their own, longer reference in [runs.md](runs.md); the pages that use these routes are described in [README, Using the console](../README.md#using-the-console).

## Every route

| Route | What it does | Permission | Answers | Error codes |
|---|---|---|---|---|
| `GET /runs` | The runs, newest first. `envelope=1` answers a page `{ items, nextCursor }`; without it, the array it always returned. Filters: `status`, `state`, `taskId`, `trigger`, `from`, `to`, `q`, `stopReason`, `policyId`; paging: `cursor`, `limit`, `order` ([runs.md](runs.md#get-apiruns)) | `runs:read` | `200` | `400 BAD_REQUEST`, `INVALID_FILTER`, `INVALID_CURSOR` |
| `GET /runs/counts` | How many runs match the same filters (all but `status` and `state`): `{ total, live, byStatus, costUsd, costKnown }` ([runs.md](runs.md#get-apirunscounts)) | `runs:read` | `200` | `400 BAD_REQUEST`, `INVALID_FILTER` |
| `GET /runs/stats` | How the runs that match the list's filters behaved: counts per status, the success rate, cost per successful run, and the distribution (`n`, `sum`, `mean`, `min`, `p50`, `p90`, `max`) of working time, wall time, steps, model calls, tokens and cost over the finished runs, overall and per `groupBy` (`none`, `task`, `policy`, `stopReason`, `status`, `trigger`, `origin`, `tier`, `day`, `week`; `tz` for the days) ([runs.md](runs.md#get-apirunsstats)) | `runs:read` | `200` | `400 BAD_REQUEST`, `INVALID_FILTER` |
| `GET /admin/runs/stats` | The same statistics over every user's runs, aggregates only: `groupBy` also takes `user`; another user's task is labelled by id, never by name; `q` is refused; audit event `runs.stats_admin_read` ([runs.md](runs.md#get-apirunsstats)) | `run_stats:read_all` | `200` | `400 BAD_REQUEST`, `INVALID_FILTER`, `403` |
| `GET /runs/:id/export` | The run as one masked JSON trace file, `hexactra.run-trace` version 2, with its findings (`format=json`; `screenshots=embed` (default) or `none`), sent as an attachment, not in the `data` envelope ([runs.md](runs.md#exporting-a-run)); `format=pdf` (with `paper=a4` or `letter`) answers the PDF report instead ([runs.md](runs.md#the-pdf-report)) | `runs:read` | `200` the file (`application/json` or `application/pdf`) | `400 BAD_REQUEST`, `404 RUN_NOT_FOUND`, `413 EXPORT_TOO_LARGE`, `429 EXPORT_RATE_LIMITED` |
| `POST /runs/:id/pause` | Pause a run: sets `pauseRequested`; a running run pauses before its next action, one waiting for a person once its question is answered ([runs.md](runs.md#pause-and-resume-e382)) | `runs:write` | `200`, the run | `404 RUN_NOT_FOUND`, `409 RUN_FINISHED`, `409 RUN_NOT_PAUSABLE` |
| `POST /runs/:id/resume` | Resume a paused run: it is queued again and a job with the reason `resumed` starts | `runs:write` | `200`, the run | `404 RUN_NOT_FOUND`, `409 RUN_NOT_PAUSED` |
| `DELETE /runs/:id` | Delete one finished run, with its steps and questions ([runs.md](runs.md#deleting-runs)) | `runs:delete` | `204` | `404 RUN_NOT_FOUND`, `409 RUN_LIVE` |
| `POST /runs/delete` | Delete a list (`{ ids }`, 1 to 500) or every finished run a filter matches (`{ filter, expectedCount? }`) | `runs:delete` | `200 { deleted, costUsd, skippedLive, notFound }`; `202 { jobId, matched, costUsd }` when a filter matches more than 500 | `400 BAD_REQUEST`, `INVALID_FILTER`, `409 COUNT_CHANGED` |
| `GET /runs/retention` | The caller's retention rule ([runs.md](runs.md#retention)) | `runs:delete` | `200 { keepDays, keepPerTask, keepFailedDays, saved, maxKeepDays, floorHours }` | |
| `GET /runs/retention/preview` | What the limits given (`keepDays`, `keepPerTask`, `keepFailedDays`; each optional) would delete now. It does not read the saved rule | `runs:delete` | `200 { wouldDelete, finished, oldestKept, costUsd, maxKeepDays, capped, floorHours }` | `400 BAD_REQUEST` |
| `POST /runs/retention/apply` | Apply the caller's saved rule now, as a queue job | `runs:delete` | `202 { jobId }` | |
| `GET /tasks` | The tasks. `envelope=1` answers a page `{ items, nextCursor, total }`; `include=summary` adds each task's schedules, last run and counts; `q`, `filter`, `policyId`, `sort`, `limit`, `cursor` | `tasks:read` | `200` | `400 BAD_REQUEST`, `INVALID_TASK_CURSOR` |
| `GET /tasks/:id` | One task; `include=summary` as above | `tasks:read` | `200` | `404 NOT_FOUND` |
| `POST /tasks` | Create a task, with optional `schedules[]` (at most 10) in the same transaction | `tasks:write` | `201`, the task with its `summary` | `400 BAD_REQUEST`, `INVALID_CRON`, `INVALID_TIMEZONE`, `CRON_TOO_FREQUENT`, `POLICY_REF_INVALID` (`details.path` names the schedule) |
| `PUT /tasks/:id/schedules` | Replace the task's schedules: update by `id`, create without, delete the unlisted | `tasks:write` | `200`, the task with its `summary` | the four schedule codes above, `400 SCHEDULE_NOT_IN_TASK`, `404 NOT_FOUND` |
| `POST /tasks/:id/schedules/pause` | Disable every schedule of the task | `tasks:write` | `200`, the task with its `summary` and `skipped` | `404 NOT_FOUND`, `409 NO_SCHEDULES` |
| `POST /tasks/:id/schedules/resume` | Enable every schedule of the task and compute the next firings | `tasks:write` | `200`, as above | `404 NOT_FOUND`, `409 NO_SCHEDULES` |
| `GET /tasks/:id/mail-triggers` | The task's email triggers (E39.8, [connections.md](connections.md#start-a-task-from-an-email-e398)): rules, account, status, runs today | `runs:read` | `200` | `404 TASK_NOT_FOUND` |
| `POST /tasks/:id/mail-triggers` | Start the task when a matching email arrives; `match.from` is required | `runs:write` | `201` | `400 MAIL_TRIGGER_CONNECTION_INVALID`, `MAIL_TRIGGER_INPUTS_INVALID`, `MAIL_TRIGGER_POLL_TOO_FAST`, `409 MAIL_TRIGGER_LIMIT` |
| `PATCH /mail-triggers/:id`, `DELETE /mail-triggers/:id` | Change, switch on or off, delete | `runs:write` | `200`, `204` | `404 MAIL_TRIGGER_NOT_FOUND` |
| `POST /mail-triggers/:id/test` | The last 5 matching messages (subjects cut to 60 characters) and whether each would start a run; starts nothing | `runs:write` | `200` | `409 MAIL_TRIGGER_CONNECTION_UNAVAILABLE` |
| `POST /tasks/:id/batches` | Run the task once per row of values, one run after another (E51.1, [Batches](#batches)); starts at once | `runs:write` | `201`, the batch | `400 BATCH_TOO_SMALL`, `BATCH_TOO_LARGE`, `BATCH_SENSITIVE_PARAMETER`, `INVALID_INPUT`, `BATCH_INPUTS_MISSING`, `BATCH_DUPLICATE_ROW` (each with `details.rows`), `409 BATCH_LIVE` |
| `GET /tasks/:id/batches` | The task's batches, newest first (`limit`, `cursor`) | `runs:read` | `200 { items, nextCursor }` | `404 TASK_NOT_FOUND` |
| `GET /batches/:id` | A batch with its rows (values masked), each row's run and the first 300 characters of its result | `runs:read` | `200` | `404 BATCH_NOT_FOUND` |
| `POST /batches/:id/start` | Start a batch waiting for review (a chat's); `{ rows? }` are the rows to keep | `runs:write` | `200`, the batch | `400 BATCH_NO_ROWS`, `BATCH_UNKNOWN_ROW`, `409 BATCH_NOT_IN_REVIEW` |
| `POST /batches/:id/cancel` | Cancel a batch: its live run is stopped through the run's own cancel, the rows not started are skipped | `runs:write` | `200`, the batch | `404 BATCH_NOT_FOUND` |
| `GET /mail-triggers/:id/events` | What the trigger did with each message it saw | `runs:read` | `200` | `404 MAIL_TRIGGER_NOT_FOUND` |
| `GET /tasks/:id/outputs` | What the task's finished runs returned, newest first, keyset paged (`limit` 1 to 100, default 20; `cursor`): `{ columns, items: [{ runId, status, createdAt, finishedAt, outputsComplete, values }], nextCursor }` ([Task outputs](#task-outputs)) | `runs:read` | `200` | `400 INVALID_CURSOR`, `404 TASK_NOT_FOUND` |
| `GET /tasks/:id/export` | The task as a `hexactra.task` JSON file (version 1), sent as an attachment named after the task, not in the `data` envelope ([below](#export-and-import-a-task-1257)) | `tasks:read` | `200`, the file | `404 TASK_NOT_FOUND` |
| `POST /tasks/import` | A task file as a new task: a taken name gets " (imported)", schedules and deliveries come in switched off | `tasks:write` | `201 { taskId, name, notes, deliveries }` | `400 TASK_FILE_INVALID` (with `details.path`), `TASK_FILE_VERSION`, and the task form's codes |
| `GET /tasks/:id/deliveries` | What the task sends when a run ends (E39.6), in order: email with the PDF report, signed webhook, spreadsheet row, files in a folder. Email recipients show where each stands (`own`, `confirmed`, `unconfirmed`, `unsubscribed`). Never a secret ([deliveries.md](deliveries.md)) | `runs:read` | `200`, an array | `404 TASK_NOT_FOUND` |
| `POST /tasks/:id/deliveries` | Add one (at most 10): `{ kind, config, enabled?, when?, position? }`. A webhook answers its `signingSecret` once | `runs:write` | `201` | `400 INVALID_DELIVERY` (`details.issues`), `409 RECIPIENT_NOT_CONFIRMED` (`details.addresses`), `422 RECIPIENT_LIMIT`, `422 TOO_MANY_DELIVERIES` |
| `PATCH /tasks/:id/deliveries/:deliveryId`, `DELETE ...` | Change one (the kind never changes; `config` is the whole new one) or remove it | `runs:write` | `200`, the delivery; `204` | as above, `404 DELIVERY_NOT_FOUND` |
| `POST /tasks/:id/deliveries/:deliveryId/test` | Send a clearly marked TEST with sample values to the delivery's destination; no run is read. A failure is `200 { ok: false, code, message }` | `runs:write` | `201 { ok, code, message, detail }` | `429 DELIVERY_TEST_RATE_LIMITED` |
| `GET /runs/:id/deliveries` | What was sent for the run: status, attempts, a closed `errorCode` with a fixed `errorText`, safe `detail`. Never content | `runs:read` | `200`, an array | |
| `POST /runs/:id/deliveries/:runDeliveryId/retry` | Retry a delivery that failed, or one stuck sending or pending | `runs:write` | `201`, the entry | `404 RUN_DELIVERY_NOT_FOUND`, `409 DELIVERY_NOT_RETRYABLE` |
| `GET /delivery-recipients`, `POST /delivery-recipients` | The addresses you confirmed; confirm one (`{ address }`): your explicit yes, recorded with the time | `runs:read`, `runs:write` | `200`; `201` | |
| `GET /reports/:token` | **No session.** A run's masked PDF by a signed 7-day link (`reportUrl`); `Cache-Control: private, no-store` | the token | `200 application/pdf` | `404 REPORT_LINK_INVALID` (expired, altered, another user's, deleted: all the same) |
| `GET\|POST /deliveries/unsubscribe/:token` | **No session.** The page behind the unsubscribe link of a run report email (the button is the `POST`) | the token | `200` HTML | `404` |
| `GET /tasks/:id/stats` | The task's run statistics for `days` (7 to 90, default 30) | `runs:read` | `200 { days, timezone, totals, avgDurationSeconds, p95DurationSeconds, avgSteps, avgCostPerSuccessUsd, series, stopReasons }` | `400 BAD_REQUEST`, `404 NOT_FOUND` |
| `POST /schedules/preview` | What `{ cron, timezone?, count? }` means and when it fires next. Saves nothing | `tasks:read` | always `200`: `{ valid: true, cron, timezone, description, next, intervalSeconds }` or `{ valid: false, code, message }` | inside the answer: `INVALID_CRON`, `INVALID_TIMEZONE`, `CRON_TOO_FREQUENT` |
| `GET /schedules/defaults` | The time zone a new schedule gets: `{ timezone, source }` | `tasks:read` | `200` | |
| `GET /home/summary` | Questions, live runs, next firings, recent runs, the week and the machines in one read (the web app reads its next firings for Runs → Scheduled next) | a sign-in; each block needs its own permission | `200 { generatedAt, timezone, needsYou, liveRuns, upcoming, recentRuns, week, fleet, counts }` | |

Changed, not new: `POST /schedules` takes `timezone` as optional (the [time zone rule](#the-time-zone-rule)), every schedule answer carries a `description` in words, and a task holds at most 10 schedules (`409 SCHEDULE_LIMIT`). `maxSteps`, `maxMinutes` and `model` on a task are deprecated: a run's limits and models come from its [agent policy](../README.md#agent-policies), and the web app never sends them.

**The Knowledge Graph** (E46, experimental, off by default) adds `GET /tasks/:id/kgraph` (`kgraph:read`) and `PUT /tasks/:id/kgraph` (`kgraph:write`, `{ mode: "off" | "learn" | "reuse" }`, `409 KGRAPH_OFF` while the deployment's or the caller's switch is off), and its own routes under `/kgraph`. Nothing in the task and run routes above changes shape for it: a task's mode lives in `kg_task_settings`, not on the task, and `POST /tasks/:id/runs` has no "AI only this time" field yet. Phase 5 (the everyday switch for chats and one-off runs, and site facts) changes no task, chat or run route either: the switch is the user setting `kgraph.everyday`, and the facts have their own routes under `/kgraph/sites`. The routes, and what a replay does to a run: [knowledge-graph.md](knowledge-graph.md#api).

**What agent policies add to these routes** (E31; listed here because E32's pages show them):

- `GET /runs` and `GET /runs/counts` filter by `stopReason` (`budget` is every `budget_*` reason) and `policyId`, each run row carries `policy`, `costUsd`, `costKnown`, `modelCalls`, `stopReason` and `currentTier`, and the counts carry the matching runs' `costUsd` and `costKnown`.
- The delete answers and the retention preview carry `costUsd`: the recorded spend of the runs deleted, or that would be.
- A schedule in `schedules[]` (and on `POST`/`PATCH /schedules`) takes `policyId`: its runs use that policy instead of the task's.
- A task's `summary.policy` is the policy a run started now would use: `{ id, name, builtin, isDefault }`.
- `GET /tasks/:id/stats` carries `totals.costUsd`, `totals.costKnown`, `avgCostPerSuccessUsd` and `stopReasons` (`[{ reason, count }]`).
- `GET /home/summary`: a live run's `policyName`, `currentTier`, `startTier`, `budgetPercent` and `budgetWarnPercent`; a finished run's `stopReason`, `costUsd` and `costKnown`; the week's `costUsd`, `costKnown`, `budgetStops` and `stalled`.

**Deleting runs removes more than the runs.** Their cost and stop-reason history leaves task spend (`spend30d`, the statistics) and the alert counts that read runs. Retention never deletes a run inside the window an enabled alert rule reads ([README, Run history and retention](../README.md#run-history-and-retention)).

## Tasks and schedules

### The task list: `GET /api/tasks`

Needs `tasks:read`. With no parameter it returns every task, newest first, as an array (unchanged). All parameters are optional:

| Parameter | Meaning |
|---|---|
| `envelope=1` | Return a page, `{ items, nextCursor, total }`, instead of an array. `total` counts the tasks that match the filters, on every page. |
| `include=summary` | Add a `summary` to each task: its `schedules` (each with a `description` such as "Monday to Friday at 09:00" and its `policyId` override), `scheduleState` (`none`, `active`, `paused`, `partial`), `nextRunAt`, `lastRun`, `liveRunId`, `runCounts` (`total`, and `last7d` by outcome) and `policy` (the policy a run started now would use). Also on `GET /api/tasks/:id?include=summary`. |
| `q` | Case-insensitive text in the name or the goal (1 to 200 characters). |
| `filter` | `scheduled` (an enabled schedule), `paused` (schedules, none enabled), `unscheduled`, `failing` (a schedule failed 3 times in a row, or the last run failed), `never_run`. |
| `policyId` | Tasks whose own policy is this one; `default` is the tasks that follow your default policy. |
| `sort` | `created_desc` (default), `name_asc`, `last_run_desc`, `next_run_asc` (no next run: last), `spend_desc` (cost of the last 30 days). |
| `limit`, `cursor` | 1 to 100 (50 with `envelope`). `cursor` is the previous page's `nextCursor`: opaque, do not parse it, and valid only with the same `sort` (`400 INVALID_TASK_CURSOR` otherwise). |

A page costs the same number of database queries whatever its size. `created_desc` and `name_asc` page by keyset; the three computed sorts page by an offset inside the cursor, because their sort key moves whenever a run starts.

### A task with its schedules

`POST /api/tasks` takes an optional `schedules` list (at most 10; each `{ cron, timezone?, enabled?, concurrency?, policyId? }`). The task and its schedules are created in one transaction. One invalid schedule fails the whole request with `400`, a typed `code` (`INVALID_CRON`, `INVALID_TIMEZONE`, `CRON_TOO_FREQUENT`, `POLICY_REF_INVALID`) and `details.path` naming it, for example `schedules[1].cron`; nothing is created. The response is the task with its `summary`.

`PUT /api/tasks/:id/schedules` replaces the task's schedules in one transaction: an item with an `id` updates that schedule (its last run and failure count are kept, and a field left out is unchanged), an item without creates one, and schedules that are not listed are deleted. An `id` that is not this task's answers `400 SCHEDULE_NOT_IN_TASK`. `POST`, `PATCH` and `DELETE /api/schedules` still work one schedule at a time; a task holds at most 10 (`409 SCHEDULE_LIMIT`).

Deleting a task (`DELETE /api/tasks/:id`) deletes its schedules and keeps its runs, with `taskId` set to `null`.

### Pause and resume

`POST /api/tasks/:id/schedules/pause` disables every schedule of the task; `…/resume` enables them all, recomputes their next firing and resets their failure count (`tasks:write`; `409 NO_SCHEDULES` for a task without a schedule). This is what "disable a task" means: there is no enabled flag on a task. A run that is live when the task is paused finishes, and the task can still be started by hand, the API or MCP.

### Check a schedule before saving it

`POST /api/schedules/preview` with `{ cron, timezone?, count? }` (`count` 1 to 10, default 5; `tasks:read`) always answers `200`: `{ valid: true, cron, timezone, description, next, intervalSeconds }` with the next firings as ISO instants, or `{ valid: false, code, message }` with the reason saving would be refused. `description` is English and 24-hour; expressions the schedule builder does not write read "Custom schedule (<expression>)".

### Pre-flight: ten minutes before a scheduled run

Ten minutes before a schedule fires, the console checks what the run will need (E59.3, #1294) and, if something is wrong, tells the owner then rather than after the run failed. `browser.schedules.preflight` (an enqueue-only cron every minute) checks each enabled schedule once per firing:

| Check | What is checked | Problem codes |
|---|---|---|
| `node` | The task's node is enrolled and online (or, with fallback or no pinned node, some node is). Skipped for a task that never opens a browser, and when no fabric is configured. | `NODE_OFFLINE`, `NO_NODE_ONLINE`, `NODE_MISSING`, `FABRIC_UNREACHABLE` |
| `version` | The node's agent is not older than the console's fabric (else `hexactra agent update`, which also updates the browser extension, #1255), and the console's fabric is not older than the node. | `NODE_OUTDATED`, `CONSOLE_OUTDATED` |
| `connection` | Each connection the task's last 5 runs used is active and its last diagnostic did not fail. A report older than an hour is refreshed with one live report (never more often). | the connection problem code (`@app/shared/connection-problems`) |
| `saved_login` | Each site the goal names that the last runs signed into has a saved login: the built-in store is asked; with Vault, Vault must be connected and the last run must have used one. | `NO_SAVED_LOGIN`, `SECRETS_PROVIDER` |
| `model` | The policy's start model is usable and answers one short test call (AI feature `task_preflight`; the answer is cached an hour per owner and model, a failure ten minutes). | `MODEL_UNUSABLE`, `MODEL_UNREACHABLE` |

- **It never blocks the run.** A problem sends one notification, `tasks.preflight_failed` ("<task> needs attention before it runs", the first problem in plain words, leading to the page that fixes it), once per firing. The run still starts at its time, and its trace opens with a `note` step (action `preflight`) that lists the problems. A check that cannot be made is left out; an unknown is never a problem.
- **On the task page** each schedule reads "Next run in 8 minutes — ready", or "needs attention" with each problem and a button to its fix. `GET /api/schedules` returns it as `preflight: { firingAt, checkedAt, status: ready|attention, checked, items: [{ check, code, text, fix: { label, link } | null }] }` for the next firing only (absent until it was made).
- Stored in `schedule_preflights` (one row per schedule, replaced at each firing): codes, plain lines and console paths, never a token, an address, a username or page text.

### The time zone rule

A schedule that is created without `timezone` gets the owner's profile time zone (Settings → Profile). When the profile follows the device ("Automatic"), it gets the zone the client sent in the `X-Time-Zone` header, which the web app always sends; with neither, `UTC`. `GET /api/schedules/defaults` returns `{ timezone, source }` (`profile`, `device` or `default`), so a client can show the zone before saving. An explicit `timezone` is still accepted. Changing the profile later does not move existing schedules.

### Statistics

`GET /api/tasks/:id/stats?days=30` (`runs:read`; 7 to 90 days, today included) returns `totals` (runs, outcomes, `successRate`, `costUsd`, `costKnown`), `avgDurationSeconds`, `p95DurationSeconds`, `avgSteps`, `avgCostPerSuccessUsd`, a `series` with one entry per day (zeros included) and `stopReasons`. Days are bucketed in the viewer's time zone (the same rule as above). `costUsd` is `null` when no run of the period has a cost, and `costKnown` is `false` when a run could not be priced.

### Tasks with parameters

A goal can hold named blanks (E36.6, #552). Running the task collects every missing value at once, checks it, fills the goal in and only then starts the agent: the model never asks for them one by one.

```
Send ${{Amount}} today to {{Phone Number}} using Zelle on my Bank of America account using the checking account ending in {{Account Last 4 Digits}}
```

**Syntax** (one parser for the API, the web form and the CLI: `packages/shared/task-params.js`):

- A placeholder is `{{Name}}`: letters, digits, spaces, `_` and `-`, 1 to 40 characters. Its **key** is the name lower-cased with spaces, `_` and `-` as one `_` (`Phone Number` → `phone_number`). The same key may appear more than once.
- Anything else between braces is text. `\{{` is a literal `{{`. `${{Amount}}` with `25` reads `$25`.
- A `{{` that is never closed, an empty `{{ }}` or a name over 40 characters is a `400 INVALID_GOAL` naming the position. At most 20 parameters.

**Definitions** (`parameters` on `POST /api/tasks` and `PATCH /api/tasks/:id`, returned on every task): `{ key, label, type, required, options?, help?, default?, constraints?, sensitive? }`.

- The server reconciles them with the goal on every save: a placeholder without a definition gets one (`text`, required, labelled with its name); a definition without a placeholder is dropped. Changing the goal re-runs this.
- `type`: `text`, `number`, `money` (a leading currency sign is dropped, so the goal's own `$` is not doubled), `date` (ISO, or `today` / `tomorrow` in the owner's time zone; the goal reads "Wednesday, November 18, 2026"), `choice` (2 to 50 `options`), `phone` (any phone number of any country: a form field), `email`, `file` (E57.6), `call_number` (E64.16: a United States number the agent may call, stored in E.164 such as `+15550100199`; emergency, service and premium-rate numbers and numbers of other countries are refused; never sensitive, never a saved detail, no `constraints`; see [Phone calls on a task](#phone-calls-on-a-task-e6416)).
- `constraints`: `min`, `max`, `maxLength`, `pattern` (at most 200 characters; back-references and nested quantifiers such as `(a+)+` are refused so a pattern cannot hang the server).
- `default`: `{ value }`, `{ identity: { field } }` or `{ memory: { id, attribute } }`. An **identity** default (`field` one of `full_name`, `date_of_birth`, `id_type`, `id_number`, `id_issuing_country`, `address_line1`, `address_line2`, `city`, `region`, `postal_code`, `country`, `phone`, `email`; E37.6) takes the value from the owner's saved details: the goal the model reads says `[provided: <label>]`, the run records the field in `runs.inputs.identity` (never a value; run views show "[from your saved details]" with source `saved_details`), and the agent fills it with `fill_from_identity`. A run that cannot use saved details asks for the value like a sensitive one. A `memory` default is resolved from the owner's memory when the run starts. It is read from the owner's **active** memory with that id ([memories.md](memories.md)), and the memory is marked used (`lastUsedAt`); the run records the source `memory`. A memory that is missing, archived or superseded, or one without that attribute, makes the value missing (it is then asked for).
- `sensitive: true`: a value that must not be stored or shown to the model (a gift card code). It has no default, cannot be preset on a schedule and is never accepted from the API, the CLI or MCP (`400 SENSITIVE_INPUT`). The goal the model reads says `[provided: <label>]`; once the browser is open the runner asks for it as a `secret` request (answered in the signed-in console), the fabric keeps it and the agent types it with `type_handoff_secret(parameter)`. It is in no table row, step, run view or export.
- Definition problems are `400 INVALID_PARAMETERS` with `details.issues` per key.

**Starting a run with inputs.** `POST /api/tasks/:id/runs` takes `inputs: { <key or name>: value }`.

- Unknown names are `400 UNKNOWN_INPUT` (so is any input on a task without parameters); an invalid value is `400 INVALID_INPUT` with `details.issues` per key. Nothing is written for a refused start.
- Values come from `inputs`, then a schedule's presets, then the defaults. `runs.inputs` keeps each value with its source (`provided`, `default`, `memory`, `asked`, `schedule`); run views return them **masked** (#538), as `inputs: [{ key, label, value, source }]`.
- `runs.goal` is the **rendered** goal: each value between the data markers `⟦ ⟧`, which the runner's instructions describe as data. The console shows the marked values masked; the model reads the real ones. A value is text only: it cannot add a placeholder, and nothing in it changes the task's allowed sites, policy or confirmation setting.
- A task without parameters behaves exactly as before.

**Missing values: one form, before the browser opens.** When a required value is still missing, the run is created `waiting_human` with one question of input `form`: `fields: [{ key, label, type, required, options?, help?, constraints? }]`. No browser session and no model call happen until it is answered, and the waiting time is not active time.

- Answer it like any question: `POST /api/questions/:id/answer` with `{ outcome: "completed", fields: { amount: "25" } }`, or `POST /api/inbox/:runId/respond` with the same body. Every field is checked with the parameter rules; a bad answer is `400 INVALID_INPUT` with `details.issues` and the run keeps waiting. A good one fills the goal, moves the run to `queued` and starts it. The stored answer keeps the values masked.
- Declined or expired (24 hours), the run ends `cancelled` with "The values were not provided."
- Channels: answered in the signed-in web and Android app, the Inbox, and by an AI app through `inbox_answer` with `fields` (a form never holds a sensitive field). Notifications and webhooks carry a link. The CLI does not answer a form: `hexactra tasks run` asks for missing values before it starts the run.

**Files (E57.6, #1140).** `POST /api/runs` and `POST /api/tasks/:id/runs` take `fileIds: string[]` (at most 10): files of the caller's agent storage, by id or handle, given to the run. A parameter of type `file` takes a file's id or handle as its value in `inputs` (`POST /api/files` first; the CLI's `--param Name=@path` uploads for you); it has no default, no limits and is never sensitive. Each file must be the caller's own, stored and not expired: otherwise nothing starts, and the answer is `404 FILE_NOT_FOUND`, `410 FILE_EXPIRED`, `409 FILE_NOT_READY` or `409 FILES_OFF`. The agent reads each given file as one line of data (handle, name, type, size); a file changes no allowed site, policy or confirmation. A task with a required `file` parameter cannot have an enabled schedule (`400 SCHEDULE_FILE_PARAMETER`) or run as a batch (`400 BATCH_FILE_PARAMETER`). Details: [files.md](files.md#giving-the-agent-a-file).

**Schedules.** A schedule stores `inputs` (presets, checked like a run's). Saving, enabling or resuming a schedule whose task has a required parameter with no preset, no default and no memory is `400 SCHEDULE_INPUTS_MISSING`. If a value is missing at fire time anyway (a memory was deleted), the run waits on the form and the owner is notified.

**Chat, CLI, SDK and MCP.**

- Chat: the orchestrator's `run_task(task, inputs)` starts a saved task by name ("send Paula 25 with my Zelle task"); a missing value produces the same form in the thread. Since #1007 (E51.2) the chat also reads a block of the owner's saved tasks (names, value labels and types, a masked goal excerpt; never a default's value, a memory's value, a preset or a secret) and runs the task that fits without being told its name; with more than 15 tasks it can look one up with `list_tasks`. The chat's `run` message of a task run carries `meta.taskId` and `meta.taskName` (the Browser card says "Using your task …"). The user setting `chat.useSavedTasks` (default on, `PATCH /api/user-settings`) turns it off ([chat.md](chat.md#your-saved-tasks-in-a-chat)).
- CLI: `hexactra tasks run <task> --input amount=25 --input "Phone Number=555 010 6020"`; at a terminal, each missing value is prompted for. A sensitive parameter is never prompted: the CLI prints the console link. For a `file` parameter, `--param Invoice=@./invoice.pdf` (`--param` is the same as `--input`) uploads the file first and sends its id; `--file <path>` gives the run a file that is no parameter (also on `hexactra runs start`).
- SDK: `packages/sdk/src/examples/task-parameters.ts`.
- MCP: `task_run` takes `inputs`; `tasks_list`, `task_create` and `task_update` return `parameters` with `has_default` and never a default's value; `schedule_create` takes `inputs`; `inbox_answer` takes `fields`. Scopes, effects and titles are unchanged.

### Batches

A **batch** runs one saved task once per row of values, **one run after another** (E51.1, #1006): "text Ana, Luis and Marta that dinner moved to 7, each in a personal tone" is one batch of three runs of a task `Send a text` with `{{Recipient}}` and `{{Message}}`.

**A batch is ordinary runs.** Each row is started by the same service that starts any run of a task (`TaskRunStarter.start`, `apps/api/src/questions/task-run-starter.ts`), with its own inputs, goal, steps, budgets, gates, approvals, intent records and audit trail. The batch (`apps/api/src/tasks/run-batch.service.ts`) only decides **when** the next row starts: when the previous row's run ended (`RunEndHooks`). Every send still asks, per run, unless a saved approval covers it.

- **Rows.** `POST /api/tasks/{id}/batches` `{ rows: [{ inputs }], policyId?, onFailure? }`: 2 to 25 rows (the deployment setting `runs.batchMaxRows`, system settings, default 25). One row is `400 BATCH_TOO_SMALL` (start a run instead); more is `400 BATCH_TOO_LARGE`. The API caller wrote the rows, so it starts at once.
- **Every row is checked before anything is written**, with the same rules and the same resolution as a single run (defaults, memories). A batch **never opens the missing-values form**: a row that would need it is `400 BATCH_INPUTS_MISSING` with `details.rows: [{ row, missing: [labels] }]`; a bad value or an unknown name is `400 INVALID_INPUT` with `details.rows: [{ row, code, message, issues? }]`; two rows with the same resolved values are `400 BATCH_DUPLICATE_ROW` naming both rows (`details.rows: [{ row, rows: [first, second] }]`), so a slip does not send twice. A task with a `sensitive` parameter is `400 BATCH_SENSITIVE_PARAMETER` (not in this version). A second live batch of the same task, or a batch in a chat that has a live run, is `409 BATCH_LIVE`.
- **One at a time.** A row is claimed under a lock on the batch row before its run is created, so two end hooks (or a hook and the reconcile sweep) never start two runs, and a row is never started twice.
- **How a batch stops.** The owner's **Stop on any run of the batch** (the chat, the run page, `POST /api/runs/{id}/cancel`, the CLI, a notification button) stops the batch: `status: cancelled`, `stopReason: owner_stopped`, every row not started `skipped`. A run that ended with a commit-class step left `unknown` or `intent` ([runs.md, "Crash safety"](runs.md#crash-safety-e383)) stops it too (`unknown_outcome`, `stoppedAtSeq` names the row): the batch never goes on past a step that may or may not have happened. A failed run leaves the batch running by default (`onFailure: continue`); with `onFailure: stop` it stops it (`row_failed`). Otherwise the next row starts, or the batch ends `done`.
- **Pause.** A paused run has not ended, so no next row starts while it is paused.
- **Cancel.** `POST /api/batches/{id}/cancel` cancels the live run through the run's own cancel path and skips the rest.
- **After a restart.** The job `browser.runs.batch_reconcile` (every 5 minutes, only when a batch is running) carries a `running` batch on: a row whose run ended without its hook is recorded and the next starts; a row claimed whose run was never created (the API died between the two writes) goes back to `pending` after two minutes, and starts once, because no run exists for it.
- **A batch's view** (`GET /api/batches/{id}`): `status` (`review`, `running`, `done`, `cancelled`), `total`, `onFailure`, `stopReason`, `stoppedAtSeq`, `counts`, `summary` (`3 of 3 done`, `2 done, 1 failed, 2 not started`) and `items: [{ seq, status, runId, values: [{ key, label, value }], runStatus, result }]`. Values are masked with the same rules as a run's inputs; a row never holds a sensitive value (a task with one cannot be batched). `result` is the first 300 characters of the run's result or error, masked.
- **Runs.** A run of a batch carries `batchId` and `batchSeq`; every other run has both `null` (the only change to a run outside a batch). `GET /api/runs?batchId=<id>` lists a batch's runs.
- **Errors.** A batch error (starting a row, recording an end, the reconcile) is logged and counted (`app.runs.batch.errors{stage}`) and never changes a run.
- **Data.** `run_batches` and `run_batch_items` belong to the owner: deleting the task or the chat deletes its batches (its runs stay, as runs do); the data export includes them and a purge removes them.

Clients: the chat (`run_task_batch`, with a review card: [chat.md](chat.md#batches-in-a-chat)), the task page (**Run for several**), the runs list (a batch filter), the CLI (`hexactra tasks run <task> --rows <file>` with a JSON array of objects or a CSV whose header names parameters by key or label; it lists the rows and asks "Start N runs?" at a terminal, `--yes` skips; `hexactra batches show <id> [--watch]`, `hexactra batches cancel <id>`), MCP (`task_run_batch`, `batch_status`) and the SDK (the routes above in `packages/sdk/openapi.json`).

**What was checked, and how.** Scripted tests against a real database with no job worker (`apps/api/test/run-batch.db.spec.ts`: three rows in sequence, each refusal, Stop on run 2 of 5, failure with and without `onFailure: stop`, an unknown step, three concurrent end hooks, the reconcile, the chat review card, Cancel, `stop_run`, one summary). **Not run on a real node** with a real browser and a real messaging site.

### Task outputs

A task can name the values its runs must return (E39.5, #600): a payment's amount, its confirmation number, the date, the remaining balance. The agent has to give them when it finishes; they are checked on the server, kept on the run, shown, listed per task and sent on by the webhook. A row in a spreadsheet needs columns, not a paragraph.

**Definitions** (`outputs` on `POST /api/tasks` and `PATCH /api/tasks/:id`, returned on every task; at most 30): `{ key, label, type, required, options?, help?, sensitive? }`.

- `key`: snake_case, unique in the task, 1 to 40 characters (`a-z`, `0-9`, `_`). Omitted, it is derived from the label (`Confirmation number` → `confirmation_number`; a derived key that is taken gets `_2`). Types are the shared ones of `packages/shared/task-fields.js`, which task parameters share the names of (`text`, `number`, `money`, `date`, `choice`) plus `datetime`, `boolean` and `url`.
- `required` defaults to `true`. `options` (2 to 50) only for a `choice`. `help` is one line telling the agent what to look for. `sensitive: true` masks the value wherever a person, an export or an AI app sees it ([below](#what-is-masked-in-an-output)).
- `outputs: []` on a `PATCH` removes them. Definition problems are `400 INVALID_OUTPUTS` with `details.issues` per key. A schedule, the API (`POST /tasks/:id/runs`), MCP and the chat all start a run with the task's outputs; none of them can redefine them, and a start body has no `outputs`.
- A chat job (no task) has no outputs. A chat that starts a saved task with `run_task` does.

**The agent's side.** When the run's task has outputs the instructions gain a section that lists each one (key, label, type, required, `help`) and says: collect these while you work; give every required one in `finish`; write a value exactly as the page shows it; if one cannot be found give `null` and say why in the result. The section depends only on the definitions the run started with, so it is part of the stable prefix and identical in every round. `finish` takes `outputs`, an object with exactly the task's keys (each nullable; `number`, `money` and `boolean` also take the page's text), built into the tool's JSON schema. A task without outputs gets today's `{ success, result }` schema unchanged.

**Validation, on the server.** Unknown keys are dropped; each value is read by its type:

| Type | Reads | Stored as |
|---|---|---|
| `text` | a line of at most 500 characters | the text |
| `number` | `1,234.50`, `1.234,50`, `12,50`, `(12.5)` (a negative), `-3` | a number |
| `money` | a number with an optional sign or ISO code before or after: `$1,234.50`, `EUR 20`, `20.00 CAD`, `US$ 5`. A bare `$` reads as USD | `{ amount, currency }` (`currency` null when the page gave none) |
| `date` | ISO `YYYY-MM-DD`, or when unambiguous `03/25/2026`, `25/03/2026`, `25.03.2026`, `March 25, 2026`, `25 March 2026`. `03/04/2026` is refused | `YYYY-MM-DD` |
| `datetime` | ISO 8601 with a time, or a local date then a time (`March 25, 2026 3:30 PM`) | `YYYY-MM-DDTHH:MM:SS` (with `Z` or the offset the page gave) |
| `boolean` | `true`/`false`, `yes`/`no`, `y`/`n`, `1`/`0`, `on`/`off` | a boolean |
| `url` | an absolute `http` or `https` address | the address |
| `choice` | one of the options, case-insensitive | the option |

On a success finish with a missing required value or a value that does not parse, `finish` does **not** end the run: it answers the model with what is wrong ("`confirmation_number` is required", "`amount_paid` is not an amount of money: 'ten dollars'") and the run goes on, **twice at most**. After that the run finishes with what it has: an invalid field is `null` with its reason, and `outputsComplete` is `false`. A `success: false` finish may omit outputs and is never refused; whatever it gives is validated and stored. The wrap-up call after a budget or a stall uses the same schema (and is never refused), so a stopped run still returns the fields it found. A model that stops without calling `finish` is asked for the outputs by the same rule. A run with outputs that ends without having returned them (Stop, an error) has `outputsComplete: false`. The agent's words are scrubbed of a sensitive output's value before they are stored as the result.

A value is data. Nothing downstream reads it as an instruction, and it cannot name a recipient or a destination: deliveries (E39.6) take those from the task only.

**Storage and views.**

- `runs.outputs_spec` copies the task's definitions when the run **starts**, so editing the task never relabels an old run. `runs.outputs` is `{ [key]: { value, ok, note? } }`; `runs.outputs_complete` says whether every output was returned and valid (`null` without outputs or before the run ends).
- `GET /api/runs/{id}` returns `outputs: [{ key, label, type, required, sensitive, value, ok, note }]` (definitions as the run started with them, values masked) and `outputsComplete`. A list row (`GET /api/runs`) carries only `outputsComplete`. `note` is "Not found" or the reason a value was refused ("Not a number"); it never holds a value.
- `GET /api/tasks/{id}/outputs?limit=&cursor=` answers the history the task page shows: `columns` (the task's outputs now, then any key an older run reported that the task no longer has) and `items`, the task's finished runs that had outputs, newest first, each with `values` by key. `404 TASK_NOT_FOUND` for a task that is not yours.
- The chat result message's `meta` carries `outputs` and `outputsComplete`; the webhook `runs.run.finished` payload gains `outputs` (additive: absent for a task without outputs) and, from E39.6, `outputsComplete`, `runUrl` and a signed `reportUrl` ([deliveries.md](deliveries.md#the-report-link)); MCP `run_status`, `run_wait`, `run_goal`, `task_run` and `run_cancel` return `outputs` (and `outputs_complete` in the `progress` block), and `tasks_list` returns each task's `outputs` definitions; the JSON trace file (`outputs`, `outputsComplete`) and the PDF report (an "Outputs" section after the outcome) include them.

#### What is masked in an output

A `sensitive` output is stored whole (the owner may configure a delivery to carry it, E39.6) and reads `[hidden]` in the run view, the history table, the chat message, the webhook payload, the MCP results, the JSON trace and the PDF report. It is never in a step, a log or a span. Any other text value passes the same masking as the rest of a trace ([runs.md, "What is masked"](runs.md)): a long digit run that looks like a card number is masked, so a confirmation number that long should be a `sensitive` output only if it must not be seen. A hosted AI app sees what the REST view returns: never an unmasked sensitive value.

**Clients.** Web: the task form's **Outputs** section (rows of label, type, required, what to look for and sensitive; add, remove, reorder; the key under **More**; a hint for a scheduled task with none), an **Outputs** block under a finished run's result and in the chat's result card, an **Outputs** table on the task page, and a chat draft that proposes outputs from what the finished run reported. CLI: `hexactra runs show <id>` prints them; `hexactra tasks outputs <task> [--limit n] [--csv|--json]` prints the history as a table or a CSV (one column per output; money as an amount and a currency column; a cell that would read as a formula is prefixed). SDK: `hx.tasks.outputs(taskId, { limit, cursor })` and `src/examples/task-outputs.ts`. MCP: no new tool.

### Phone calls on a task (E64.16)

Three per-task opt-ins for the phone agent (epic E64, #1503; [decision record](decisions/voice-calls.md)). They are accepted and stored on `POST /api/tasks` and `PATCH /api/tasks/:id`, and returned on every task, whether or not the owner's phone is switched on; the task form shows its **Phone calls** section only while it is.

| Field | Default | Meaning |
|---|---|---|
| `recordCalls` (boolean) | `false` | Record the audio of the task's calls; the call announces it. A run copies it to `runs.recordCalls` when it is created; `POST /api/tasks/:id/runs` and `POST /api/runs` take `recordCalls` to choose for one run. |
| `phoneInstructions` (string or null, at most 2000) | `null` | How the phone agent speaks on this task's calls (tone, introduction, what to say about the AI). Empty or `null` uses the owner's default. |
| `allowedNumbers` (array, at most 20) | `[]` | The only numbers the task's calls may dial. Empty: any number the owner gave. |

- **Numbers.** Written any usual way (`(555) 010-0199`, `555.010.0199`, `+1 555 010 0199`) and stored in E.164 (`+15550100199`), each once. The rule is the phone number gate's own (`@marinoscar/hexactra-voice-agent/numbers`): United States only; an emergency or service number (911, 988, any N11), a premium-rate number (1-900, 1-976), a Canadian or Caribbean area code or another country's number is `400 INVALID_PHONE_NUMBER` with `details.issues: [{ path: "allowedNumbers.<i>", problem, message }]` (`problem`: `not_a_number`, `not_us`, `emergency`, `premium`). Nothing is written for a refused request.
- **A number to call as a parameter.** A `call_number` parameter is checked with the same rule (`400 INVALID_INPUT` on a run start, `400 INVALID_PARAMETERS` for a bad default) and its value is filled into the goal in E.164, so it is a number the owner gave: the gate dials it. A number the agent reads on a page, in an email, in a file or on a call is still refused. `packages/shared/task-params.js` holds a copy of the gate's rule (the web form reads it); `apps/api/test/phone-number-rules.spec.ts` pins the two to the same answers.
- **The instructions are guidance, like a skill.** They never hold Secret Material (`400 PHONE_INSTRUCTIONS_SECRET`: a password, a code, a token, a full card, account or Social Security number), widen nothing (numbers, limits, approvals) and never appear in a step, the trace, a span, a log, a run export or a task file; the task itself returns them to its owner.
- **Fixed by the owner.** A task parameter value, a page, the model or a call cannot change `allowedNumbers`, `recordCalls` or the instructions: a value is data inserted into the goal, and a run's `recordCalls` is fixed when it is created.
- **Every surface.** The SDK types (`packages/sdk`), the CLI (`hexactra tasks create|update --record-calls`, `--no-record-calls`, `--phone-instructions <text>`, `--allowed-numbers <list>`; `tasks show` prints them) and MCP `task_create` and `task_update` (`record_calls`, `phone_instructions`, `allowed_numbers`; scope `tasks:write` as before) carry the three fields. A task file carries `recordCalls` and `allowedNumbers` (only when set), never `phoneInstructions`.

### Export and import a task (#1257)

A task can be saved as a JSON file and loaded again, on this console or another one.

- **Export.** `GET /api/tasks/{id}/export` (web: a task's **⋮** menu → **Export**, on the Tasks list and the task page; CLI: `hexactra tasks export <task> [-o file]`). The file holds `format: "hexactra.task"`, `formatVersion: 1`, `exportedAt` and `task`: the name, goal, profile, allowed sites, run settings, policy, parameters, outputs, schedules and deliveries.
  - A parameter's saved value is written as a value; one that comes from a memory is written by the memory's label; an identity default by its field. A sensitive value is never written.
  - The policy is written as a built-in's ref (`builtin:balanced`) or your own policy's name.
  - A delivery's account is written as its provider and label. A webhook's signing secret is never written.
  - The phone fields (E64.16): `recordCalls` and `allowedNumbers`, written only when set (a console from before them still reads the file); `phoneInstructions` is never written: guidance like a skill's text, it stays on the console it was written on. An imported number that cannot be called is `400 INVALID_PHONE_NUMBER`.
  - Never in the file: an id of this console, a secret, a token, a run or its results.
- **Import.** `POST /api/tasks/import` with the file as the body (web: **Import** on the Tasks page; CLI: `hexactra tasks import <file> [--json]`). It always creates a **new** task; nothing existing is changed.
  - A name you already use gets ` (imported)` (then ` (imported 2)`, …).
  - The task is checked like the task form. A refused file creates nothing: `400 TASK_FILE_INVALID` names the field in `details.path`; a file from a newer console answers `400 TASK_FILE_VERSION`.
  - Schedules and deliveries are created **switched off**: you check them and turn them on.
  - Your policy, a memory and a delivery's account are matched by name among your own. One that is not found is left out (the task follows your default policy; the parameter has no saved value; an email delivery is sent from the console) and a note says so.
  - A webhook delivery gets a **new signing secret**, returned once in `deliveries[].signingSecret` and shown once in the web app's summary.
  - The answer is `{ taskId, name, notes: [{ code, message }], deliveries: [{ id, kind, signingSecret }] }`. Note codes: `renamed`, `schedules_off`, `deliveries_off`, `policy_missing`, `memory_missing`, `account_missing`, `delivery_skipped`, `webhook_secret`.
- A task file is data. It cannot grant anything: an account, a memory or a policy is used only when it is already yours, and every switch the file carries is the task form's own.
- MCP: not offered. An agent reads a task with `tasks_list` and creates one with `task_create`; a file is for a person.

### Deliveries after a run (E39.6)

A task can send its result where the owner said when a run ends: an email with the masked PDF report, a signed webhook with the fields, a spreadsheet row, files in a folder ([deliveries.md](deliveries.md) has all of it). The settings are `GET|POST|PATCH|DELETE /api/tasks/{id}/deliveries`, the log is `GET /api/runs/{id}/deliveries`, and a schedule can choose among the task's deliveries with `deliveryIds` (`POST /schedules`, `PATCH /schedules/:id`; `null` follows the task).

- **Fixed at setup.** Recipients, destinations and file names are stored on the delivery by the owner's own request. A run, a parameter, an output value or a page cannot add or change one; an unknown key is `400 INVALID_DELIVERY`.
- **Sent once.** A run end writes one log row per delivery and queues one `deliveries.send` job; a job that runs twice, or a retry, sends once.
- **Masked.** A sensitive output reads `[hidden]` unless the delivery was set up to carry it; attachments are always the masked files.
- **Never in MCP.** No tool creates or changes a delivery; `run_status` carries `deliveries` (counts by status).
- Another user's task, run or delivery is `404`.

### Saved logins on a task (E37.3)

- `useSavedLogins` (boolean, **deprecated**, E58.10 #1227): accepted and ignored; always `true` in a response. Saved logins have no task switch: every run of the owner signs in from their saved logins whenever the deployment's secrets switch is on and the owner's provider is ready (Vault connected, or the built-in store) ([secrets.md](secrets.md#how-the-agent-signs-in)). A benchmark trial never does.
- `unattendedPayments` (`ask` default, or `allow`): what a run that is **not** started from a chat does at a payment step after it signed in with a saved login. `ask` keeps the confirmation before commitments on for that run even when `confirmRiskyActions` is off; `allow` leaves the task's own setting. Saved approvals still apply.
- `useSavedIdentity` (boolean, **deprecated**, E58.10): accepted and ignored; always `true` in a response. Identity details (a date of birth, an ID number, an address) are filled whenever saved logins are usable and the provider holds them (the Vault grant has `vault:identity_read` and `vault:identity_fill`).
- `useSavedCards` (boolean, default off, E37.7): let the task's runs **pay with a saved card**, under the owner's per-merchant approval and an amount limit. Still a per-task opt-in (E58.10). It needs saved logins to be usable, a provider whose grant has `vault:cards_read` and `vault:cards_fill` with Vault's card release on, and for an AI app's run the app's `allowSavedCards` (default off). The model names a card and the fields; the fabric types them; no number, expiry or code is ever returned. An unattended run (not started from a chat) types a card only with `unattendedPayments: allow` **and** a matching remembered approval with an amount limit ([secrets.md](secrets.md#cards-e377), [approvals.md](approvals.md#cards-e377)).
- `connectionsMode` (deprecated, E50.17): accepted and ignored for one release; responses answer `all`. Every run of the task has every connection the owner switched on ([connections.md](connections.md#the-rules)).
- `connections` (list of `{ connectionId, access }`; **deprecated**, E50.17): accepted (validated as before) and ignored for one release; no row is written and responses answer `[]`. A task has no connection list: its runs get every active connection of the owner at the capabilities switched on, and an AI app's run only while the app's `allowConnections` is on (on by default for a new app).
- **No field chooses web search or a connection for a task or a run** (E50.17, E50.15): what a run can use is everything its owner set up and switched on. The switches are the owner's own, not the task's: web search on the Web search page or `hexactra search on|off`, a connection on the Accounts and tools page or `hexactra connections pause|resume`. The CLI has no `--web-search` or `--connection` flag on `tasks` or `runs`; `hexactra tasks show <task>` prints one line, "The agent can use: the browser, web search, Work, …".
- `needsBrowser` (`auto` default, `always`, `never`, E39.7): whether the task's runs open a browser. The console's form no longer shows it (#967): leave it `auto` and the agent decides. With `auto`, a run that has connections opens it at its first browser tool call (a job that needs only mail, a calendar or documents allocates no node); a run without connections opens it at the start, as before.
- A chat has the same `useSavedCards` (`POST`/`PATCH /api/chats`), and a task drafted from a chat carries it over. A chat's `useSavedLogins` and `useSavedIdentity` are deprecated like a task's: accepted, ignored, always `true`.

### Secrets fields at a glance (epic E37)

Saved logins and identity details have no switch (E58.10); the card switch is **off by default**, and none of these fields, in any request or response, ever carries a value. The model of the whole feature is in [secrets.md](secrets.md) and its threats in [security-secrets.md](security-secrets.md).

| Where | Field | Meaning |
|---|---|---|
| Task, chat (`POST`/`PATCH /api/tasks`, `/api/chats`) | `useSavedLogins` | Deprecated (E58.10): accepted and ignored, always `true`. Saved logins are always used when the deployment switch is on and the provider is ready. |
| Task, chat | `useSavedIdentity` | Deprecated (E58.10): accepted and ignored, always `true`. |
| Task, chat | `useSavedCards` | Pay with a saved card, at a merchant and up to a limit the owner approved: a per-task opt-in (needs saved logins to be usable). |
| Task, chat | `connections` | Deprecated (E50.17): accepted and ignored. Every run and chat may use everything the owner switched on in Accounts and tools. |
| Task only | `needsBrowser` (`auto` \| `always` \| `never`) | Whether the runs open a browser; `auto` opens it at the first browser tool when the run has connections. |
| Task only | `unattendedPayments` (`ask` \| `allow`) | What a run **not started from a chat** does at a payment after it signed in with a saved login. `ask` keeps the confirmation on. |
| Task parameter | `default: { identity: { field } }` | A parameter filled from a saved identity field (the goal reads `[provided: <label>]`). |
| Run (read-only) | `usedSavedLogins`, `usedSavedIdentity`, `usedSavedCards` | What the run used: names, labels, sites and (for a card) brand, last four and amounts. Never a username, a password, a code, a detail or a card number. |
| Connected AI app (`PATCH /api/connected-apps/{clientId}/settings`) | `allowSavedLogins`, `allowSavedIdentity`, `allowSavedCards`, `allowConnections` (E39.7: the app's runs may use the connections the task lists) | The app's own limits; each is a further condition on a run the app starts, and none widens another. |
| User settings (`PATCH /api/user-settings`) | `secrets.provider`; deprecated: `secrets.agentUse.enabled`, `secrets.defaultUseSavedLogins` | Which provider (`vault` or `builtin`) is active. The two deprecated fields are accepted and ignored (E58.10): the owner has no saved-logins switch. |
| System settings (`PATCH /api/system-settings`) | `secrets.agentUse.enabled`, `secrets.vault.allowedHosts` | The deployment's switch, and the Vault host names exempt from the private-address check. |

A run uses a saved secret only when **all** of its switches hold; otherwise the secret tools are not offered and the run asks the owner, as before. A provider that is down, revoked or without a match also ends in a question to the owner, never in a failed run. There is no MCP tool and no CLI command for any of this ([parity.md](parity.md#what-secrets-added-e37)).

## Runs

A run an email started (E39.8) has `trigger: email`, origin `system` and `mailTriggerId`; `GET /runs` filters by `trigger=email`, and a run's inputs show the source `email` for each value a message gave. A task's `summary.mailTriggers` is the number of email triggers switched on, and `summary.deliveries` (E39.10) the number of deliveries switched on; `GET /runs/{id}` names the trigger that started a run in `mailTriggerId` (null otherwise; the run page links it).

The list, its filters and cursor, the counts, deleting and retention are in [runs.md](runs.md). In short:

- **The short title (E55.2).** Every run has `title`: a few words written after it starts by the owner's title model from the masked goal; `''` until then, when titles are off, and for older runs ([runs.md](runs.md#the-short-title-e552-1095)). `GET /api/runs?q=` matches the goal or the title. The MCP tools that return a run (`runs_list`, `run_status`, `run_goal`, `task_run` and the others) and `hexactra runs list` carry it too.

- **Start warnings (E48.5).** `POST /api/runs` and `POST /api/tasks/{id}/runs` answer the run as always, plus `warnings: [{ code, message, hostId, profile }]` **only when there is one** (no warning: no `warnings` key, the response is exactly as before). `PROFILE_NOT_SIGNED_IN`: the profile the run uses is `signed_out` of Google, or its Google session `expired`, as the node last reported it ([decision record](../../docs/decisions/profile-signin-health.md)): on the chosen machine, or, with any available machine, on every available machine that has the profile. `unknown` never warns. The message names the host and the profile ("This profile is not signed in to Google: …"), never an account. A warning never blocks, delays or changes the run: the run is created and queued first, the fleet is read with a 1.5 s deadline, and a fleet that fails or is slower adds no warning. The agent learns nothing of it. MCP's `run_goal` and `task_run` results leave `warnings` out (their shape is unchanged). Sign in from Fleet (the profile's **Sign in**).
- **Saved cards used.** `usedSavedCards` on a run: `[{ provider, itemName, brand, last4, merchant, origin, currency, declaredAmount, confirmedAmount, mismatch, at }]`, at most 10, empty when none. The brand, the last four digits, the merchant, the amount the agent declared and the one it read on the confirmation page (`mismatch` when they differ by more than a cent or one percent), never a number, an expiry or a code (E37.7).
- **Saved details used.** `usedSavedIdentity` on a run: `[{ provider, itemName, label, origin, at }]`, at most 40, empty when none. The item's name and the field's **label** ("Date of birth"), never a value (E37.6).
- **Saved logins used.** `usedSavedLogins` on a run (`GET /api/runs/{id}` and the list): `[{ provider, itemName, origin, at }]`, empty when none. The item's name and the site, never a username, a password or a code (E37.3).
- **Pause and resume.** `paused` is a live status (`state=live`, the counts' `live` and a status filter include it); `pauseRequested` and `pausedAt` are on every run. The deployment setting `runs.maxPausedHours` (system settings, namespace `runs`, default 72, `null` for no limit) cancels a run paused for longer, with the reason "Paused too long".
- **Trace id.** `traceId` on a run (`GET /api/runs/{id}` and the list): the OpenTelemetry trace id of its latest job, `null` before the first job or with the telemetry slice off; every job's id is `run.traceIds` in the JSON export ([operations runbook, Reading a run's trace](runbooks/operations.md#find-a-runs-trace-and-read-it)).
- **A page.** `GET /api/runs?envelope=1&limit=50` answers `{ items, nextCursor }`; pass `nextCursor` back as `cursor` with the same filters; `null` is the end. A row never carries `transcript` or `policySnapshot`.
- **Delete by filter.** `POST /api/runs/delete` with `{ filter, expectedCount }`: the filter is the list's own, live statuses are never matched, "all my finished runs" needs `expectedCount`, and a count that moved by more than 5 % answers `409 COUNT_CHANGED` with `details { matched, expectedCount }`. Up to 500 matches are deleted in the request; more answer `202` and the queue job `browser.runs.delete` deletes them.
- **Consistency.** `GET /api/tasks/{id}/consistency?last=20&since=` answers how consistent a task's runs are: over its newest finished runs (3 to 50, default 20; benchmark runs left out; `since` counts only runs created at or after a time), the min, median, 90th percentile, max and max ÷ median of steps, model calls, working time and cost (null when a cost is unknown), the success rate, and a label: `steady` (the largest run at most 1.5× the median in steps, 90% succeeded), `erratic` (over 3×, or under 60% succeeded), `varies` otherwise, `not_enough_runs` under 3. Each run carries its findings (the 10 newest; E52.7). Permissions `tasks:read` and `runs:read`; 404 `TASK_NOT_FOUND`. The task page shows it as the **Consistency** card, with a bar per run.
- **Findings.** `GET /api/runs/{id}/diagnostics` answers the run's findings: loops, selector misses, repeated clicks, reads per action, a slow start, waiting for the owner, budget pressure, failures and unknown outcomes, computed from its steps with no model (E52.6; [runs.md](runs.md#what-happened-run-findings-e526-1021)). Permission `runs:read`.
- **Export.** `GET /api/runs/{id}/export` answers the run's masked trace file (`hexactra.run-trace`, JSON Schema `packages/sdk/run-trace.schema.json`): the run, policy, budget, models, every step with its question and answer, the trace screenshots (`screenshots=none` leaves them out) and the chat. Never the transcript, a token or a withheld answer; 50 MB at most; 10 a minute. `format=pdf&paper=a4|letter` renders the same masked trace as a PDF report (#543).
- **Retention.** The rule is the `runs` namespace of the user's settings (`PATCH /api/user-settings`); the three routes above read it, preview limits and apply it. The preview takes its limits as parameters: `GET /api/runs/retention/preview` with none answers for "no limit at all", whatever rule is saved.

## Home

**`GET /api/home/summary`** needs a sign-in and no permission of its own. A block is built only when the caller holds its permission and is `null` otherwise, never an empty list: `needsYou`, `liveRuns`, `recentRuns` and `week` need `runs:read`; `upcoming` needs `tasks:read`; `fleet` needs `fleet:read`; `counts.tasks` and `counts.runs` are `null` without theirs. Limits: 3 questions, 6 live runs (running first), 5 firings, 8 finished runs, 6 machines; `needsYou.count` and `liveRuns.count` are the real totals. The response never carries a question's answer, a secret, a transcript, a policy snapshot, an action's arguments or a viewer URL: a live run's `activity` is its phase, the action's name and the reason only. `budgetPercent` is the highest percent among the run's limited budgets, from the run's stored budget. The week is bucketed in the profile time zone (else the `X-Time-Zone` header, else UTC). The fleet comes from the fabric with a 1.5 second limit: a fabric that is slow or down answers `fleet.stale: true` with the last hosts read, and never fails the request. It costs six SQL statements whatever the account holds, and records `app.home.summary.duration`.

## Client parity

What each client can do with the capabilities of E32. "No" is a decision, with its reason; nothing here is left for later. The capabilities of epic E33 (connected apps, the activity log, the kill switch, the in-chat cards, consent) are in [parity.md](parity.md). The machine-checked form of this table is [packages/shared/capabilities.json](../packages/shared/capabilities.json): each surface's tests fail when a tool or command it names is missing.

| Capability | MCP (`apps/api/src/mcp/mcp.tools.ts`) | CLI and TUI (`apps/cli`) | SDK (`@hexactra/console-sdk`) |
|---|---|---|---|
| A page of runs, filtered | **Implemented.** `runs_list` takes `status`, `task_id`, `stop_reason`, and `limit` / `cursor` for a page (`{ items, nextCursor }`); with neither it answers the list it always did | **Implemented.** The TUI Runs screen reads a page and `m` loads the next one. `hexactra runs list` keeps printing the most recent runs (`--status`): **decided: no** paging flags, because a script that needs more reads the REST route with `hexactra api` | **Implemented.** `hx.runs.list({ …filter, cursor, limit })` answers a `RunPage` |
| Delete runs | **Decided: no tool.** An agent must not erase its own history: the runs are the user's record of what the agent did, and the audit trail of an agent with the user's full powers. A test fails if a tool named like one appears | **Implemented.** `hexactra runs delete <id>` and `runs delete --older-than <days>`; both ask first (`--yes` for a script). The TUI: **decided: no**, it is for watching and answering | **Implemented.** `hx.runs.delete(id)`, `hx.runs.deleteMany({ ids } \| { filter, expectedCount })` |
| Export a run as a trace file (#542) | **Implemented.** `run_export` (read-only, `runs:read`): the trace without images, cut to the result size limit (`truncated`) | **Implemented.** `hexactra runs export <id> [--no-screenshots] [-o <file>]`, and `--pdf [--paper letter]` for the PDF report (#543). The TUI: **decided: no**, it is for watching and answering | **Implemented.** `hx.runs.export(id, { screenshots })` answers a `RunTrace`; example `src/examples/run-export.ts` |
| Retention rule | **Decided: no tool**, for the same reason as deleting | **Decided: no** command for the standing rule: it is a setting with a preview, made on its page. `runs delete --older-than` is the one-off form | **Decided: no** helper: three plain routes, typed through `hx.api` (`RetentionSettingsResponseDto`, `RetentionPreviewResponseDto`, `RetentionApplyResponseDto`) |
| Pause and resume a task's schedules | **Implemented.** `task_pause`, `task_resume` | **Implemented.** `hexactra tasks pause\|resume <id>` (one schedule: `schedules pause\|resume`) | **Implemented.** `hx.tasks.pauseSchedules(id)`, `hx.tasks.resumeSchedules(id)` |
| Schedule preview | **Implemented.** `schedule_preview` (read-only) | **Decided: no.** `schedules create` reports the same errors when it saves, and prints the next firing | **Implemented.** `hx.schedules.preview({ cron, timezone?, count? })` |
| Create a task with schedules | **Implemented.** `task_create` takes `schedules[]` (`cron`, `timezone`, `enabled`, `policy_id`) | **Decided: no** `--schedule` flag: `tasks create` then `schedules create` are two short commands, and a failed second one leaves a task that can be scheduled again | **Implemented.** `hx.tasks.create({ …, schedules })` answers the task with its summary |
| Replace a task's schedules (`PUT`) | **Decided: no tool.** It deletes the schedules it is not given, which is too easy for an agent to get wrong; `schedule_create` adds one | **Decided: no**: `schedules create\|pause\|resume\|delete` cover it one schedule at a time | **Decided: no** helper: `hx.api.PUT('/api/tasks/{id}/schedules', …)` is typed |
| Task statistics | **Decided: no.** An agent reads the runs themselves (`runs_list` with `task_id`); the statistics are a chart for a person | **Decided: no**, same reason | Typed through `hx.api` (`TaskStats`) |
| Wait for a run's progress in one call (`run_wait`, #463) | **Implemented.** `run_wait { run_id, wait_s, since, screenshot }`, and `wait_s` on `run_goal` and `task_run`; every run answer carries a `progress` block | **Decided: no** new command: `hexactra runs watch <id>` already follows a run live in a terminal (the stream), and a script waits on the REST stream. `run_wait` is a tool-only convenience for chat apps, which have no timers and no stream | **Decided: no** helper: a program reads `GET /api/runs/{id}` and `GET /api/questions?runId=` (typed through `hx.api`) or follows the SSE stream `GET /api/runs/{id}/stream`; the progress block is an MCP view of those two reads |
| Home summary | **Decided: no.** An agent reads each part with its own tool (`runs_list`, `inbox_list`, `schedules_list`, `hosts_list`) | **Decided: no.** The CLI lists each part (`runs list`, `inbox list`, `schedules list`, `fleet hosts`) and the TUI opens on its own screens | Typed through `hx.api` (`HomeSummaryResponseDto`); no helper, it is one call |

Every MCP change has a test in `apps/api/test/mcp.db.spec.ts` ("MCP tasks, schedules and the paged run list"), the CLI's are in `apps/cli/src/runs.test.ts`, and the SDK's example (`packages/sdk/src/examples/tasks.ts`) calls each new helper against a running API in `apps/api/test/sdk.db.spec.ts`.

One known difference, kept on purpose: `hexactra schedules create` sends `--tz`, which defaults to the terminal's time zone, while the web, MCP and the SDK leave the zone out and get the profile's. Someone at a terminal expects the terminal's clock; pass `--tz` to choose.

## How this page was checked

- **Against the OpenAPI document.** `packages/sdk/openapi.json` is the document the API serves: `apps/api/test/sdk.db.spec.ts` ("ships the OpenAPI document the API serves") fails when the two differ. Every route in the table above was read from that file (path, method, query parameters, the permission in its description, the answer's schema, the status codes) and compared with this page.
- **What the comparison found.** The document called the three limits of `GET /runs/retention/preview` required while the route accepts none; the schema was corrected (the route's behaviour did not change) and a test pins it (`run-retention.db.spec.ts`). Two things the document cannot say and this page does: `GET /runs` and `GET /tasks` are documented with their array answer only (so code typed against the earlier contract keeps compiling; the page shapes are the `RunPageResponseDto` and `TaskPageResponseDto` schemas), and error `code`s are prose in each operation's description, not an enumerated schema.
- **The error codes.** Each code in the table was produced against the running API (a real database) with a request made to fail that way, and the code read from the answer. That corrected one entry of this page: a task that is not the caller's answers `404 NOT_FOUND` on these routes, not a task-specific code.
- **Against the running API.** The acceptance run of #432 drove these routes through the web app against a real database (create with schedules, pause and resume, run with a policy, the paged runs list with 5,000 runs, delete by filter in the request and as a queue job, the retention preview and apply, the Home summary).
