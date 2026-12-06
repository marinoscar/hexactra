# Decision record: the decision model, a second agent mode (epic E62, #1395)

**Status:** accepted, being built on the integration branch `epic/e62-decision-models`. One final merge takes the branch to `main`, after the owner says so. It is experimental and off by default at every level. Threat model: [security-decision-model.md](../security-decision-model.md). Research and the design's evidence: the white paper [`docs/whitepapers/system-one-decision-models.md`](../../../docs/whitepapers/system-one-decision-models.md), especially §2 ("how it works today and how it would work") and §7 (design).

## Problem

Every decision in a run is a full LLM round, from the hard ones ("what do I type in this form?") to the trivial ones ("close the banner", "click Billing"). A round costs 2–5 s on a hosted model (`runner.md`, "Plans of browser actions"), and most steps are routine.

A **fast decision model** ("System One") answers typed questions in one pass, without generating text: a choice among options, a score or yes/no, each with a calibrated probability. OpenAI Decisions answered in 157 ms (median) on the owner's account (paper §5.3). Such a model can take the **routine** steps **inside the plan item the LLM set**, and hand every other step back to the LLM.

The owner asked for this as a **second way to run, switched per task, compared side by side with today's agent**, without changing today's agent. On 2026-12-06 the owner moved the switch from the task to the **agent policy** (E62.16, #1452): a run's mode follows the policy it runs under, so a task gets the decision model by choosing a policy that has it, and so do a chat and a one-off run.

## Decisions

| Topic | Decision |
|---|---|
| Name | Feature: **Decision model**. Agent modes: `standard` (today's agent), `decision_model`, `compare`. A step the decision model chose has decider `decision_model`; an LLM step, `llm`; a Knowledge Graph replay step, `procedure`. |
| A mode, not a second agent | The decision model is a gate **inside the one agent loop** (`runLoop`, `packages/hexactra-agent`), before the LLM call. There is no second loop and no model client in `crates/` (`docs/decisions/one-agent-loop.md`). Every action it picks runs through `executeTool`: Stop, Pause, the gates, intent recording, the span and the step row. |
| Who decides what | **The LLM owns the plan; the decision model works inside the current plan item.** The gate is eligible only while a plan item (`plan.ts`, E60.1) is in progress. Anything unclear goes to the LLM. |
| Vendor-neutral port | `DecisionPort` in `@marinoscar/hexactra-agent/ports`: one state, several questions (`choice`, `score`, `yesno`), one call, a calibrated probability per answer. It never throws: an error, a timeout or a refusal returns `null` and the LLM decides. The harness imports no SDK (its import scan holds). |
| Backends | **OpenAI Decisions first** (`POST /v1/decisions`; the owner's account has it; it's the administrator's default). The **Jev format** second (`POST /v1/systemone`: Cloudflare Clef-Flash, TypeSafe Jev). Mapping between them is mechanical (predicate ↔ noul, `choices` ↔ `criteria`, `input` ↔ `state`), so changing backend is configuration, not code. |
| Platform rule | The console imports no provider SDK. The platform AI service has no decision endpoint today, so a **seam request** goes to EnterpriseAppBase (E62.5). Until it ships, the adapter calls the backend through the console's own outbound HTTP client, as web search calls its providers, with the organisation's OpenAI key resolved on the server at the moment of the call. Never a patch to `@marinoscar/platform-*`. |
| Pinned versions | Each backend is called with a **pinned model version**. Thresholds are stored with that version. A version change re-runs the offline replay (E62.4) before new thresholds ship. |
| Standard is byte-identical | With the mode `standard`, absent, or forced to Standard by a switch, `apps/api/test/runner-characterisation.db.spec.ts` passes **unchanged**. An architecture test fails if the Standard path can reach `DecisionPort`. |
| Never commit-class | The decision model never decides a commit-class step: a payment click, a typed secret, a send, an upload, an account or connection write, or any action the harness records as an intent. Only **routine** actions are offered as options: a click on a mark, a scroll, a wait. It never types text. |
| Never on the gates | No gate (site, risk, purchase, connection, files) reads a decision model's answer, and a decision model never relaxes or replaces a gate. The gates run on the chosen action exactly as on an LLM's. |
| When it acts | All must hold: a plan item in progress; the run on its start tier (not escalated, not on the capable model); the last decision-model step landed (D2); fewer than **6** decision-model steps in a row (then one LLM round); the chosen option's `p` ≥ the backend version's threshold for that question; **the same answer with the options shuffled** (each choice asked twice, two orders); the answer is not "none of these". Otherwise the round goes to the LLM with one log line ("The decision model was unsure (p=0.62) between [14] and [22]."). |
| Back to the LLM | A low `p`, two orders that disagree, a stall (the detector fired: a page already seen, an action repeated), a failed landing check, an error or timeout of the backend, or the round budget of 6. After a stall, no decision-model step until the LLM next updates the plan. |
| Thresholds | Calibrated constants per backend and model version, from the offline replay (E62.4, E62.7). Never an owner knob. A backend version with no stored thresholds is never used live (shadow only). |
| What the state is | The **masked** mark list of the current page (marks, roles, accessible names, the URL's registrable domain), the current plan item and the last few step summaries, built from a **fixed template we own**, page text quoted between fixed lines. No model or page text becomes a question, a threshold or an option we act on (an option's *label* can be page text; its *id* is a mark id we built). |
| Shadow first | Each decision point ships first in **shadow**: the model is asked, its answer and `p` are recorded, and the LLM still decides. It goes live only after its go rule is met on the benchmark (paper §10). |
| Settings | Three levels, off by default, and one function that resolves them (`resolveAgentMode`, E62.15): **administrator** (switch, backend, model; OpenAI Decisions by default; turning it off is a kill switch read at every round), **user** (switch, and the default way of running), **policy**, per user (Use my default · On · Off · Compare with today's agent, for any policy the user can use, built-ins included; E62.16 moved it from the task). A run may override it (`agentMode`). Run > the setting of the policy the run resolved to > user default > Standard (`source` `policy`; rows written before E62.16 may read `task`); the administrator's or the user's switch off, or no backend key, forces Standard. Reason ("Simple by default"): the owner's explicit request for a controlled experiment; it is invisible until the administrator turns it on. |
| Storage | Following the Knowledge Graph: the administrator's settings in the platform system settings namespace `decisionModel`; the user's in `user_settings.value` under `decisionModel`; everything else in **new `dm_` tables**: `dm_policy_settings` (`user_id`, `policy_ref`: a policy's agent mode, keyed by the reference so a built-in, which is code, has one too; never in the policy's spec, version or export; deleted with the policy, E62.16), `dm_task_settings` (`task_id`: Safe to run twice; its agent mode column was dropped in E62.16, with nothing migrated as the epic was unreleased), `dm_runs` (`run_id`: mode, source, comparison), `dm_decisions` (one row per question asked: run, round, decision point, backend, model version, answer, `p`, acted or the hand-back reason, latency, shadow or live), `dm_comparisons`, and `dm_round_states` (the opt-in masked capture, E62.3). No existing table, route, response or MCP tool changes shape. |
| Decider of a step | Recorded in `dm_decisions` (joined to `run_steps` by run and `seq`), not as a new column of `run_steps`. |
| Comparing the modes | **Alternate** (the default for `compare`): each run of a task under a Compare policy takes the other mode from the task's last one; a run with no task runs Standard. **Paired** (on demand, **Compare now**): two runs **back to back, never concurrent**, same node, profile and values, the order alternating between comparisons. Paired needs the task's **Safe to run twice** flag, and in the second run every commit-class step asks the owner, with no saved approval covering it. Stop on one run of a pair stops the other. |
| A failure never fails a run | Any decision-model error is logged and counted, and the round goes to the LLM. |
| Benchmarks | A benchmark trial keeps its isolation (`benchmarkIsolated`). A benchmark may set the agent mode per arm, so the two modes can be measured on the challenge suite. |
| Out of scope | A headless browser (never); a second agent loop; a decision model on a gate; fine-tuning (a later epic once masked states exist); typing text chosen by the decision model. |

## The no-impact contract

Every E62 child proves the parts it touches.

1. **Standard is byte-identical.** With the mode `standard`, absent or forced, `runner-characterisation.db.spec.ts` passes **unchanged**; a child that needs to edit it is wrong. An architecture test fails if Standard can reach `DecisionPort`.
2. **New tables only** (`dm_`). No column added to, changed in or removed from an existing table; no existing route, response or MCP tool changes shape.
3. **A decision-model failure never fails a run.** The round goes to the LLM.
4. **Nothing bypasses `executeTool`.**
5. **A mode widens nothing.** Allowed sites, confirmation, budgets, tiers, approvals, recipients, connections and secrets are the run's own, whatever the mode.
6. **Never commit-class, never a gate, never typed text.**

## Delivery

All E62 work is on the integration branch `epic/e62-decision-models`. One PR per issue, into that branch; CI runs on `epic/**`. The branch merges to `main` once every child is done, after the owner approves the merge.
