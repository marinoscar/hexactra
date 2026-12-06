# Decision model experiments (epic E62)

These reports are the evidence for two decisions: whether to try the decision model in the loop, and whether to make it a default (white paper [§10](../system-one-decision-models.md)). Each phase gets its own report here. A report gives the exact commands, the dataset size, and the go/no-go against the paper's rule. No report holds owner data: only counts, rates, latencies and costs.

| Phase | Report | What it decides | Status (2026-12-06) |
|---|---|---|---|
| 1. Offline replay (E62.7, #1402) | `phase-1.md` | Is a backend good enough to try in the loop? **Go** only if ≥ 50% of steps are at p ≥ τ, with ≥ 97% agreement where the LLM's step succeeded, p50 ≤ 300 ms, p95 ≤ 800 ms and ECE ≤ 0.05. | **Blocked.** Needs ≥ 300 masked rounds recorded on a deployed console. None exist yet. |
| 2. Shadow in a closed loop (E62.14, #1409) | `phase-2.md` | How often the shadow decision model agrees with the LLM on the benchmark suite. | **Blocked.** Needs a go from phase 1, and a real node. |
| 3. On against off (E62.14) | `phase-3.md` | Over several trials per policy: success no worse, and lower time, model calls and cost. | **Blocked.** Needs phase 2. |
| 4. The owner's tasks (E62.14) | `phase-4-<task>.md` | Per task, ≥ 10 runs per mode in Compare mode. | **Blocked.** Needs phase 3, and the owner's choice of tasks. |
| 5. The default | none | Whether `decision_model` becomes a default. | The owner decides, from phases 1–4. |

Until phase 1 passes, every threshold in `DECISION_THRESHOLDS` (`console/packages/hexactra-agent/src/decision-thresholds.ts`) is provisional. So no point acts in any run: the decision model only asks and records (shadow mode).

## How to run each phase

### Phase 1: record rounds, then replay them offline

1. On the deployed console, turn on two switches:
   - Administration → Settings → Decision model, with OpenAI Decisions as the backend.
   - The owner's Settings → Run history → **Help improve the agent: keep a masked record of what the agent saw**.

   Then run the usual tasks until `dm_round_states` holds at least 300 rounds.
2. Export the run dataset with its steps and rounds:

   ```bash
   hexactra runs dataset export --steps --format json -o dataset.json
   ```

3. Replay it once per backend, from the repository root:

   ```bash
   node scripts/runs/replay-decisions.mjs dataset.json --backend fake --seed 1 --out phase1-fake.json   # harness check, no network
   OPENAI_API_KEY=... node scripts/runs/replay-decisions.mjs dataset.json --backend openai --model gpt-6-luna --out phase1-openai.json
   JEV_API_KEY=... node scripts/runs/replay-decisions.mjs dataset.json --backend jev --base-url <service> --model clef-flash --out phase1-clef-flash.json
   ```

4. Write `phase-1.md` from the reports, per decision point:
   - `goRule` and `tauFor97`;
   - ECE before and after the fitted temperature;
   - how often the two option orders disagree;
   - latency and cost.

   On a go, store the fitted thresholds for that backend and model version in `DECISION_THRESHOLDS`, marked not provisional, in their own PR.

### Phases 2 and 3: the benchmark suite on a real node

Use Administration → Benchmarks on a real node. Never use a headless browser.

- **Phase 2:** run the suite under the owner's policy with the decision model in shadow. This measures agreement in a closed loop.
- **Phase 3:** run the suite with the decision model on, and again with it off, over several trials.

The scorecard gives success, tokens and cost per policy ([benchmark.md](../../../console/docs/benchmark.md)). The run dataset gives `decidedBy` for each step.

### Phase 4: the owner's tasks in Compare mode

For each task the owner picks, start the comparison in one of two ways:

- give the task a policy whose agent mode is **Compare with today's agent** (the policy's page, Agent section), so its runs alternate between the modes; or
- use **Compare now** (`hexactra tasks compare <task>`), for a task marked Safe to run twice.

After ≥ 10 runs per mode, the task's **Modes** tab reads each measure as better, worse or within noise. For the report, `hexactra tasks compare <task> --modes --json` gives the same numbers.
