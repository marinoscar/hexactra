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

Each task chooses one of: Use my default, On, Off, or Compare with today's agent. This control arrives with E62.8 (#1403).

## How a run's mode is chosen

`resolveAgentMode` (`apps/api/src/decision-model/resolve-agent-mode.ts`) decides, once, when a run starts:

1. If the administrator's switch is off, or the backend has no key, the run is **Standard**.
2. If your own switch is off, the run is **Standard**.
3. Otherwise the run's own override wins, then the task's setting, then your default way of running.

The run records which of these decided it (`run`, `task`, `user`, or `forced_standard` with the reason). During the run, only the administrator's kill switch is read again, before every decision-model step.
