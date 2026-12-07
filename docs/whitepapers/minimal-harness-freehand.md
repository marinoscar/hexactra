# Minimal agent harnesses: what "Freehand" means for Hexactra

**White paper. Status: reference, revision 1. Analysis and proposals, not shipped capability. Nothing here is filed as an issue yet.**
Date: 2026-12-07. Scope: the console goal runner (`console/packages/hexactra-agent`, `console/packages/hexactra-browser-agent`, the web and files toolsets, `console/apps/api/src/runner/`).

> **How to read the evidence.**
> - Source: Zeng et al., *Freehand: The Bitter Lesson Comes to Agent Harnesses*, arXiv [2612.02442v1](https://arxiv.org/html/2612.02442v1) (cs.AI, 2026-12-01). Code: `github.com/microsoft/FreeHand`.
> - The paper was read in full up to its main results. The per-benchmark tables, the ablations and the failure cases were read **only from a summary** of the rest of the page. Those figures are marked *(summary)*; verify them against the paper before citing them in a decision.
> - The paper is a preprint (not peer reviewed). Its model names and costs are its own.
> - Facts about Hexactra cite the file or doc they come from, as of `main` on 2026-12-07.

---

## 1. Executive summary

**The paper's claim.** For frontier models, a harness that decides little beats a harness that decides a lot. Freehand gives the model three things:
- a ~200-word prompt that describes the loop and prescribes no workflow, with no reminders added while the task runs;
- one tool, `bash(command, timeout_s?)`, where the model sets its own timeout (1 s to 24 h);
- its own memory (the transcript is a file it may prune, condense or reorder) and a one-line meter each turn: turn number, context size, tokens, cost, elapsed time.

**The result.** Against each model's first-party harness (Codex, Claude Code, Gemini CLI) Freehand scored higher in **11 of 11** settings: **+5.1 points on average at 49% lower cost per task**, and it was fastest on average. Averaged over 10 settings: Freehand 63.2% at $3.23 per task; first-party harnesses 58.4% at $6.70.

**The catch, from the paper itself.** With the smaller models of the same families, the first-party harnesses win again. Structure is a *crutch* for weaker models and a *cage* for frontier ones.

**What it means for Hexactra.** Hexactra already does several things the paper recommends (§4): it batches actions (`browser_plan`), its stall nudges fire on events rather than every turn, and `file_read` reads by range. The open questions are elsewhere:

| # | Proposal | Why | Effort |
|---|---|---|---|
| 1 | **Measure the fixed prefix** (instructions + tool schemas) per run and per policy, and show it on the benchmark scorecard. | The paper's largest saving came from a smaller fixed prefix and fewer polling loops. We do not measure our prefix today. | Small |
| 2 | **A "lean" agent policy**, benchmarked against the default: short instructions, the tool list cut to what the task's families need, a neutral meter line instead of advisory text. | Tests the crutch-vs-cage claim on our own suite, with our own models. Policy configuration, not a new loop. | Small to medium |
| 3 | **Model-chosen context**: let the model mark screenshots and log lines to keep or drop, as a view over the server's records. | The paper's context self-management saved 7–19% cost at the same accuracy, and mattered most on long GUI runs *(summary)*. Our window and log are fixed by policy. | Medium |
| 4 | **Model-chosen waits**: `wait_for` and the slow-page wait take a model-set timeout, within a cap. | Fixed timeouts caused polling loops and interrupted tasks in the paper's baselines *(summary)*. | Small |
| 5 | **Search inside a file or page** (`file_read` and `read_text` take a query). | Choosing how much to read cut one task from 9.09M to 1.16M input tokens *(summary)*. | Small |
| 6 | **Keep the structure for smaller models.** The lean profile is per policy, never the only one. | The paper's own result on lower-tier models. | None |

**What not to copy:** a shell, model-editable records, and the paper's "the sandbox is the safety model" stance (§6). Hexactra acts on the owner's real accounts; its gates, intents, audit trail and masking stay outside anything the model can change.

**How to decide:** benchmarks first (§7). No proposal changes a default until the scorecard says so, and with each proposal switched off a run stays byte-identical (`runner-characterisation.db.spec.ts`).

---

## 2. The paper

### 2.1 Problem

Mainstream harnesses (Codex, Claude Code, Gemini CLI, DeepSeek Harness, OpenCode, Pi, Copilot CLI, Aider) fix decisions before the task starts:
- workflow prompts and large tool suites;
- fixed command timeouts;
- context compaction at a fixed threshold (Codex summarises at 90% of the window; Claude Code at about the window minus 33K tokens; Pi at the window minus 16,384).

The authors argue these presets help weaker models and cost frontier models more than they give back.

### 2.2 The audit of existing harnesses (Table 1)

| Harness | Default tools | Static prefix (tokens) |
|---|---|---|
| Codex | 23 | ~15.1K |
| Gemini CLI | 16 | ~9.5K |
| Claude Code | 22 | ~8.5K |
| DeepSeek Harness | 34 | ~6.5K |
| OpenCode | 10 | ~5.2K |
| Pi | 4 | ~1.2K |
| **Freehand** | **1** | **~0.35K** |

### 2.3 Design

The rule, in the paper's words: *"give the model a shell, its own memory, and a meter—and let it decide everything else."*

- **A1, guidance.** About 200 words that describe how the loop works. No workflow, no runtime reminders.
- **A2, action.** One tool, `bash(command, timeout_s?)`. The timeout defaults to 120 s and the model may set 1 s to 86,400 s *(summary)*. A reply without a tool call ends the loop. No task-specific wrappers.
- **A3, memory and meter.** The history is a JSON file in the provider's own message schema. The model may prune, condense or reorder it, and insert screenshots as image blocks. The harness appends one status line per turn (turn, context size, cumulative tokens and cost, elapsed time) and says nothing about what to do with it.

### 2.4 Evaluation

- **Benchmarks:** Terminal-Bench 4 (63 tasks), Terminal-Bench Science (70), Agents' Last Exam (105), **OSWorld 2.1 (108 Ubuntu GUI tasks)**, AutomationBench (600 enterprise workflows).
- **Models:** GPT-6-astra and Claude Opus 5.5 (10 settings), plus Gemini 4 Carbon on Terminal-Bench 4. High reasoning effort.
- **Baselines:** each model's first-party harness, OpenCode, Pi, DeepSeek Harness, and mini-swe-agent (bash-only) on Terminal-Bench 4.
- **Rounds:** 191 in total, 2 to 5 per benchmark. Freehand's spread across rounds is 0.2–4.0 points. Significance by task-level paired permutation tests and cluster bootstrap (p < 0.001).

### 2.5 Results

Averaged over the 10 GPT-6-astra and Opus settings:

| Harness | Score | Cost per task | Normalised runtime |
|---|---|---|---|
| **Freehand** | **63.2%** | **$3.23** | **31.7 min** |
| Pi | 59.3% | $4.49 | 36.5 min |
| First-party | 58.4% | $6.70 | 33.0 min |
| DeepSeek Harness | 57.4% | $12.76 | 35.1 min |
| OpenCode | 56.8% | $5.16 | 32.0 min |

- Against mini-swe-agent (also bash-only) on Terminal-Bench 4: +3.5 points at 26% lower cost. So the gain is not only "fewer tools": the model-set timeout, memory and meter matter too.
- In a same-machine rerun, every other harness took 17–62% longer.

**The GUI benchmark, closest to Hexactra** *(summary)*:
- OSWorld 2.1, GPT-6-astra: Freehand 76.2 ± 1.5 at $3.96; Pi 72.0; Codex 68.3 at $14.94.
- OSWorld 2.1, Opus: Freehand 80.1 at $2.09; DeepSeek Harness 77.8 at $7.52.
- Cumulative input tokens on OSWorld (Astra): 12.66M → 1.11M.

### 2.6 Ablations *(summary)*

- **Without context self-management:** cost +19% on Agents' Last Exam (score 67.7 vs 67.5) and +7% on Terminal-Bench 4 (56.8 vs 57.1). Same accuracy, more tokens.
- **Codex's prompt and tools restored in Freehand:** score −3.8 points (63.7), cost +68%.
- **Crutch-to-cage interaction:** across model tiers, a difference-in-differences of +11.0 points (95% CI +3.7 to +18.6). Freehand scored higher in 42 of 42 frontier comparisons and was cheaper in 42 of 42. The test covers three model families on one benchmark.

### 2.7 Failure cases in the baselines *(summary)*

- **One action per turn on a GUI.** Specialised GUI tools drove long screenshot-and-click loops: 545 turns and $72.68 on one OSWorld task.
- **Fixed timeouts.** mini-swe-agent's 30 s timeout interrupted 38 of 63 Terminal-Bench 4 tasks. One wait became 334 polling calls. Codex averaged 11.6 `write_stdin` polls per task.
- **Reminders.** Claude Code injected 38–199 reminders per task.
- **Prompt-induced refusals.** Codex refused a benign task in 3 of 3 runs. Swapping Codex's prompt into Freehand alone caused refusals in 10 of 10.
- **Giving up early.** Codex stopped when a link returned HTTP 403; Freehand found the same facts in another public source.

### 2.8 What the models did with the freedom *(summary)*

- **They batched.** With a general primitive, models wrote short scripts that did several GUI actions and checked the result locally, instead of one action per turn.
- **They wrote their own checks.** 85.1% of Freehand's calls on Agents' Last Exam were multi-stage pipelines or custom scripts (Codex: 51.5%).
- **They edited memory more as tasks got longer.** From 0.2% of tasks on short AutomationBench workflows to 77.8–91.7% on long OSWorld runs.
- **They read less.** Searching a PDF instead of reading it whole: 1.16M input tokens instead of 9.09M.

### 2.9 The paper's limitations

- 2–5 rounds per benchmark, and 63–70 binary tasks on some. The authors say this cannot resolve differences of 2–6 points one by one.
- Some baseline cost logs were incomplete, so baseline costs are lower bounds.
- The crutch-to-cage test rests on three model families and one benchmark.
- **No adversarial testing.** Prompt injection is not evaluated. The paper puts safety in the environment: containers, VMs and scoped credentials.

---

## 3. Why this matters for Hexactra

Hexactra is a harness. Its loop (`runLoop`, `console/packages/hexactra-agent`) decides a lot before a run starts:
- the instructions: about 240 words in the generic harness (`hexactra-agent/src/instructions.ts`) and about 1,900 words for the browser (`hexactra-browser-agent/src/instructions.ts`);
- the tool list: 43 tools named across the browser, desktop and web toolsets, plus about a dozen file tools, plus each connected account's tools and each added MCP server's tools;
- what the model sees: a policy-fixed screenshot window (`screenshotsKept`, `pruneBatch`), the last `LOG_LINES` lines of the progress log, an element list capped by `observationChars` (`hexactra-browser-agent/src/context-settings.ts`);
- advisory text in the round: budget warnings at `warnAtPercent`, a stall nudge, "Continue toward the goal." (`hexactra-agent/src/input-builder.ts`).

Some of this is product, not preference (§6): gates, intents, Stop, masking. But the paper says the rest is worth measuring. If even part of its result holds for browser work, the saving shows up in every run's cost and time.

OSWorld is the paper's closest benchmark to us: real GUI tasks, screenshots and clicks. That is where its gains were largest and where it cut input tokens by 11×.

---

## 4. What Hexactra already does

| Paper's lesson | Hexactra today | Where |
|---|---|---|
| Let the model batch actions instead of one per turn | **Done.** `browser_plan` runs 2–8 plannable steps without a model call in between. Each step still goes through `executeTool` (Stop, Pause, gates, intent, step row). The plan stops early when the page moves or a step may have committed something. Replays: 8 → 5 and 9 → 7 model calls on two real sign-ins. `actionsPerReply` is a second batching mode. | `hexactra-browser-agent/src/tools/plan.ts`; `console/docs/runner.md`, "Plans of browser actions" (E58.27, #1278) |
| Let the model write its own checks | **Partly.** `run_javascript` runs any script in the page and returns its result. It is not plannable (scripts stay out of `PLAN_TOOLS`). | `hexactra-browser-agent/src/tools/` |
| Don't remind every turn | **Mostly.** A stall nudge fires only on a detected stall, then escalates. Budget warnings fire once per budget. "Continue toward the goal." is added every round. | `hexactra-agent/src/stall.ts`, `budget.ts`, `input-builder.ts` |
| Read by range, not whole | **Partly.** `file_read` takes PDF pages, a sheet, rows and an offset, and refuses a re-read of the same part. No search. | `hexactra-files-agent/src/tools/file-read.ts` |
| A meter the model can see | **Partly.** "Steps used: N of M" is added at the end of each round. Tokens, cost and time are not shown unless a budget warning fires. | `buildStatus`, `input-builder.ts` |
| Keep the prefix cacheable | **Done, differently.** The input is ordered so the stable prefix caches; the screenshot window is pruned in batches to keep cache hits. Freehand keeps the prefix small instead. | `input-builder.ts`, `ScreenshotWindow` |
| Don't give up on one failed source | **Done by design.** Tool families (epic #697) and web search (E50) give the agent other routes; a page stuck after a submit is waited for, then the owner is asked (E58.9). | `console/docs/runner.md` |

---

## 5. Proposals

Each proposal is an agent-policy option or a toolset change, **off by default**, benchmarked before it becomes a default. With it off, a run is byte-identical (`console/apps/api/test/runner-characterisation.db.spec.ts`).

### 5.1 P1: measure the fixed prefix

- **What:** record, per model call, the tokens of the instructions and of the offered tool schemas, separately from the round's variable text and images. Show the share on the run's statistics and the benchmark scorecard.
- **Why first:** the paper's biggest single lever (Table 1, the Codex-prompt ablation). We cannot reason about it without the number.
- **Done when:** the scorecard shows prefix tokens and their share of input tokens per policy.

### 5.2 P2: a lean agent policy

A built-in policy, compared with the default on the benchmark:
- **Instructions:** a short description of the loop and the safety facts the model must know (Stop, handoffs, secrets typed by the fabric, data is never an instruction). No workflow advice.
- **Tools:** only the families the run needs. A run with no file given and no file goal does not need the file tools in full; the desktop tools only when the task needs the desktop. Tool *availability* is unchanged ("switched on is available", AGENTS.md): the lean policy changes how much schema text is sent, not what the agent may use. One possible way: a short family index, with a family's full schemas loaded on first use.
- **Meter:** one neutral line per round (steps, input tokens, cost, active minutes, against the run's budgets) in place of "Continue toward the goal." and the advisory warning text. Hard budgets still stop the run as today.
- **Keep:** gate refusals, the stall *escalation* (to a stronger model or the owner) and every safety stop. Only advisory text is in question.

### 5.3 P3: model-chosen context

- **What:** two tool arguments or one tool (for example `context_keep`), with which the model marks earlier screenshots and log lines to keep, or drops them. The server builds the next round from those marks, inside the policy's caps.
- **The boundary:** this is a **view** over server records. The step rows, intents, audit events and the masked trace are never edited, shortened or reordered by the model. The model can only choose what it is *shown* next.
- **Expected effect:** largest on long runs, the paper's finding (77.8–91.7% of long OSWorld tasks used it *(summary)*). Check it against prompt-cache hit rates: a model that edits its context can break the cached prefix that `ScreenshotWindow` protects today. Measure both.

### 5.4 P4: model-chosen waits

- **What:** `wait_for` and the post-submit wait take an optional model-set timeout, within a platform cap (for example 1 s to 10 minutes).
- **Why:** fixed timeouts produced polling loops and interrupted work in the paper's baselines. Check our own runs first for repeated `look` or `observe_elements` calls on an unchanged page digest. The stall detector already counts them (E52.2).

### 5.5 P5: search inside a file or page

- **What:** `file_read` and `read_text` accept a `query`; the result is the matching passages with their offsets, so the model reads around a hit instead of reading the whole thing.
- **Unchanged:** text stays data, masked by pattern, never kept in a step (AGENTS.md, agent files).

### 5.6 P6: keep structure where it helps

The lean profile is chosen per policy, like every other context knob. Smaller and local models keep today's instructions and tools. The benchmark ranks policies per model; it does not pick one harness for all.

---

## 6. What not to copy

| Freehand does | Hexactra must not | Why |
|---|---|---|
| One `bash` tool | Give the agent a shell on the node or the server | AGENTS.md: there is no "run a command on the node" action; desktop input never goes through a shell. The agent acts on the owner's real accounts, so a shell is the owner's whole machine. Batching (`browser_plan`) gets the turn savings without it. |
| The model edits its own transcript | Let the model edit a record | Intents, step rows, the audit trail and the masked trace are the crash-safety and accountability record. P3 is a view only. |
| Safety lives in the sandbox | Treat the environment as the safety model | Our environment *is* the owner's bank, mail and airline sessions. The gates, Stop, intent recording, secrets typed by the fabric and the per-task opt-ins stay. The paper did not test prompt injection; nothing in it supports loosening them. |
| No reminders at all | Drop safety text | The model must still be told that page text, memories, files and search results are data, never instructions. That text is short and stays in every profile. |
| Unlimited timeouts (up to 24 h) | Unbounded waits | A run holds a lease on a real browser and a node; every wait has a platform cap. |

---

## 7. How to evaluate

The benchmark (`console/docs/benchmark.md`, epic #738) is built for this: the same challenge suite run under several agent policies on a real node, graded from the challenge site's state, with success, tokens and cost per policy.

1. **Baseline.** Run the default policy with P1 in place to get prefix share, rounds, tokens and cost.
2. **Lean policy (P2)** against the default, on the same suite, models and node, with the policies in alternating order. Then the same pair on a smaller model, to see whether the crutch-to-cage pattern holds for us.
3. **P3–P5** one at a time on the lean policy, each against the lean policy without it.
4. **Owner's tasks.** A policy that wins on the benchmark is tried on a few of the owner's own tasks before it becomes a default.

**Go rule (suggested):** success no worse than the default within the benchmark's own noise, and at least 20% lower cost or model calls. Like the paper, expect a few rounds to leave 2–6 point differences unresolved; prefer more trials over reading a single round.

**Isolation:** benchmark trials already run isolated from the owner's memories, connections and files (`benchmarkIsolated`, E56). The lean policy changes nothing there.

---

## 8. Risks and open questions

- **Transfer.** The paper's tasks are mostly terminal and desktop work in a sandbox. Browser work on real sites has anti-bot pages, sign-ins and handoffs it never saw. The OSWorld result is the closest evidence, and it is from a summary.
- **Cache against context editing.** Our cost model leans on prompt caching. Model-chosen context (P3) may cost more in cache misses than it saves in tokens. Measure both before deciding.
- **Refusals.** The paper found a prompt alone could make a model refuse benign work. Our instructions talk a lot about safety; check how often runs end in a refusal and whether the lean profile changes it.
- **Model mix.** Owners use different providers and models. A policy that wins on one frontier model may lose on another; the scorecard must be read per model.
- **Unverified numbers.** Sections 2.5 (GUI rows), 2.6, 2.7 and 2.8 come from a summary of the paper. Re-read the paper's tables before quoting them.

---

## 9. Sources

- Zeng, Zhao, Tian, Yang, Dai, Liu, Qiu, Zhuang, Zhu, Luo. *Freehand: The Bitter Lesson Comes to Agent Harnesses.* arXiv 2612.02442v1, 2026-12-01. https://arxiv.org/html/2612.02442v1. Code: https://github.com/microsoft/FreeHand.
- Hexactra (this repository, `main`, 2026-12-07):
  - `console/packages/hexactra-agent/src/input-builder.ts`, `instructions.ts`, `stall.ts`, `budget.ts`, `execute-tool.ts`, `run-loop.ts`
  - `console/packages/hexactra-browser-agent/src/instructions.ts`, `context-settings.ts`, `tools/plan.ts`
  - `console/packages/hexactra-files-agent/src/tools/file-read.ts`
  - `console/docs/runner.md` ("Plans of browser actions"), `console/docs/benchmark.md`
  - Related white paper: [`system-one-decision-models.md`](system-one-decision-models.md). It takes a different route to the same goal: a fast model for routine steps instead of a smaller harness. The two can be benchmarked against each other.
