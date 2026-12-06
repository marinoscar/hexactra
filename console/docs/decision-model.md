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

A run whose mode is `decision_model` or `compare` gets a **decision gate** before the LLM call of each round (`decisionRound`, `packages/hexactra-agent/src/decision-gate.ts`; the browser's side is `browserDecisionProfile`, `packages/hexactra-browser-agent/src/decision/gate.ts`). The API binds it only through `decisionGateFor` (`apps/api/src/runner/host/decision-port.ts`), which goes through `decisionPortFor`: a Standard run's snapshot has no `decisionModel` field, so nothing is constructed and the run is byte-identical (`runner-characterisation.db.spec.ts` passes unchanged).

**Shadow first.** By default the gate only asks and records: the LLM still takes every step. A point acts only when the run's snapshot lists it in `decisionModel.live` (`'d1' | 'd2' | 'd3' | 'judge'`), resolved when the run starts (E62.10, [below](#live-decision-points-low-risk-first-e6210)), AND the answering model version's thresholds are calibrated for it. A shadow run's actions are exactly the Standard run's.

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

**One call per round.** All questions go in one request: D1 (the next routine mark) asked twice with the options in two shuffled orders, "does it fit the plan item", D2 (did the last decision-model step land) and D3 (the page type). The call has a 2 s limit (the same as the adapters' and the threat model's) and is cancelled by Stop or Pause.

**When it acts.** Only on a live D1 answer with p ≥ τ (from the thresholds table for the backend and model version, `DECISION_THRESHOLDS`; `openai/gpt-6-luna` is seeded with τ = 0.91, provisional until E62.7's calibration, and a provisional row never acts: E62.10), the same answer in both orders, not `none`, a fit of at least 0.7, and a routine action: a click on a mark that is still a routine click, a scroll, or a short wait (only for a page D3 says is still loading, while D3 is live). A model version with no row in the table, or a row provisional for the point, never acts (`not_calibrated`). Otherwise the round is the LLM's, and when the decision model was simply unsure the run log says so: "The decision model was unsure (p=0.62) between [14] and [22]."

**Never commit-class, never typing.** The action runs through `executeTool` with every gate, exactly like the LLM's. A tool declared `commits`, or a call that would open an intent (a payment, a send, a typed secret), is refused before anything is sent and the round goes to the LLM; no option maps to typing, a field, a file chooser, a navigation or a secret. `apps/api/test/architecture/decision-gate.spec.ts` proves it, and that no gate reads a decision answer.

**The record.** Every question asked is one row of `dm_decisions` (`run_id`, `user_id`, `round`, `seq`, `point` `d1|fits|d2|d3`, and for the Knowledge Graph (E62.10) `judge|refind|rf_fits|mismatch`, `backend`, `model`, `model_version`, `answer`, `p`, `agree`, `acted`, `hand_back`, `tool`, `latency_ms`, `live`): ids, values and numbers only, never the page state. The rows go with their run and with their owner. The usage of each call is counted by the backend adapter (`dm_run_usage`, `dm_usage_daily`). Who decided a step is a join on `seq`: a step with an acting row that names a tool was the decision model's (`DecisionGateService.deciders`; a D3 that started the sign-in routine and a Knowledge Graph answer name no step of their own); `run_steps` has no column for it.

## Live decision points, low risk first (E62.10)

The first points that may act are the ones whose sub-goal is already fixed (white paper §6, D3 and D5): the page type, and the Knowledge Graph replay's judge and re-find. They act only while the run's agent mode is `decision_model`; every action goes through `executeTool`; a failure never fails a run.

**Which points are live.** Resolved once, at the run's first advance, into the snapshot's `decisionModel.live` (`resolveLivePoints`, `apps/api/src/decision-model/live-points.ts`). A point is live only when all hold:

1. the run's mode is `decision_model` (`compare` stays in shadow until E62.12);
2. the point is in the server constant `LIVE_POINTS`, extended point by point once its go rule is met on the benchmark. Today: `d3` and `judge`;
3. the administrator's backend and model have thresholds that are **not provisional** for that point (`isPointCalibrated`; a row's `provisional` is `true`, `false` or the list of points still provisional).

The gate checks the answering version's row again at every question (`not_calibrated` otherwise).

> **The honest state today.** The only thresholds row (`openai/gpt-6-luna`) is provisional until E62.7 measures it on phase 1 data. So **nothing acts live in production yet**: every point runs in shadow. The code path is complete and is tested with the fake decision port and test-only non-provisional thresholds (`TEST_DECISION_THRESHOLDS`, `@marinoscar/hexactra-agent/testing`). When E62.7 ships a measured row, `d3` and `judge` act with no other change.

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
