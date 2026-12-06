# Decision model (experimental)

The decision model is a second way to run (epic E62, #1395). A fast decision model takes the agent's routine steps inside the plan the agent's model set, and hands every other step back to that model. You can compare it side by side with today's agent. It is experimental and off by default at every level, and nothing about it shows until your administrator turns it on. Design: [decision record](decisions/decision-model.md); threat model: [security-decision-model.md](security-decision-model.md).

## Settings

There are three levels. Each one is off until someone turns it on.

### Administrator: Administration → Settings → Decision model

`/admin/settings/decision-model` (`GET|PUT /api/admin/decision-model`, `system_settings:read` / `:write`).

- **Enable decision model (experimental).** Off by default. While it is off, every run is Standard, and users see no decision model setting. Turning it off is a **kill switch**: a run in progress hands its next step back to the agent's model, new runs are Standard, and every user's and task's choice is kept for when it is turned back on.
- **Backend.** One of the backends this console has. **OpenAI Decisions** is the default, and today the only one. There is no free-text endpoint.
- **Model.** One of the backend's pinned models. OpenAI Decisions uses `gpt-6-luna`.
- **Key.** There is no key field. The backend uses your organization's key for its provider (an OpenAI key for OpenAI Decisions), from Administration → AI → Organization keys, or the deployment's key. With no key, the page says so and links there, and the switch cannot be turned on (`409 DECISION_MODEL_NO_KEY`).
- **Test.** Sends one made-up question (no user data) and shows pass or fail, a code and the latency. It never shows the question's content, a provider's message or a key (`POST /api/admin/decision-model/test`).

Every change is recorded in the audit log as `decision_model.settings.changed`: who made it, when, and the switch, backend and model before and after.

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

## How a run's mode is chosen

`resolveAgentMode` (`apps/api/src/decision-model/resolve-agent-mode.ts`) decides, once, when a run starts:

1. If the administrator's switch is off, or the backend has no key, the run is **Standard**.
2. If your own switch is off, the run is **Standard**.
3. Otherwise the run's own override wins, then the task's setting, then your default way of running.

The run records which of these decided it (`run`, `task`, `user`, or `forced_standard` with the reason) in `dm_runs` (nothing is written while the administrator's switch is off). The result is copied into the run's policy snapshot as `decisionModel: { mode, source }`, **only when the mode is not Standard**: a Standard run's snapshot is exactly as before. The runner reads only the snapshot; a later change of the task or of your settings never changes a live run. A mode changes nothing else: the run's allowed sites, confirmation, budgets and models are the same in every mode. A benchmark trial stays Standard and records nothing (a benchmark sets a mode per arm in a later issue). During the run, only the administrator's kill switch is read again, before every decision-model step.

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
