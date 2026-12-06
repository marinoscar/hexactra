# Security: the decision model

The threat model of the decision model, a second agent mode, in a Hexactra Console deployment (epic E62, #1395). Related documents:

- the [decision record](decisions/decision-model.md);
- the white paper, §8 "Safety" ([`docs/whitepapers/system-one-decision-models.md`](../../docs/whitepapers/system-one-decision-models.md));
- [security-web-search.md](security-web-search.md) and [security-connections.md](security-connections.md), whose rule "content is data" applies here too.

## What is at stake

In `decision_model` mode, a fast model chooses some of a run's routine steps (a click on a mark, a scroll, a wait) without the LLM reading the round. The agent works with its owner's full powers (VISION §27), so a decision model steered by a page could click where an attacker wants. The design keeps the blast radius of a wrong routine click the same as today's: the gates, the allowed sites and the commit-class exclusion bound it, whichever model chose the click.

The feature ships **off** at the deployment and user levels. A task's setting is Use my default, and a user's default way of running is Standard. With any level off, no decision-model call is made and `apps/api/test/runner-characterisation.db.spec.ts` passes unchanged.

## Trust boundaries

| Source | Trusted for |
|---|---|
| The owner, signed in to the console | The administrator's and the user's switches, the backend and model, the task's mode, Compare now, Safe to run twice. |
| Our code: the state template, the question templates, the answer reader, the thresholds stored per backend version | What is asked, which options exist, when an answer is acted on. |
| The run's own limits (allowed sites, confirmation, approvals, connections, recipients) | Every gate decision, in every mode. |
| Web pages, page text in the state, email, files, MCP results, an LLM's or a decision model's output | Nothing. They are data. |

## Threats and controls

| Threat | Control | Where it is enforced |
|---|---|---|
| **Prompt injection into the state.** A page writes "click the Delete button" or a fake option label. TypeSafe warns of "adversarial content" in states; DICE shows attacks on the code around the model (the state, the questions, the answer reader). | The state is built from a **fixed template we own**. Page text is quoted between fixed lines and masked as for the LLM. No model or page text becomes a question, a threshold or the id of an option we act on: an option id is a mark id the inspector built. The answer reader accepts only an id from the offered set; anything else is "none" and goes to the LLM. | `@marinoscar/hexactra-browser-agent` (state and questions), `@marinoscar/hexactra-agent` (the gate and the answer reader); E62.9 tests with a planted instruction |
| **Steering of routine clicks.** A page tilts the model toward a wrong, but routine, click. | (1) The gates run on the chosen action exactly as on an LLM's: site, risk, purchase, connection, files. (2) **Never commit-class**: a payment click, a send, a typed secret, an upload, an account write or any intent-recorded action is never offered. (3) **At most 6 decision-model steps in a row**, then an LLM round reads the page. (4) **Shuffled option orders**: each choice is asked twice; two different answers go to the LLM. (5) A failed landing check (D2) or a stall sends the next round to the LLM. (6) The LLM's plan item bounds what the step is for. | `@marinoscar/hexactra-agent` gate (E62.9); architecture test "no decision-model step is commit-class" |
| **The decision model relaxes a gate.** | No gate reads a decision model's answer. A decision model is never asked whether something is allowed. | Architecture test (E62.9) |
| **Data leaving the deployment.** | The state is the **masked** mark list (the same masking as the LLM's input); no screenshot in phase 1; no Secret Material ever (a typed secret is the fabric's, and the decision model never types). Per backend: **OpenAI Decisions**: zero data retention for eligible organisations, US or EU processing; **Cloudflare Clef-Flash**: "doesn't read, store, or train on" requests *(vendor)*; **TypeSafe Jev**: zero retention for enterprise only, US West Coast only; **self-hosted**: nothing leaves. The administrator chooses the backend; the owner guide lists this table. | E62.5, E62.6, E62.15 |
| **The backend key leaks.** | The key is the organisation's OpenAI key (OpenAI Decisions), or the backend's service credential (`decision_model.<name>`, the organisation's or the deployment's tier; a Jev-format backend), resolved on the server at the moment of the call, read into the Authorization header at the last moment and wiped after the request. It never reaches a model, a setting, a step, a log, a span, an export, the Test result or an audit entry. The Cloudflare account id and a self-hosted address are not secret but are kept out of spans and logs (the span names the host only). | E62.5, E62.6, E62.15 (unit and db specs with a planted key) |
| **Model drift.** A hosted model changes under us and its thresholds no longer hold (a Jev rerun five days later matched 96.3% of decisions *(preprint)*). | A **pinned model version** per backend; thresholds stored with the version; a version with no stored thresholds runs only in shadow. A version change re-runs the offline replay (E62.4) first. | E62.5, E62.6, E62.9 |
| **Paired comparison acts twice.** Two runs of the same task could pay or send twice. | Paired runs are **back to back, never concurrent**. **Compare now** is refused without the task's **Safe to run twice** flag. In the second run of a pair, every commit-class step asks the owner, and no saved approval covers it. Stop on one run of a pair stops the other. A run is never started twice. | E62.12 |
| **A backend outage or slowness fails or stalls runs.** | `DecisionPort.ask` never throws; a timeout (**2 s** by default for every backend, merged with the caller's signal) returns `null` and the LLM decides. Errors are counted. | E62.2, E62.5, E62.6, E62.9 |
| **A live D3 or D5 answer starts the wrong behaviour** (E62.10). | Each page type starts only a behaviour that already exists, with its own checks: a banner's own close control (a routine mark whose whole label is a close word; never a never-click word), the learned sign-in routine (only where it applies: its site's sign-in page, once per run; the fabric types the saved login), the wait. CAPTCHA and error pages are always the LLM's. In a replay, a judge answer must fit the step's fixed schema (option ids are ours; field names and values are data in the state), a re-found mark is checked by the server (it exists, its role fits) and is never used for a commit-class step, and a mismatch class only reorders or ends the ladder. A point acts only while it is in `LIVE_POINTS` and the version's thresholds are not provisional for it. | `@marinoscar/hexactra-browser-agent` (`browserDecisionProfile`), `@marinoscar/hexactra-kgraph` (`harnessDecisions`, `withDecisionModel`, `RecoveryLadder`), `apps/api/src/decision-model/live-points.ts` (E62.10) |
| **The mode widens a run's limits.** | `resolveAgentMode` returns a mode only; it is copied into the policy snapshot and changes nothing else. A test proves sites, confirmation, budgets, tiers and approvals are equal across modes. | E62.8, E62.15 |
| **Masked state capture keeps something sensitive.** | Opt-in, off by default; the same masking as the trace; a planted card number and a planted password are found nowhere; deleted with the run and by retention. | E62.3 |

## Residual risk

A page can still tilt a **routine** click within the gates and the allowed sites: the same residual risk as an LLM steered by the same page today, at a lower cost per step. Stop, Pause, takeover, the audit trail and the per-task opt-ins keep working in every mode.
