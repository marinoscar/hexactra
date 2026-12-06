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
- **Key.** OpenAI Decisions has no key field: it uses your organization's OpenAI key from Administration → AI → Organization keys, or the deployment's key; with none, the page links there. A Jev-format backend's key is entered on this page, write-only: it is stored encrypted as a service credential (`decision_model.cloudflare_clef`, `decision_model.typesafe_jev`, `decision_model.jev_self_hosted`; the deployment's tier from this page, an organization's through `PUT /api/service-credentials/org/decision_model/<name>`) and is never shown again. A self-hosted service's key is optional. With no key the switch cannot be turned on (`409 DECISION_MODEL_NO_KEY`).
- **Test.** Sends one made-up question (no user data) to the backend, model and settings on the page (saved or not) and shows pass or fail, a code and the latency. It never shows the question's content, a provider's message, an address or a key (`POST /api/admin/decision-model/test`). `not_configured` means a backend setting is missing.

Every change is recorded in the audit log as `decision_model.settings.changed`: who made it, when, and the switch, backend and model before and after (and the backend settings when they changed; never a key).

CLI: `hexactra settings decision-model admin [--enabled on|off] [--backend <id>] [--model <id>]` and `hexactra settings decision-model test`.

### You: Settings → Decision model

`/settings/decision-model` (`GET|PUT /api/me/decision-model`). It is shown only while the administrator's switch is on.

- **Use the decision model.** Off by default. Turning it off makes all your runs Standard and keeps your tasks' choices.
- **Default way of running.** Standard (the default), Decision model, or Compare. It is shown only while your switch is on. It applies to every run whose task says "Use my default": new tasks, one-off runs, and runs started from chat, an AI app or MCP.

CLI: `hexactra settings decision-model show` and `hexactra settings decision-model set --enabled on --default-mode compare`.

### Task

Each task chooses one of: **Use my default** (the initial value), **On** (the decision model), **Off** (today's agent), or **Compare with today's agent**, under the toggle (E62.8, #1403). The task's page and its edit page show it in an **Agent** section, with what the next run takes and where that comes from ("Compare, from your settings", "Decision model, from this task"). The section is shown only while the administrator's switch and yours are on; otherwise it is hidden, and the task's choice is kept (unused) for when they are turned back on. It saves on its own, like the Knowledge Graph's control; the task's own routes and responses are unchanged.

- REST: `GET|PUT /api/tasks/{id}/decision-model` (`tasks:read` / `tasks:write`): `{ taskId, agentMode, safeToRunTwice, effective: { mode, source, reason? } }`, where `agentMode` is `default`, `decision_model`, `standard` or `compare`. Your own tasks only (another user's is `404 DECISION_MODEL_TASK_NOT_FOUND`); `409 DECISION_MODEL_OFF` while the administrator's switch or yours is off. Every change is audited as `decision_model.task_mode_changed`. `safeToRunTwice` (off by default) is the flag a paired comparison needs (E62.12).
- CLI: `hexactra settings decision-model task <task> [--mode default|on|off|compare] [--safe-to-run-twice on|off] [--json]`.
- SDK: `hx.decisionModel.task(id)`, `hx.decisionModel.setTask(id, { agentMode })`.

### One run

A run can be started in another mode, for that run only: `agentMode` (`standard`, `decision_model` or `compare`) on `POST /api/runs` and `POST /api/tasks/{id}/runs`, `--agent-mode` on `hexactra tasks run` and `hexactra runs start`, and `agentMode` on `hx.tasks.run` and `hx.runs.start`. It is refused with `400 AGENT_MODE_UNAVAILABLE`, before anything is written, while the administrator's switch or yours is off (or the backend has no key). The run's response is unchanged. A batch's rows, scheduled runs, and runs started from chat, an AI app or MCP take no override: they follow the task's setting, then your default.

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

## How a run's mode is chosen

`resolveAgentMode` (`apps/api/src/decision-model/resolve-agent-mode.ts`) decides, once, when a run starts:

1. If the administrator's switch is off, or the backend has no key or lacks a setting it needs, the run is **Standard**.
2. If your own switch is off, the run is **Standard**.
3. Otherwise the run's own override wins, then the task's setting, then your default way of running.

The run records which of these decided it (`run`, `task`, `user`, or `forced_standard` with the reason) in `dm_runs` (nothing is written while the administrator's switch is off). The result is copied into the run's policy snapshot as `decisionModel: { mode, source }`, **only when the mode is not Standard**: a Standard run's snapshot is exactly as before. The runner reads only the snapshot; a later change of the task or of your settings never changes a live run. A mode changes nothing else: the run's allowed sites, confirmation, budgets and models are the same in every mode. A benchmark trial stays Standard and records nothing (a benchmark sets a mode per arm in a later issue). During the run, only the administrator's kill switch is read again, before every decision-model step.

## In a run: the decision gate (E62.9)

A run whose mode is `decision_model` (a Decision-model arm of a comparison included) gets a **decision gate** before the LLM call of each round (`decisionRound`, `packages/hexactra-agent/src/decision-gate.ts`; the browser's side is `browserDecisionProfile`, `packages/hexactra-browser-agent/src/decision/gate.ts`). The API binds it only through `decisionGateFor` (`apps/api/src/runner/host/decision-port.ts`), which goes through `decisionPortFor`: a Standard run's snapshot has no `decisionModel` field, so nothing is constructed and the run is byte-identical (`runner-characterisation.db.spec.ts` passes unchanged).

**Shadow first.** By default the gate only asks and records: the LLM still takes every step. A point acts only when the run's snapshot lists it in `decisionModel.live` (`'d1' | 'd2' | 'd3' | 'judge'`, empty by default; the calibration and benchmark issues set it). A shadow run's actions are exactly the Standard run's.

**When it asks.** Every round, unless one of these sends the round straight to the LLM without asking:

- no plan item is in progress (the decision model works only inside the LLM's current item);
- the run has escalated, or is on its capable model;
- the administrator's kill switch is off, or the backend has no key (read fresh every round: turning it off mid-run sends the next round to the LLM);
- the decision model's last step did not land (D2 said no);
- it has taken 6 steps in a row (the LLM looks again);
- a stall was seen since the LLM last updated the plan;
- the run is a benchmark baseline;
- the LLM has something to read this round (a nudge, a warning, the owner's guidance), or a step's outcome is unknown, or a confirmation is waiting;
- Stop or Pause is requested.

**One call per round.** All questions go in one request: D1 (the next routine mark) asked twice with the options in two shuffled orders, "does it fit the plan item", D2 (did the last decision-model step land) and D3 (the page type). The call has a 1.5 s limit and is cancelled by Stop or Pause.

**When it acts.** Only on a live D1 answer with p ≥ τ (from the thresholds table for the backend and model version, `DECISION_THRESHOLDS`; `openai/gpt-6-luna` is seeded with τ = 0.91, provisional until E62.7's calibration), the same answer in both orders, not `none`, a fit of at least 0.7, and a routine action: a click on a mark that is still a routine click, a scroll, or a short wait (only for a page D3 says is still loading, while D3 is live). A model version with no row in the table never acts (`not_calibrated`). Otherwise the round is the LLM's, and when the decision model was simply unsure the run log says so: "The decision model was unsure (p=0.62) between [14] and [22]."

**Never commit-class, never typing.** The action runs through `executeTool` with every gate, exactly like the LLM's. A tool declared `commits`, or a call that would open an intent (a payment, a send, a typed secret), is refused before anything is sent and the round goes to the LLM; no option maps to typing, a field, a file chooser, a navigation or a secret. `apps/api/test/architecture/decision-gate.spec.ts` proves it, and that no gate reads a decision answer.

**The record.** Every question asked is one row of `dm_decisions` (`run_id`, `user_id`, `round`, `seq`, `point` `d1|fits|d2|d3`, `backend`, `model`, `model_version`, `answer`, `p`, `agree`, `acted`, `hand_back`, `tool`, `latency_ms`, `live`): ids, values and numbers only, never the page state. The rows go with their run and with their owner. The usage of each call is counted by the backend adapter (`dm_run_usage`, `dm_usage_daily`). Who decided a step is a join on `seq`: a step with an acting row was the decision model's (`DecisionGateService.deciders`); `run_steps` has no column for it.

## Comparing the modes

Compare runs the two modes side by side on your own task (E62.12, #1407; decision record, "Comparing the modes"). Compare is never a mode a run runs: each run of a comparison is either Standard or Decision model, decided when it starts. A run of a comparison is an ordinary run, with its own run page, trace, findings and audit trail. Both kinds are recorded in `dm_comparisons` (`id`, the task, `kind` `alternate` or `paired`, `order` `standard_first` or `decision_model_first`, `status`, `stopReason`, the two run ids, `createdAt`), and each run's `dm_runs.comparison_id` names its comparison.

### Alternate (a task in Compare mode)

Each new run of the task takes the other mode from the task's last one: Standard, Decision model, Standard, Decision model. Scheduled runs alternate too. Two consecutive runs make one alternate comparison. The turn is decided under a lock on the task, so two runs starting at once never take the same mode, and a retried start keeps its turn. A run with no task (a one-off run with `agentMode: compare`) has nothing to alternate with and runs Standard.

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
