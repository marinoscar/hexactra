# Decision model (experimental)

The decision model is a second way to run (epic E62, #1395). A fast decision model takes the agent's routine steps inside the plan the agent's model set, and hands every other step back to that model. You can compare it side by side with today's agent. It is experimental and off by default at every level, and nothing about it shows until your administrator turns it on. Design: [decision record](decisions/decision-model.md); threat model: [security-decision-model.md](security-decision-model.md).

## Settings

There are three levels. Each one is off until someone turns it on.

### Administrator: Administration → Settings → Decision model

`/admin/settings/decision-model` (`GET|PUT /api/admin/decision-model`, `system_settings:read` / `:write`).

- **Enable decision model (experimental).** Off by default. While it is off, every run is Standard, and users see no decision model setting. Turning it off is a **kill switch**: a run in progress hands its next step back to the agent's model, new runs are Standard, and every user's and task's choice is kept for when it is turned back on.
- **Backend.** One of the backends this console has (see [Backends](#backends)). **OpenAI Decisions** is the default. There is no free-text endpoint.
- **Model.** One of the backend's pinned models. OpenAI Decisions uses `gpt-6-luna`.
- **Backend settings.** Shown only for the backend that needs them: the **Cloudflare account id** (32 hex characters) for Cloudflare Clef, and the **service address** of a self-hosted backend, with **This service is on my private network** (which allows http and a private address for that one host only). They are not secret. Without them the switch cannot be turned on (`409 DECISION_MODEL_NOT_CONFIGURED`); a malformed address is refused (`400 DECISION_BASE_URL_INVALID`).
- **Key.** OpenAI Decisions has no key field: it uses your organization's OpenAI key from Administration → Setup → Organization AI keys, or the deployment's key; with none, the page links there. A Jev-format backend's key is entered on this page, write-only: it is stored encrypted as a service credential (`decision_model.cloudflare_clef`, `decision_model.typesafe_jev`, `decision_model.jev_self_hosted`; the deployment's tier from this page, an organization's through `PUT /api/service-credentials/org/decision_model/<name>`) and is never shown again. A self-hosted service's key is optional. With no key the switch cannot be turned on (`409 DECISION_MODEL_NO_KEY`).
- **Test.** Sends one made-up question (no user data) to the backend, model and settings on the page (saved or not) and shows pass or fail, a code and the latency. It never shows the question's content, a provider's message, an address or a key (`POST /api/admin/decision-model/test`). `not_configured` means a backend setting is missing.

Every change is recorded in the audit log as `decision_model.settings.changed`: who made it, when, and the switch, backend and model before and after (and the backend settings when they changed; never a key).

CLI: `hexactra settings decision-model admin [--enabled on|off] [--backend <id>] [--model <id>]` and `hexactra settings decision-model test`.

### You: Settings → Decision model

`/settings/decision-model` (`GET|PUT /api/me/decision-model`). It is shown only while the administrator's switch is on.

- **Use the decision model.** Off by default. Turning it off makes all your runs Standard and keeps your policies' choices.
- **Default way of running.** Standard (the default), Decision model, or Compare. It is shown only while your switch is on. It applies to every run whose policy says "Use my default": tasks, one-off runs, and runs started from chat, an AI app or MCP.

CLI: `hexactra settings decision-model show` and `hexactra settings decision-model set --enabled on --default-mode compare`.

### Policy

A run's mode follows the **agent policy** it runs under (E62.16, #1452; it was the task's in E62.8). For each policy, built-in or your own, you choose one of: **Use my default** (the initial value), **On** (the decision model), **Off** (today's agent), or **Compare with today's agent**, under the toggle. A task gets the decision model by using a policy that has it, and so does a chat or a one-off run: whichever policy the run resolves to (the run's, the schedule's, the task's, your default policy or Balanced) decides.

The policy's page (`/settings/agent-policies/{id}`) shows it in an **Agent** section above the editor, with what a run under the policy takes and where that comes from ("Decision model, from the Balanced policy", "Compare, from your settings"). Built-in policies show it too: it is your own setting, not an edit of the policy, so a built-in stays read-only and a policy's spec, version, export and import never change. The section is shown only while the administrator's switch and yours are on; otherwise it is hidden, and your choice is kept (unused) for when they are turned back on. It saves on its own. Deleting a policy deletes its setting.

- REST: `GET|PUT /api/agent-policies/{id}/decision-model` (`agent_policies:read` / `agent_policies:write`): `{ policyId, policyName, agentMode, effective: { mode, source, reason? } }`, where `agentMode` is `default`, `decision_model`, `standard` or `compare`. `id` is `builtin:<key>` or the id of one of your policies (another user's is `404 POLICY_NOT_FOUND`); `409 DECISION_MODEL_OFF` while the administrator's switch or yours is off. Every change is audited as `decision_model.policy_mode_changed`.
- CLI: `hexactra settings decision-model policy <policy> [--mode default|on|off|compare] [--json]` (by id, key such as `balanced`, id prefix or name).
- SDK: `hx.decisionModel.policy(ref)`, `hx.decisionModel.setPolicy(ref, { agentMode })`.

### Task

A task has no agent mode of its own. The task's page shows an **Agent** section (while the administrator's switch and yours are on) that says what its next run takes and why, for example "Next run: Decision model, from the Balanced policy", with a link to that policy, and under it **Safe to run twice** and **Compare now** (E62.12), which stay on the task: whether a task is safe to run twice is a property of its goal, and Compare now is an action on it. The task form has no Agent section.

- REST: `GET|PUT /api/tasks/{id}/decision-model` (`tasks:read` / `tasks:write`): `{ taskId, safeToRunTwice, policy: { id, name }, effective: { mode, source, reason? } }`; `policy` is the one the next run uses (the task's, else your default policy). `PUT` takes only `safeToRunTwice`. Your own tasks only (another user's is `404 DECISION_MODEL_TASK_NOT_FOUND`); `409 DECISION_MODEL_OFF` while a switch is off. A change is audited as `decision_model.task_settings_changed`.
- CLI: `hexactra settings decision-model task <task> [--safe-to-run-twice on|off] [--json]`.
- SDK: `hx.decisionModel.task(id)`, `hx.decisionModel.setTask(id, { safeToRunTwice })`.

### One run

A run can be started in another mode, for that run only: `agentMode` (`standard`, `decision_model` or `compare`) on `POST /api/runs` and `POST /api/tasks/{id}/runs`, `--agent-mode` on `hexactra tasks run` and `hexactra runs start`, and `agentMode` on `hx.tasks.run` and `hx.runs.start`. It is refused with `400 AGENT_MODE_UNAVAILABLE`, before anything is written, while the administrator's switch or yours is off (or the backend has no key). The run's response is unchanged. A batch's rows, scheduled runs, and runs started from chat, an AI app or MCP take no override: they follow their policy's setting, then your default.

## Backends

Two adapters cover every backend; the mapping between their wire formats is mechanical (predicate ↔ noul, `choices` ↔ `criteria`, `input` ↔ `state`). Every call has the same 2 s deadline, the same closed codes (`timeout`, `rate_limited`, `unavailable`, `bad_response`, `refused`, `no_key`, `auth`), logs its backend and pinned model version, and is counted in decision model usage with an **estimated** cost (the published input price; never a bill).

| Backend (`backend`) | Models (`model`, pinned) | Endpoint | Key | Settings | Data handling *(vendor statements)* | Price (input, per million tokens) |
|---|---|---|---|---|---|---|
| **OpenAI Decisions** (`openai`) | `gpt-6-luna` | `POST https://api.openai.com/v1/decisions` | The organization's OpenAI key (AI settings) | none | Zero data retention for eligible organizations; US or EU processing | $0.10 |
| **Cloudflare Clef** (`cloudflare-clef`) | `clef-flash` (default), `clef` | `POST https://api.cloudflare.com/client/v4/accounts/<account id>/ai/run/@cf/cloudflare/<model>` (Workers AI, Jev format) | Cloudflare API token (`decision_model.cloudflare_clef`) | Cloudflare account id | "We don't read, store, or train on your requests or responses" (unless you opt into fine-tuning) | $0.038 |
| **TypeSafe Jev** (`typesafe-jev`) | `jev-1.14.0` (default), `jev-1.13.0` | `POST https://api.typesafe.ai/v1/systemone` | TypeSafe API key (`decision_model.typesafe_jev`) | none | Not trained on customer data; zero retention for enterprise customers only; served from the US West Coast | $0.042 |
| **Self-hosted** (`jev-self-hosted`) | `clef-flash` (default), `clef` (open weights) | `POST <service address>/v1/systemone` | Optional (`decision_model.jev_self_hosted`), sent as a Bearer token | Service address, private-network switch | Nothing leaves your deployment | none counted |

Moving aliases (`jev-latest`, `jev-preview`) are never offered: a pinned version keeps the thresholds valid, and the reply's own `model` (for example `jev-1.14.0`) is recorded as the version. In every case the state sent is the masked mark list, never a screenshot or Secret Material.

For E62.9, `DecisionPortFactory.decisionBackendPort(backendId, who)` (`apps/api/src/decision-model/decision-port.factory.ts`) gives a `DecisionPort` for a backend with the administrator's model and settings.

## What it never does

These hold in every mode, for every backend, and no setting changes them (decision record; threat model [security-decision-model.md](security-decision-model.md); `AGENTS.md`, "MANDATORY: Decision model"):

- **It never takes a commit-class step.** A payment, a send, a typed secret, an upload or an account write is always the agent's model's step, with the gates and intent recording as before. In the second run of a paired comparison, every such step also asks you.
- **It never types.** No answer maps to typing, a field, a file chooser, a navigation or a secret.
- **It never grants anything.** A mode cannot widen a run's allowed sites, switch on a tool or connection, add a recipient, release a secret, create a saved approval or skip a confirmation. No gate reads a decision answer.
- **It never sees a screenshot or Secret Material.** The state sent is the masked list of marks (role, masked label, position) and the plan item; nothing is stored but ids, answers, probabilities and timings.
- **It never stops a run by failing.** A timeout, an error or an unsure answer hands the round back to the agent's model; nothing fails a run.
- **On means it acts (E62.18, #1471).** A run whose agent mode is the decision model acts at every live point (D1, D2, D3, `judge`) on its backend version's threshold (τ = 0.91 for `openai/gpt-6-luna`), in benchmarks and in your runs alike, before E62.7 has measured that threshold. There is no shadow mode. What still holds is in the gate, not in a threshold: p ≥ τ with both orders agreeing and a fit of at least 0.7, never a commit-class action, at most 6 decision-model steps in a row, every action through `executeTool` (Stop, Pause, the gates), and the administrator's kill switch read every round. A Standard run binds no gate at all.
- **It never changes a Standard run.** With the decision model off at any level, a run is byte-identical to one before epic E62 (`apps/api/test/runner-characterisation.db.spec.ts`).
- **It is never reached from MCP or a hosted AI app.** The switches, a policy's mode and comparisons are set only in the console, the CLI or the SDK.
- **It never runs in a benchmark trial's baseline.** A benchmark arm runs in the mode its policy's setting named when the benchmark was created (E62.17): a Standard arm never binds the gate, and a trial stays isolated ([benchmarks](benchmark.md#agent-mode-per-arm-e6217-1460)).

## Status and evidence

The code is complete; the evidence that decides the default is not yet collected (epic E62, paper §10). Reports live in [`docs/whitepapers/experiments/`](../../docs/whitepapers/experiments/README.md), with the commands for each phase:

| Phase | What decides it | Status |
|---|---|---|
| 1 (E62.7) | ≥ 300 recorded rounds replayed offline: ≥ 50% coverage at ≥ 97% agreement, p50 ≤ 300 ms, p95 ≤ 800 ms, ECE ≤ 0.05 | Waiting for recorded rounds (Settings → Run history → **Help improve the agent: keep a masked record of what the agent saw**, on a deployed console) |
| 2 | Shadow agreement in closed loop on the benchmark suite | The benchmark measures it (E62.17: an arm whose policy says On runs the decision model in shadow; the scorecard shows decision calls, D1 agreement with the LLM, latency and estimated cost). Waiting for phase 1 and a run on a real node |
| 3 | Decision model on against off, several trials | Waiting for phase 2 |
| 4 | Your chosen tasks under a policy in Compare mode, ≥ 10 runs per mode each | Waiting for phase 3 |
| 5 | The default way of running | Your decision, from the reports |

Until phase 1 passes, every threshold is provisional (not yet measured). Since E62.18 a provisional threshold still acts: turning the decision model On makes it take the routine steps it is sure of, so a benchmark compares the two agents for real. E62.7 replaces the τ with a measured one.

## How a run's mode is chosen

`resolveAgentMode` (`apps/api/src/decision-model/resolve-agent-mode.ts`) decides, once, when a run starts:

1. If the administrator's switch is off, or the backend has no key or lacks a setting it needs, the run is **Standard**.
2. If your own switch is off, the run is **Standard**.
3. Otherwise the run's own override wins, then your setting for the policy the run resolved to, then your default way of running.

The run records which of these decided it (`run`, `policy`, `user`, or `forced_standard` with the reason; a run resolved before E62.16 may read `task`) in `dm_runs` (nothing is written while the administrator's switch is off). The result is copied into the run's policy snapshot as `decisionModel: { mode, source }`, **only when the mode is not Standard**: a Standard run's snapshot is exactly as before. The runner reads only the snapshot; a later change of the policy's setting or of your settings never changes a live run. A mode changes nothing else: the run's allowed sites, confirmation, budgets and models are the same in every mode. A benchmark trial takes its arm's mode, frozen in the benchmark's config when it was created (E62.17, [benchmarks](benchmark.md#agent-mode-per-arm-e6217-1460)), never your settings at run time; only the administrator's switch and the key are read again as it starts (off: Standard, `forced_standard`). A trial of a Standard arm records nothing. During the run, only the administrator's kill switch is read again, before every decision-model step.

## In a run: the decision gate (E62.9)

A run whose mode is `decision_model` (a Decision-model arm of a comparison included) gets a **decision gate** before the LLM call of each round (`decisionRound`, `packages/hexactra-agent/src/decision-gate.ts`; the browser's side is `browserDecisionProfile`, `packages/hexactra-browser-agent/src/decision/gate.ts`). The API binds it only through `decisionGateFor` (`apps/api/src/runner/host/decision-port.ts`), which goes through `decisionPortFor`: a Standard run's snapshot has no `decisionModel` field, so nothing is constructed and the run is byte-identical (`runner-characterisation.db.spec.ts` passes unchanged).

**Shadow first.** By default the gate only asks and records: the LLM still takes every step. A point acts only when the run's snapshot lists it in `decisionModel.live` (`'d1' | 'd2' | 'd3' | 'judge'`), resolved when the run starts (E62.10, [below](#live-decision-points-low-risk-first-e6210)), AND the answering model version's thresholds are calibrated for it. A shadow run's actions are exactly the Standard run's.

**When it asks.** Every round, unless one of these sends the round straight to the LLM without asking:

- no plan item is in progress (the decision model works only inside the LLM's current item);
- the run has escalated, or is on its capable model;
- the administrator's kill switch is off, or the backend has no key (read fresh every round: turning it off mid-run sends the next round to the LLM);
- the decision model's last step did not land (D2 said no, or the step failed), until the LLM next acts (E62.11: a round in which the LLM only reads, talks or updates its plan leaves the page as it was, so the decision model still waits);
- it has taken 6 steps in a row (the LLM looks again);
- a stall was seen since the LLM last updated the plan;
- the run is a benchmark baseline;
- the LLM has something to read this round (a nudge, a warning, the owner's guidance), or a step's outcome is unknown, or a confirmation is waiting;
- Stop or Pause is requested.

**One call per round.** All questions go in one request: D1 (the next routine mark) asked twice with the options in two shuffled orders, "does it fit the plan item", D2 (did the last decision-model step land) and D3 (the page type). The call has a 2 s limit (the same as the adapters' and the threat model's) and is cancelled by Stop or Pause.

**When it acts.** Only on a live D1 answer with p ≥ τ (from the thresholds table for the backend and model version, `DECISION_THRESHOLDS`; `openai/gpt-6-luna` is seeded with τ = 0.91, provisional until E62.7's calibration, and a provisional row never acts: E62.10), the same answer in both orders, not `none`, a fit of at least 0.7, and a routine action: a click on a mark that is still a routine click, a scroll, or a short wait (only for a page D3 says is still loading, while D3 is live). A model version with no row in the table, or a row provisional for the point, never acts (`not_calibrated`). Otherwise the round is the LLM's, and when the decision model was simply unsure the run log says so: "The decision model was unsure (p=0.62) between [14] and [22]." (since E62.11 with its reason after a colon; [below](#live-next-step-decisions-d1-and-d2-e6211)).

**Never commit-class, never typing.** The action runs through `executeTool` with every gate, exactly like the LLM's. A tool declared `commits`, or a call that would open an intent (a payment, a send, a typed secret), is refused before anything is sent and the round goes to the LLM; no option maps to typing, a field, a file chooser, a navigation or a secret. `apps/api/test/architecture/decision-gate.spec.ts` proves it, and that no gate reads a decision answer.

**The record.** Every question asked is one row of `dm_decisions` (`run_id`, `user_id`, `round`, `seq`, `point` `d1|fits|d2|d3`, `backend`, `model`, `model_version`, `answer`, `p`, `agree`, `acted`, `hand_back`, `tool`, `latency_ms`, `live`): ids, values and numbers only, never the page state. The rows go with their run and with their owner. The usage of each call is counted by the backend adapter (`dm_run_usage`, `dm_usage_daily`). Who decided a step is a join on `seq`: a step with an acting row was the decision model's (`DecisionGateService.deciders`); `run_steps` has no column for it.

## Comparing the modes

Compare runs the two modes side by side on your own task (E62.12, #1407; decision record, "Comparing the modes"). Compare is never a mode a run runs: each run of a comparison is either Standard or Decision model, decided when it starts. A run of a comparison is an ordinary run, with its own run page, trace, findings and audit trail. Both kinds are recorded in `dm_comparisons` (`id`, the task, `kind` `alternate` or `paired`, `order` `standard_first` or `decision_model_first`, `status`, `stopReason`, the two run ids, `createdAt`), and each run's `dm_runs.comparison_id` names its comparison.

### Alternate (a task whose policy is in Compare mode)

Each new run of a task whose mode resolves to Compare takes the other mode from the task's last one: Standard, Decision model, Standard, Decision model. Scheduled runs alternate too. Two consecutive runs make one alternate comparison. The turn is decided under a lock on the task, so two runs starting at once never take the same mode, and a retried start keeps its turn. A run with no task (a one-off run or a chat under a Compare policy, or with `agentMode: compare`) has nothing to alternate with and runs Standard.

### Paired: Compare now

**Compare now** runs the task twice, **back to back**: the second run is queued until the first one ends, never at the same time. Both runs get the same values (the second gets the values the first ran with), the same profile and the same machine (the one the first ran on, with no fallback to another). The order alternates between comparisons: Standard first, then Decision model first.

- **Safe to run twice.** Compare now is refused (`409 COMPARE_NOT_SAFE`) unless you turned on the task's **Safe to run twice**. The switch sits next to the button, which is disabled with the reason until it is on.
- **The second run asks first.** In the second run, every commit-class step (a payment, a send, an upload, a change through one of your accounts) asks you, whatever the task's confirmation setting and whatever is switched on, and **no saved approval covers it**. The run knows it is the second from the comparison's own record, written before either run existed; nothing the model or a page says changes it.
- **Stop.** Stop on the first run means the second never starts. **Stop** on the pair (on the task page, `POST /api/decision-model/comparisons/{id}/stop`, or `hexactra tasks compare <task> --stop <id>`) cancels the run that is live and starts nothing more. Stop on the second run ends the pair. A first run that ended with a step of unknown outcome does not start the second either.
- **Never started twice.** The two run ids are chosen when the comparison is created, so the second run can only ever be created once; a second Compare now while a pair runs is refused (`409 COMPARISON_LIVE`).
- **On the task page:** the Agent section shows **Compare now** while the decision model is available, with the pair's status ("First run (Standard) running; second run (Decision model) queued") and links to both runs.
- REST: `POST /api/tasks/{id}/decision-model/compare` (`runs:write`; optional `inputs`), `GET /api/tasks/{id}/decision-model/comparisons`, `GET /api/decision-model/comparisons/{id}` (`runs:read`), `POST /api/decision-model/comparisons/{id}/stop` (`runs:write`). `400 AGENT_MODE_UNAVAILABLE` while the decision model is off for you.
- CLI: `hexactra tasks compare <task> [--input name=value] [--stop <comparison>] [--json]`.
- SDK: `hx.decisionModel.compare(taskId)`, `hx.decisionModel.comparison(id)`, `hx.decisionModel.comparisons(taskId)`, `hx.decisionModel.stopComparison(id)`.
- MCP: nothing. Comparing the modes is your act, in the console, the CLI or the SDK.

In a policy snapshot, the Decision-model arm of a comparison carries `decisionModel: { mode: 'decision_model', source, comparisonId, arm }` (`arm` is `first` or `second`). The Standard arm has **no** `decisionModel` field at all: its snapshot is exactly a Standard run's, and its arm is recorded only in `dm_runs` and `dm_comparisons`.

## The comparison view (E62.13)

Every number here is the server's, computed from the run rows (`runs`, `run_steps`, `questions`, `dm_runs`, `dm_decisions`); nothing is asked of a model and nothing is stored for it.

### A comparison's Compare page

**Open the comparison** next to the pair's status in the task's Agent section (and each comparison on the task's Modes tab) opens `/decision-model/comparisons/{id}`: the two runs side by side, with for each its outcome, working time, model time, model calls, tokens (in, out, cached), the LLM's cost, the decision model's calls and cost (always an **estimate**, from its published price), steps, who decided each step, the hand-backs to the LLM by reason, stalls, escalations, questions to you (and takeovers), the findings, and whether the task's outputs are equal (keys only, never a value). Below, the two timelines: side by side on a wide screen, one under the other on a narrow one, each step with its decider. Step summaries are masked as in the run trace. A queued second run shows as not started; a deleted run as deleted.

**Who decided a step:**

- **Decision model:** a `dm_decisions` row for the run that acted (`acted`) has the step's seq.
- **Procedure:** a Knowledge Graph replay (or `run_procedure`) ran the step. The replay notes the seqs of the steps it runs in the run's memory (`kgraphStepSeqs` in `runs.transcript`); a run from before E62.13 has none, so its replayed steps count as the LLM's.
- **LLM:** any other action, observation, finish or handoff step. Notes, routing and the end step are no one's.

### A task's Modes tab

On the task page, a **Modes** tab appears next to Overview while the decision model is available to you (`?tab=modes` opens it). It reads the task's newest finished runs (50 by default, 2 to 200; benchmark trials excluded; a run with no decision-model record counts as Standard) and shows, per mode, the success rate and the median of working time, model time, model calls, tokens, cost, the decision model's estimated cost, steps, stalls, escalations, questions and takeovers, each with its spread, then the decision model's change against Standard in the **benchmark's words**: better, worse, no change or within noise. Below it, the task's comparisons, each linking to its Compare page.

The rule is the benchmark's (`apps/api/src/benchmark/scorecard.ts`): a success rate has its 95% Wilson interval; when the two intervals overlap the change is **within noise**, otherwise better or worse by its sign; a zero change is no change. For a median the interval is the middle half of the runs (25th to 75th percentile, nearest rank); a mode with fewer than 2 runs has no interval, so its change reads within noise: one pair is never a win.

### The run dataset and the analyzer

While at least one run of the export has a decision-model record, the run dataset (`run-dataset` export) adds the columns `agent_mode`, `agent_mode_source`, `comparison_id`, `steps_by_llm`, `steps_by_decision_model`, `steps_by_procedure`, `decision_model_calls` and `decision_model_cost_usd_estimate`. With none, its columns are exactly what they were. `node scripts/runs/analyze-dataset.mjs <file>` prints "By agent mode" (finished runs per mode: success, median time, model calls, cost, the decision model's estimated cost and the steps by decider) and the number of comparisons.

### Clients

- REST: `GET /api/decision-model/comparisons/{id}/report` (`runs:read`), `GET /api/tasks/{id}/decision-model/modes?last=50` (`tasks:read`, `runs:read`). Another user's comparison or task answers `404`.
- CLI: `hexactra tasks compare <task> --report <comparison> [--steps]`, `hexactra tasks compare <task> --modes [--last <n>]` (`--json` for the raw answer).
- SDK: `hx.decisionModel.comparisonReport(id)`, `hx.decisionModel.modes(taskId, { last })`.
- MCP: nothing.
**The record.** Every question asked is one row of `dm_decisions` (`run_id`, `user_id`, `round`, `seq`, `point` `d1|fits|d2|d3`, and for the Knowledge Graph (E62.10) `judge|refind|rf_fits|mismatch`, `backend`, `model`, `model_version`, `answer`, `p`, `agree`, `acted`, `hand_back`, `tool`, `latency_ms`, `live`): ids, values and numbers only, never the page state. The rows go with their run and with their owner. The usage of each call is counted by the backend adapter (`dm_run_usage`, `dm_usage_daily`). Who decided a step is a join on `seq`: a step with an acting row that names a tool was the decision model's (`DecisionGateService.deciders`; a D3 that started the sign-in routine and a Knowledge Graph answer name no step of their own); `run_steps` has no column for it.

## Live decision points, low risk first (E62.10)

The first points that may act are the ones whose sub-goal is already fixed (white paper §6, D3 and D5): the page type, and the Knowledge Graph replay's judge and re-find. They act only while the run's agent mode is `decision_model`; every action goes through `executeTool`; a failure never fails a run.

**Which points are live.** Resolved once, at the run's first advance, into the snapshot's `decisionModel.live` (`resolveLivePoints`, `apps/api/src/decision-model/live-points.ts`). A point is live only when all hold:

1. the run's mode is `decision_model` (`compare` stays in shadow until E62.12);
2. the point is in the server constant `LIVE_POINTS`, extended point by point once its go rule is met on the benchmark. Today: `d1` and `d2` (E62.11), `d3` and `judge`;
3. the administrator's backend and model have thresholds that are **not provisional** for that point (`isPointCalibrated`; a row's `provisional` is `true`, `false` or the list of points still provisional).

The gate checks the answering version's row again at every question (`not_calibrated` otherwise).

> **The state today (E62.18, #1471).** The only thresholds row (`openai/gpt-6-luna`) is provisional until E62.7 measures it on phase 1 data. A decision-model run reads it through `ACTING_THRESHOLDS` (`src/decision-model/acting-thresholds.ts`: the row's τ, `provisional` read as false), both for its live points at run start and in the gate, so **every point acts** in a decision-model run. The raw table's provisional rule is kept for tests that pass it explicitly. The code path is complete and is tested with the fake decision port and test-only non-provisional thresholds (`TEST_DECISION_THRESHOLDS`, `@marinoscar/hexactra-agent/testing`). When E62.7 ships a measured row, the points it calibrates act with no other change.

**D3, the page type.** Each type starts the behaviour that already exists for it (`browserDecisionProfile`):

| D3 says | What happens |
|---|---|
| `content` | D1 goes on |
| `loading` | the decision model's short wait, then the next round looks again |
| `banner` | a real click (`click_mark`, the extension's trusted click, E58.9) on the banner's **own** close control: the one routine mark whose whole label is a close word (the interrupt handler's list). None, or several: the LLM's. A banner over the next click's target is still closed or scrolled past by the extension on that click |
| `sign_in` | the Knowledge Graph's learned sign-in routine (E59.1), through the host's `signInPage` hook: bound only when the run uses the Knowledge Graph and the owner has routines; it applies only on its site's sign-in page, once per run, and runs at the next chunk boundary exactly as after a navigation. No hook, or it does not apply: the LLM's |
| `captcha`, `error` | always the LLM's |

The decision model never types: the routine types the saved login through the fabric, as it does today, and the record names `sign_in_routine` (no step of its own).

**D5, the Knowledge Graph replay.** `@marinoscar/hexactra-kgraph` gets a `DecisionKgraphPort` (`judge`, `locate`, `classify`) that the harness bridge builds over the run's decision port (`harnessDecisions(ctx)`; null in every run without one). The console binds it in `runner/host/kgraph/replay.ts` and `sub-procedure.ts` with `withDecisionModel(harnessJudge(...), decisions)` and the ladder's `classify` option:

- a **`judge` step** whose fields are yes/no or one of a list (at most 5 fields) asks the decision model instead of the `fast`-tier call; a field name and its values are data in the state, never a prompt; option ids are ours (`v0`, `v1`, ...). A free-text or number field, shadow, a low p or disagreeing orders: the `fast`-tier judge answers, as before. The procedure is unchanged: a judge step still stores no run-written instruction;
- the recovery ladder's **re-find** (rung 4) asks a Choice over the top 20 numbered controls (two shuffled orders) and the companion yes/no "is the control on the page now?". An agreeing answer at p ≥ τ with a yes of at least 0.7 is the mark (the server still checks it exists and its role fits); a confident "no" ends the rung without the model call; anything else is the model rung, as before;
- a **mismatch** is classified (`interrupt`, `different_page`, `same_page`): another page hands over at once (no rung, no model call); an interrupt tries rung 2 first, and when no detector names it the page's one close control is clicked (through `executeTool`); anything else runs the ladder in its order.

**Not run here.** The issue's benchmark criterion (the Knowledge Graph and banner challenges on a real node, success not worse and fewer `fast`-tier calls) needs a real node and calibrated thresholds; it has not been run.

## Live next-step decisions: D1 and D2 (E62.11)

`LIVE_POINTS` is now `d1`, `d2`, `d3` and `judge`: the decision model may pick the next routine step inside the LLM's plan item (D1) and check on the next observation that it landed (D2).

> **D1 and D2 act (E62.18).** A decision-model run reads the provisional row as calibrated (`ACTING_THRESHOLDS`), so D1 and D2 act on τ = 0.91. Still to do: the phase 3 go rule (paper §10: success not worse within the noise band, model time per run at least 30% lower, cost per success lower, no decision-model step on a commit-class action) has to be met on the benchmark on a real node. It has not been run.

**When D1 acts.** All must hold: p ≥ the version's τ for D1 (the lower of the two orders'); both option orders chose the same option; the companion yes/no ("does it fit the plan item") is yes at 0.7 or more; the action is a click on a routine mark, a scroll or the short wait; and it is not commit-class.

- **No select.** The browser toolset has no routine tool that picks one of a list's own options on a mark, so D1 never offers one: a `<select>` is the LLM's.
- **Never typing.** The issue text allowed typing a value that already exists (a task parameter, a saved login typed by the fabric). The decision record and the threat model say the decision model never types, and the decision record wins: D1 has no typing option. A sign-in page is the learned routine's (D3), which types the saved login through the fabric as before.

**Submit controls are the LLM's.** D1 never offers a control that submits a form (`routineMark`, `excludedMarkReason` → `submit`, `@marinoscar/hexactra-browser-agent/decision`):

- an `<input type=submit>` or `type=image`;
- a label or selector that says submit, send, confirm, place order or pay (`DECISION_SUBMIT_WORDS`; a bare "Submit", which the risk gate's phrase table calls ordinary, and "Send code" too). The Knowledge Graph's never-click words are unchanged (their drift test still holds);
- a `<button>`'s type and form are not in the mark list, so the page is read once more just before a live click (`stillRoutine`, the risk gate's own describe script: a read, not a step). A `<button type=submit>`, a `<button>` with no type inside a form (its default action submits it), or anything the risk gate's table calls a commitment (`classifyTarget`, which decides when a click opens an intent) hands the round back as `commit_class`, and nothing is clicked. When the page cannot say, the mark's own facts are read, as the risk gate does. Only a live click reads the page: a shadow round sends nothing more to the fabric.

**D2 on the next observation.** After a decision-model step, the next round asks whether it landed. A "no" (or a yes below 0.7) sends that round to the LLM, and no decision-model step runs until the LLM acts. A stall waits for the LLM's next plan update instead, as the decision record says.

**Each hand-back tells the LLM why, in one line** (ids and numbers, never a label), and its reason is the row's `hand_back`:

| Reason | `hand_back` | The line |
|---|---|---|
| low p | `low_p` | The decision model was unsure (p=0.62) between [14] and [22]: its confidence was below its threshold. |
| the orders disagree | `orders_disagree` | … between [14] and [22]: it chose differently when the options were reordered. |
| does not fit the plan item | `fits_low` | … between [14] and [22]: it was not sure its choice fits the current plan item. |
| none fits | `none` | The decision model found no routine option that fits the current plan item. |
| commit-class | `commit_class` | The decision model left the next step ([14]) to you: it submits a form or commits, which the decision model never does. |
| did not land | `not_landed` | The decision model's last step ([14]) did not seem to land: look at the page and decide the next step. |
| stall | `stall` | The decision model's steps ([14]) made no progress on the page: it waits until you next update the plan. |

A line is given only for a live point (a shadow round tells the LLM nothing). A stall is a hand-back only when it came on the decision model's own steps; it is recorded as one `d1` row with no answer and no p (nothing was asked). Stop between two decision-model steps is the loop's own check: the second is never asked or run (`decision-next-step.db.spec.ts`).
