# Fast decision models in the Hexactra agent loop

**White paper. Status: draft for the owner's review. Proposal, not shipped capability.**
Date: 2026-12-05. Scope: the console goal runner (`console/packages/hexactra-agent`, `console/packages/hexactra-browser-agent`, `console/apps/api/src/runner/`).

> **How to read the evidence.** The research for this paper was done from search-engine summaries. The session's network blocked direct reads of most vendor pages and papers. Every number from outside this repository is a **claim to verify** before it drives a decision. Vendor numbers are marked *(vendor)*. Single-paper preprint numbers are marked *(preprint)*. Facts about Hexactra cite the file or doc they come from.

---

## 1. Executive summary

**Recommendation.** Add a **reflex tier** to the runner, behind one port and off by default:
- **What it is:** a fast decision model of the "System One" type. TypeSafe Jev, OpenAI Decisions and Snowflake Decision are examples, and open-weight equivalents exist.
- **What it does:** it decides the routine browser steps *inside the subgoal the LLM set*.
- **When it hands back:** to the LLM whenever its calibrated confidence is low, the step is commit-class, or the situation is new.

Prove it offline on the owner's real runs first, then on the benchmark, before any live run uses it.

| | |
|---|---|
| **Why** | Model time dominates a step. Every browser action waits on a 2–5 s hosted call, about 17 s on a local model (`console/docs/runner.md`, "Plans of browser actions"). A decision model answers in about 0.03–0.5 s *(vendor, preprint)* at a small fraction of an LLM's per-token price *(vendor)*. |
| **The upside if it works** | Most steps in a run are routine: banners, "Next", menus, "did the page load?", "is this a sign-in page?". If 50% or more of steps can be taken over at 97% or more agreement, run time and model cost fall sharply on those steps. |
| **Why not "always pick the next action"** | The best evidence says these models **read the state well but choose badly in closed loops**. In one benchmark, single-step accuracy of 67.8% became 5.7–26.5% episode success *(preprint)*. They fail at choosing the sub-goal, not at reading the page *(preprint)*. So the LLM keeps the plan, and the reflex tier only acts within the current plan item. |
| **Build or buy** | Build the port against the shared question types (Choice, Score, Yes/No), so the backend can be swapped. Start with a **self-hosted open model**: an 8B-class Qwen through vLLM, reading the probability of each answer label instead of generating text, calibrated on our runs. Benchmark a hosted model (Jev, OpenAI Decisions) beside it. |
| **How it differs from today** | Today **every** decision, trivial or hard, is a full LLM round. With a decision model, the LLM still makes the plan and every hard or risky decision; recognising steps go to a calibrated fast model; the gates and `executeTool` don't change. Walkthrough with one task done both ways: §5.1–5.4. |
| **Cost to find out** | About 3–4 weeks to a go/no-go (§10). Nothing changes for any run until the benchmark says so. |

---

## 2. What a "System One" decision model is

The name borrows Kahneman's fast/slow split. An LLM ("System Two") writes text: it plans, explains, composes. A decision model ("System One") takes **a block of state plus typed questions** and returns **one typed answer per question with a probability distribution**. It writes no text.

The question types are the same across vendors:

| Type | Asks | Returns |
|---|---|---|
| **Choice** | Pick one of N options | The option and a probability for each option |
| **Score** | Place on an ordered scale | A level, the probability of each level, and the probability-weighted level |
| **Yes/No** (TypeSafe's "Noul") | Is X true? | P(yes) |

Why it is fast and cheap:
1. **No generation.** It reads the input once (prefill) and reads the answer off a dedicated output head, or off the probabilities of the answer labels. Generating text one token at a time, often with long reasoning, is most of an LLM call's latency. Removing it is most of the claimed 190x speed-up *(vendor)*.
2. **A small model.** Jev is reported at about 9B parameters *(preprint)*, the same class as open models we could host.
3. **Probabilities, not prose.** Code can branch on them: act at confidence ≥ τ, otherwise escalate. No output parsing and no malformed tool calls.

What it is **not**: an agent. It has no memory, no plan, no tool execution and no free text. One paper puts it plainly: it is a decision component, and state management and execution policy stay with the host *(preprint)*.

---

## 3. The market (December 2026)

The category appeared in September 2026 and every major vendor followed within weeks. The idea is no longer speculative.

| Offering | Owner | Status | Input | Notes |
|---|---|---|---|---|
| **Jev** | TypeSafe AI | Early access since 2026-09-15 | Text state + typed questions | First of the class. Training method "RLCD" (reinforcement learning for calibrated decisions) is proprietary. About $0.042 per million input tokens, output free *(vendor)*. 70–500 ms *(third-party summary)* |
| **Decisions API** | OpenAI | GA 2026-10-22; also on Azure Foundry | Typed questions | Prices disagree between sources |
| **Microsoft-Decision-1 / 1.1** | Microsoft | 1.0 released 2026-10-09; 1.1 GA 2026-11-17 | Text only | Same $0.042 per million input tokens *(third-party)* |
| **Snowflake Decision (+ `-fast`)** | Snowflake | Preview (sources disagree: private or public) | SQL `AI_COMPLETE`, REST | Same question types and the word "noul", same price as Jev. Possibly Jev hosted in Snowflake (unconfirmed) |
| **`ai_decide`** | Databricks | Public beta | SQL, REST | Built after Jev for customers who can't send data to TypeSafe; whose model it runs isn't public. No published benchmarks |
| **Gemini Decision 1** and others | Google, Perplexity, Alibaba, Amazon | Reported, single source | n/a | Unverified |

**Open-weight equivalents** (all self-reported, none verified):

| Project | Base | Licence | Relevance |
|---|---|---|---|
| OpenJev | Qwen3 | Not stated | Covers **browser-agent steps**; reports calibration error 0.01–0.04 |
| Beveridge (arXiv paper) | Open weights | Apache-2.0 | The most rigorous source of the group |
| JevK5 | Qwen3.5-4B/9B | Apache-2.0 | One pass, a probability per option; a base to fork |
| open-alternative-jev | Any Hugging Face or vLLM model | Not stated | The do-it-yourself layer |
| poorjev | Any model + calibration | Not stated | Calibration recipe (reports error 0.170 → 0.071) |

**The Snowflake and Databricks offerings don't fit Hexactra's runtime.** They are built for classifying table rows from SQL. A live step needs about 100 ms from inside the runner. They would also tie a self-hosted product to a data platform, and they keep data inside that platform, while ours is the owner's live bank and airline pages. Their value to us is the evidence that the category is real and the **routing pattern**: act automatically at high confidence, hand to an agent at medium, to a person at low.

---

## 4. What the evidence says

### 4.1 Encouraging
- **It has a precedent in web agents.** Mind2Web's MindAct (2023) already split the work: a small fine-tuned ranker scores every element of the page and keeps the top 50, and an LLM picks among them as multiple choice. The reason was that raw pages have thousands of elements, too many to send to an LLM.
- **Routing per step beats routing per task.** STEPGATE *(preprint)*: routing each step between a local model and a cloud model reached **69.0% task success with 30% of actions on the cloud model**. Local only: 48.0%. Choosing the model once per task: 57.0%. Cloud only: **82.0%**.
- **Agent turns are mostly choosing a tool.** About 70–80% of turns in production coding-agent sessions are tool selection *(preprint)*. Those are exactly the typed choices this class of model is built for.
- **Decision models are fast at full agent state:** a median of 27–225 ms per decision across the systems tested *(preprint)*.

### 4.2 Cautionary, and why the design in §7 looks the way it does
1. **Single steps don't add up to finished tasks.** In System1-Arena *(preprint)*, three models (Decision-2.0-Vega-27B, Jev and Qwen3.5-9B) all reached **67.8%** on single steps, but finished only **26.5%, 17.4% and 5.7%** of closed-loop episodes. Errors compound: a wrong action changes every state after it. *Design consequence:* judge the reflex tier on **whole runs** (the benchmark), never on step accuracy alone.
2. **"Reading right, acting wrong."** *(preprint)* Most errors (73% for Jev, 70% for OpenAI Decisions) came **after the model had answered every factual question about the state correctly**. The failure is choosing the next sub-goal, not reading the page. Combining the model's own correct fact answers **in code** repaired many failures. The position of an option in the list can also tip the decision. *Design consequences:*
   - the **LLM owns the sub-goal** (the run plan item, §6);
   - break decisions into **fact questions combined in code** where possible;
   - **shuffle the option order** and check that the answer doesn't change.
3. **A cascade costs some success unless the threshold is strict.** STEPGATE's 69% is still below cloud-only's 82%. *Design consequence:* the threshold is calibrated per question type on our data, and the go rule in §10 is about **not losing success**, not about saving the most money.
4. **Self-reported confidence is weak; checks code can verify are strong.** Several routing studies prefer verifiable signals (valid schema, the action landed) over the model's own confidence. *Design consequence:* **calibrate** the probabilities (temperature scaling on held-out runs) and **check after acting** (§6, D2).
5. **Prompt injection still works.** HiddenLayer reports indirect prompt injection works on Jev and on a Qwen model tuned to act like one, Jev less often *(press coverage)*. DICE *(preprint)* shows that the code around the model is attackable too: what builds the state, what writes the questions, what reads the answer. *Design consequence:* §8.
6. **Calibration doesn't carry across tasks.** Boolean outputs need a threshold per task, and fine-grained or rubric-based judgments stay hard *(preprint)*. *Design consequence:* a threshold for each question type, refitted on our runs.

---

## 5. How Hexactra works today, and how it would work with a decision model

The runner already has most of the structure this proposal needs. §5.1–5.4 walk through a run today and with a decision model, with one task done both ways.

| Existing mechanism | Where | What it means for this proposal |
|---|---|---|
| **One agent loop**, in TypeScript in the console | `runLoop`, `packages/hexactra-agent/src/run-loop.ts`; `docs/decisions/one-agent-loop.md` | The reflex tier goes **inside** this loop. No second loop, nothing in `crates/`. |
| **Every action goes through `executeTool`**: Stop and Pause first, then the gates, intent recording, span and step row | `packages/hexactra-agent/src/execute-tool.ts` | A reflex-chosen action is an ordinary call through it. No new path to the fabric. |
| **Model tiers** `fast` → `standard` → `frontier`, escalating on a stall and stepping back down after 5 progressing actions; moving to a "capable model" | `tiers.ts`, `stall-policy.ts`, `runner/tier-request.ts` | The reflex tier is **one rung below `fast`**, reusing the escalate and step-back logic. |
| **Element marks with accessible names**, e.g. `[14] textbox[email] "To" (placeholder "…") required` | `docs/runner.md`, "How elements are identified" (E55) | This is already the **text state** a text-only decision model needs. With the inspector setting, the options for "which element?" come ready-made. |
| **The run plan**: a checklist the agent keeps, with the item in progress | `plan.ts`, E60.1 | **The sub-goal** the reflex tier works within (§4.2, finding 2). |
| **Plans of browser actions** (`browser_plan`, 2–8 steps without a model call; stops early when the page moved) | E58.27 | Proof that many steps need no fresh LLM thinking. The reflex tier generalises it: each step is decided cheaply from the page *as it is now*, not planned blind. |
| **Stall detection** from stable page digests | `stall.ts`, E52.2 | Gives a check code can verify; a progress Score can add to it, never replace it. |
| **Knowledge Graph replay**: a learned procedure runs before the loop. A `judge` step is one call on the `fast` tier; the recovery ladder re-finds the element | `docs/runner.md`, "Replay"; `hexactra-kgraph` | The `judge` step (Yes/No) and "re-find the element" (Choice) are natural decision-model questions. |
| **Where the time went**: `model_ms` per run and seconds per call per model | `docs/runs.md`, E58.27 | The before-and-after measure already exists. |
| **Run dataset** with masked steps (`action`, `args`, `ok`, `summary`, `reasoning`) | `docs/runs.md`, "Exporting runs as a dataset" | Labels the **action taken and its outcome**, but **not the state shown to the model** (no mark list per step). See §10, phase 0. |
| **Benchmark**: challenge suite × policies, graded from the site's own state | `console/docs/benchmark.md` | The closed-loop proof that finding 1 says we need. |

The resulting tiers: **replay a procedure (no model) → reflex (decision model) → fast → standard → frontier LLMs → the owner.**

### 5.1 How a run works today

One run is a sequence of **chunks**; each chunk is one or more **rounds** of the LLM (`runLoop`, `docs/runner.md`, "A round, as the loop sees it"):

```
before the loop: Knowledge Graph replay of a learned procedure, when the task is in reuse mode (otherwise skipped)

each chunk:
  1. check Stop, Pause, the budgets and the hop to a new job
  2. move the tier if the stall policy says so (fast → standard → frontier; back down after 5 progressing actions)
  3. fold in the owner's chat guidance
  4. observe: screenshot of the page + the numbered marks (role, accessible name, state)
  5. stall detector judges the new page (stable digest; a page already seen is no progress)
  6. build the input: stable prefix (goal, memories, context, allowed sites, progress log)
                      + screenshots + volatile status (steps used, ask rules, the plan checklist)
  7. call the LLM on the run's tier → it returns tool calls (e.g. click_mark 14, type, browser_plan [...], plan, finish)
  8. each tool call → executeTool: Stop/Pause → plan gate → site and risk gates → intent (commit-class)
                      → fabric action → step row, span, stall feed, budget
  9. save memory and usage; decide: finished / waiting for a person / paused / budget wrap-up / hand on / stalled
```

The defining property today is that **every decision is an LLM decision**. The LLM:
- reads the whole input, often several thousand tokens plus one or more images, every round;
- reasons;
- writes a tool call.

That holds for the hard decisions ("which statement is the latest?", "what do I type in the search box?") and equally for the trivial ones ("close the cookie banner", "click Next", "is the page still loading?"). The existing ways to avoid an LLM call are narrow:

| Today's shortcut | What it skips | Its limit |
|---|---|---|
| **Knowledge Graph replay** | The whole run, or segments of it | Only for a saved task with a learned, active procedure on a site seen before. Off by default |
| **`browser_plan`** (2–8 steps per LLM call) | The LLM calls *between* planned steps | The plan is written **blind**: from the page before step 1. It stops as soon as the page moves, which on real sites is often |
| **The `fast` tier** | Expensive models | Still an LLM that reads the full input and writes; still seconds per call |
| **Sign-in routine** (E59.1) | The LLM during a known sign-in | Only sign-in, only on a site where it was learned |

### 5.2 How a run would work with a decision model

The loop, the gates and `executeTool` stay as they are. One new decision is placed **before step 7**: can this round be decided by the reflex tier instead of the LLM?

```
each chunk:
  1–6. unchanged (Stop, Pause, budgets, tier, guidance, observe, stall, input)
  6a. reflex gate — only when: a plan item is in progress, the run is on its start tier,
      the policy has reflex on, the last reflex step landed, fewer than N reflex steps in a row
        → DecisionPort.ask(mark list as text + current plan item, [page type?, next action?, routine?])
        → page type = banner / loading / sign-in  → existing behaviour (close it, wait, sign-in routine)
        → next action with calibrated p ≥ τ, stable when options are shuffled, not "none",
          not commit-class                        → executeTool(action)  (same gates, same step row)
        → anything else                           → step 7 (the LLM), with one line saying why
  7. call the LLM (as today) — for the plan, text, reading data, new situations, commit-class steps
  8–9. unchanged
  after a reflex action: "did it land?" on the next observation; "no" sends the next round to the LLM
```

The division of labour becomes:

| Who | Decides |
|---|---|
| **LLM ("System Two")** | The plan and its items; what to type; reading and extracting data; which option is right when that needs judgment; every commit-class step; every new or unclear situation; the success finish |
| **Decision model ("System One")** | Within the current plan item: which mark to act on next, whether the last action landed, what kind of page this is, whether the item looks done |
| **Code** | Eligibility, thresholds, shuffling options, commit-class exclusion, handback; and as today: Stop, the gates, intent recording, stall detection |
| **The owner** | As today: questions, takeovers, approvals, Stop |

### 5.3 One task, both ways (illustrative)

*Goal: "Download my latest phone bill as a PDF."* The step list is **illustrative**, not measured. The model-time figures use runner.md's 2–5 s per hosted LLM call and an estimated 0.1–0.3 s per decision.

| # | Step | Today: who decides | With a decision model: who decides |
|---|---|---|---|
| 0 | Write the plan: sign in → Billing → Statements → latest → download | LLM | LLM *(unchanged)* |
| 1 | Open the carrier's site | LLM | LLM *(starting an item: it names the site)* |
| 2 | Cookie banner covers the page | LLM | **Decision model** (page type = banner → existing close-by-real-click behaviour) |
| 3 | Sign-in page: saved login typed by the fabric | LLM, or the sign-in routine if learned | Sign-in routine if learned; otherwise **LLM** (typing a secret is commit-class) |
| 4 | One-time code from the mailbox | LLM | LLM *(secret handling stays with the LLM and the fabric)* |
| 5 | "Stay signed in?" prompt | LLM | **Decision model** (Choice: "Not now" mark, p = 0.97) |
| 6 | Click "Billing" in the menu | LLM | **Decision model** (Choice among the top-K marks for "Billing") |
| 7 | Page still loading | LLM (re-reads the page) | **Decision model** (page type = loading → wait) |
| 8 | Click "Statements" | LLM | **Decision model** |
| 9 | Choose the latest statement among dates | LLM | **LLM** (reading dates is data, not a routine pick) |
| 10 | Click "Download PDF" | LLM | **Decision model** (a download is not a payment or a send; the gates still apply) |
| 11 | Did the download start? | LLM | **Decision model** (yes/no: did it land?) + `wait_for_download` |
| 12 | Finish with the file handle | LLM | LLM *(the success finish stays with the LLM)* |

| | Today | With a decision model |
|---|---|---|
| LLM rounds | ~12 | ~6 |
| Decision-model calls | 0 | ~6 |
| Model time (illustrative) | ~24–60 s | ~12–31 s |
| What the gates, Stop, the audit trail and secrets see | — | **Identical**: every action is still an `executeTool` call |

The saving comes from **steps 2, 5, 6, 7, 8, 10, 11**. They need recognising, not reasoning. Today each costs a full LLM round, often with an image.

### 5.4 What is different, in one table

| Dimension | Today | With a decision model |
|---|---|---|
| **Who chooses a routine step** | The LLM, every round | A calibrated decision model, within the LLM's current plan item |
| **What a routine decision costs** | A full LLM call: thousands of input tokens, images, output tokens, 2–5 s (about 17 s local) | One prefill over the mark list as text, no output, about 0.1–0.5 s *(estimate, to be measured)* |
| **Confidence** | None: the LLM's tool call is taken as given | A calibrated probability per decision. Below the threshold, the step goes to the LLM |
| **How the model is chosen** | Per run (the policy's tier), changed only on a stall | Per **step**: reflex or LLM, every round (the STEPGATE pattern) |
| **Input** | Screenshot(s) + marks + full context | Marks as text + the current plan item (no images) |
| **Plan** | The LLM keeps a checklist (E60.1) | The same checklist, now also *the scope* the decision model works within |
| **Batching** | `browser_plan`: steps chosen blind, stopping when the page moves | Each step decided cheaply from the page **as it is now**. `browser_plan` stays for the LLM |
| **Learned procedures (KG)** | Replay; the `judge` step is a `fast`-tier LLM call | Replay unchanged; `judge` and "find the element again" can be decision-model questions |
| **Gates, Stop, intent, audit, masking** | `executeTool` | **Unchanged**: `executeTool` |
| **Commit-class actions** | LLM + gates | **LLM + gates** (never the decision model) |
| **Policy** | Tiers fast/standard/frontier | One more rung below fast, off by default; off is byte-identical |

---

## 6. Where a decision model fits: the decision points

Ranked by expected value.

| # | Decision point | Question | Type | Acts on | Expected value |
|---|---|---|---|---|---|
| **D1** | **Next action within the current plan item** | "To do *‹plan item›*, what is the next action?" The options are the top-K marks × {click, type a known value, select}, plus `scroll`, `wait`, **`none of these → ask the LLM`** | Choice | `executeTool` with the chosen mark | **High.** Most routine steps |
| **D2** | **Did the last action land?** | "The last action was ‹A›. Did the page change the way it should have?" | Yes/No | Skip a re-read round, or escalate | **High.** A check code can verify, and it pairs with D1 |
| **D3** | **Page type** | "Is this a sign-in page / cookie or app banner / CAPTCHA / error page / still loading?" | Choice | Start the sign-in routine, close the banner, wait (all existing behaviours) | **High.** Cheap, and it starts behaviour that already exists |
| **D4** | **Is this plan item done? Is the goal done?** | Yes/No over the page and the item | Yes/No | Mark the item done, or propose finishing (the LLM confirms the success finish) | Medium |
| **D5** | **Knowledge Graph replay** | The `judge` step; "which mark is this procedure's element now?" | Yes/No, Choice | Replaces the `fast`-tier call | Medium. Contained, and easy to measure |
| **D6** | **Progress** | "How far toward the plan item is this?" | Score 0–4 | An extra signal for the stall detector | Low to medium |
| **D7** | **Should this step escalate?** | "Is this step routine?" | Yes/No | Chooses reflex or LLM | Medium. Moving the choice of model from per task to per step was STEPGATE's gain |

### Where it must never decide
| Situation | Why |
|---|---|
| **Commit-class actions**: a payment click, a send, a typed secret, an upload, any step with a gate target | These need the LLM, the gates and intent recording. Not negotiable. |
| **Writing text**: search queries, form content composed from the goal, message bodies | A fixed list can't hold every value. The LLM writes it; the reflex tier may only *choose a field* for a value that already exists (a task parameter, a saved-login reference). |
| **Planning**: which site, in what order, revising the plan | Finding 2: this is exactly where these models fail. |
| **Reading or extracting data**: balances, fares, comparisons, task outputs | The answer is data, not an option (`page_extract`, the LLM). |
| **New or unexpected situations** (an error never seen, an odd dialog, a site that changed) | Calibration breaks where the page is unlike anything it learned from. Low confidence escalates; a "none of these" answer escalates. |
| **No usable mark**: canvas, cross-origin frames, PDF viewers, the desktop | No text option to pick. That needs the screenshot and a position (the LLM). |
| **Finishing successfully** | The LLM confirms; the plan gate stays as it is. |

---

## 7. Proposed design

### 7.1 Principle
**The LLM decides what. The reflex tier decides how, step by step, inside one plan item. Anything unclear goes to the LLM.**

### 7.2 Flow of one round with the reflex tier on

```
chunk boundary (Stop, Pause, budgets, hop: unchanged)
  └─ observe(): screenshot + marks (unchanged)
  └─ stall detector (unchanged)
  └─ reflex gate: eligible?
        - a plan item is in progress (plan.ts)
        - the run is on its start tier, not escalated, not on the capable model
        - the policy has reflex on; the run is not a benchmark baseline arm
        - the last reflex step landed (D2), and no more than N reflex steps in a row (default 6)
     ├─ no  → LLM round (today's code path, byte-identical)
     └─ yes → DecisionPort.ask(state, [D3, D1, D7])
           ├─ D3 says sign-in / banner / loading → the existing routine or wait
           ├─ D1 answer with p ≥ τ_D1, the answer is stable when options are shuffled,
           │   it isn't "none", and the chosen action isn't commit-class
           │     → executeTool(action)   ← Stop, Pause, gates, intent, span, step row
           │     → D2 on the next observation; a "no" sends the next round to the LLM
           └─ otherwise → LLM round, with one log line:
                 "The fast decider was unsure (p=0.62) between [14] and [22]."
```

### 7.3 The port: harness, generic

A new port in `@marinoscar/hexactra-agent/ports`, with no framework, no SDK and no fabric (the package's import rule):

```ts
// packages/hexactra-agent/src/ports/decision.ts
export type DecisionQuestion =
  | { id: string; kind: 'choice'; prompt: string; options: { id: string; label: string }[] }
  | { id: string; kind: 'score'; prompt: string; levels: string[] }
  | { id: string; kind: 'yesno'; prompt: string };

export interface DecisionAnswer {
  id: string;
  /** The chosen option id or level, or 'yes' / 'no'. */
  value: string;
  /** Calibrated probability of `value`. */
  p: number;
  /** The full distribution, for logging and calibration. */
  dist: Record<string, number>;
}

export interface DecisionPort {
  /** One state, several questions, one call. Never throws: an error returns null and the LLM decides. */
  ask(state: string, questions: DecisionQuestion[], signal: AbortSignal): Promise<DecisionAnswer[] | null>;
  /** The backend label, for cost accounting and the trace. */
  label(): string;
}
```

- **The browser toolset** (`@marinoscar/hexactra-browser-agent`) builds the state text and the D1/D3 questions from the marks. This is a fixed template **we** control: the "adapter" that DICE warns about (§8).
- **The harness** owns the gate, the thresholds, shuffling the options, the "never commit-class" rule and the handback.
- **The console host** binds the port in `apps/api/src/runner/host/`. A new tool or loop behaviour goes in a package; the app only binds ports.

### 7.4 Backends behind the port

| Backend | How | Pros | Cons |
|---|---|---|---|
| **A. Self-hosted open model** (start here) | Qwen3-8B (or 4B) on vLLM. Prompt with options labelled A–N, read the label probabilities from **one prefill with at most 1 output token**, reuse the stable prompt prefix, FP8. Calibrate a temperature per question type on held-out runs | Page content stays in the deployment; no vendor lock-in; calibrated on *our* runs | Needs a GPU; we own the serving |
| **B. Hosted decision API** (Jev, OpenAI Decisions, Microsoft-Decision-1) | REST through the platform AI service | Nothing to operate; trained for this job | Page content goes to a vendor; early-access terms; prices not settled; less control over calibration |
| **C. A fine-tuned head on the open model** (later) | Train a dedicated output head, the way Jev's architecture is described, on our run data | Best calibration and speed | Only worth it after A shows value |

**Platform constraint.** The console must not import a provider SDK; AI calls go through the platform AI service (`console/AGENTS.md`, "Platform invariants", rule 2). That service may not yet support either (a) reading label probabilities from a completion or (b) a decision endpoint. If it doesn't, the console works around it in its own code until the platform adds it: a **seam request** to EnterpriseAppBase, never a patch to platform code. Filing that request is the first concrete dependency.

**Expected latency for backend A** (my estimate, to be measured): an 8B model, about 3,000 input tokens, no generation, cached prefix: **about 100–250 ms** on an L40S/H100-class GPU, **about 0.4–1 s** on an L4/A10.

### 7.5 Policy and settings

- One new policy field: `context.reflex: 'off' | 'on'`, **absent = off**.
- With it off, every built-in policy is **byte-identical**: `runner-characterisation.db.spec.ts` passes unchanged.
- The thresholds aren't settings. They are calibrated constants shipped with each backend version (simple by default: no knobs for the owner).
- The backend is chosen by the administrator in the deployment's AI settings. The owner sees one switch at most.

### 7.6 Asking simpler questions

Following §4.2, finding 2:
- **Prefer facts combined in code to one big choice.** First ask D3 (page type) and D2 (did it land), then D1 only among marks relevant to the plan item.
- **Shrink D1's options** to the top-K marks by text similarity to the plan item (the MindAct pattern), with K = 15–25. Always include `none of these`.
- **Shuffle the option order.** Ask D1 with two orders. Different answers mean escalate.

---

## 8. Safety, security and privacy

Hexactra's invariants (`AGENTS.md`) apply unchanged. The reflex tier adds **no new authority**.

| Concern | Control |
|---|---|
| **Stop and Pause** | Every reflex action goes through `executeTool`; Stop takes effect before the next action, as now. |
| **Commit-class actions** | Never eligible for the reflex tier. Enforced in the harness gate *and* checked against intent recording: any action that would record an intent under a gate target goes to the LLM. Architecture test: no reflex step row has `phase: intent`. |
| **Prompt injection** (HiddenLayer, DICE) | Page text in the state is **data**, quoted between fixed lines, as for the LLM. The adapters (state template, question templates, answer reader) are **our code with fixed templates**: no model or page text becomes a question, an option *label we act on*, or a threshold. A decision model can be tilted into a wrong *routine* click. The gates, the allowed sites and the commit-class exclusion bound what a wrong click can do: the same residual risk as today, at a lower cost per step. Shuffling the options and the run limit of N reflex steps in a row reduce sustained steering. |
| **Secret Material** | The state text is the **masked** mark list (names and placeholders masked as in E55; a field's value never becomes its name). The reflex tier never types a secret: `type_secret` is commit-class and goes to the LLM, and the fabric does the typing. |
| **Data leaving the deployment** | Backend A: none. Backend B: masked page text goes to the vendor, on the same terms as today's LLM providers. The administrator's choice of backend is that decision; the docs say it plainly. |
| **The audit trail** | Each reflex decision is a step with `decider: reflex`, the backend label, the question type, the chosen option id and its p, never the state text. Telemetry gets counts and latencies only. |
| **Benchmark isolation** | Unchanged: a trial reads nothing from the owner's account. A reflex policy is just another policy column. |

---

## 9. Economics: a model to test, not a claim

Expected cost per step with the reflex tier:

```
C = C_reflex + (1 − h) · C_llm
```

where `h` is the share of steps the reflex tier takes over (its coverage). For it to pay off, `C_reflex < h · C_llm`. Backend A's cost is mostly a fixed GPU; backend B charges per token, at a claimed small fraction of an LLM's price *(vendor)*.

Time per step:

```
T = T_reflex + (1 − h) · T_llm + T_action
```

Today `T_llm` is 2–5 s hosted and about 17 s local (runner.md). At h = 0.5 and T_reflex = 0.25 s, the model time per step roughly halves; page load and the action itself (`T_action`) are unchanged.

**Success is a hard limit, not one more term in the cost formula.** A cheaper run that fails more is worse. The go rule in §10 holds success level first.

No price or speed in this paper is a Hexactra fact until our benchmark measured it, the same rule the console applies to web search.

---

## 10. Evaluation plan (go/no-go)

| Phase | Duration | What | Go rule |
|---|---|---|---|
| **0. Capture the state** | ~1 week | The run dataset records the action and its outcome per step, but **not the mark list the model saw**. Add an opt-in, **masked** record of each round's state text (marks only: no screenshots, no typed values), kept like the trace and dropped by retention, **off unless the owner turns on "help improve the agent"**. Alternative with no new data: build states by replaying benchmark runs only | The masked state is in the dataset for ≥ 300 steps |
| **1. Offline replay** | ~1 week | For each recorded round, ask backend A (and B if a key is available) D1/D2/D3. Compare with the LLM's action and with the step's `ok`. Fit the temperatures on 70% of runs and test on 30%. Plot coverage against accuracy | At least **50% of steps at p ≥ τ with ≥ 97% agreement** with the LLM where the LLM's step succeeded; latency **p50 ≤ 300 ms, p95 ≤ 800 ms**; expected calibration error ≤ 0.05 |
| **2. Shadow in the benchmark** | ~1 week | A policy with reflex in **shadow**: it asks and logs, the LLM still acts. Measure agreement in closed loop | Same as phase 1, on the benchmark suite |
| **3. Live in the benchmark** | ~1 week | A policy with reflex **on**, against the same policy with it off, over several trials | **Success is not worse** (within the benchmark's noise band); model time per run ≥ 30% lower; cost per success lower; no reflex step on a commit-class action |
| **4. Owner opt-in** | n/a | `context.reflex: 'on'` in a copy of Balanced, for the owner's own runs | Weekly run review: no rise in failures or "unknown" steps |

Stop at the first phase that misses its rule. Phases 0–1 can run on the decision points D3 and D5 first (classification, replay `judge`), which are cheaper and safer than D1, as an early signal.

---

## 11. Risks and open questions

| Risk | Likelihood | Mitigation |
|---|---|---|
| Closed-loop compounding errors (finding 1) | **High** | The LLM owns the plan; at most N reflex steps in a row; D2 after each; benchmark-gated |
| Calibration doesn't transfer to new sites | Medium | Thresholds per question type; "none" and low p escalate; refit on new runs each week |
| Platform AI service lacks label probabilities or decision endpoints | Medium | Seam request upstream; a workaround in our own code meanwhile |
| GPU availability for backend A | Medium | Start with B for the offline phase if a key is available; nodes are GPU-backed (`docs/nodes.md`), but model calls belong to the console, not the node |
| Vendor churn (the category is three months old) | High | The port is vendor-neutral; question types are the shared standard |
| The owner doesn't want page text going to another vendor | n/a | Backend A by default |
| The state capture of phase 0 feels like surveillance | Low | Opt-in, masked, retention-bound, never screenshots or values |

**Questions for the owner:**
1. Is phase 0's opt-in masked state capture acceptable, or should phase 1 use benchmark runs only?
2. Backend A needs one GPU: is a console-side GPU (or a hosted inference endpoint for an open model) available?
3. Do we have early access to Jev or OpenAI Decisions for the comparison arm?

---

## 12. Proposed backlog (not filed)

Per `AGENTS.md`, work starts only from issues. If the owner approves, file one **post-v1** epic: it is a performance feature, not part of the remote-control slice.

**[EPIC E6x] Reflex tier: fast decision models for routine steps**

| Story | Scope | Acceptance criteria (abridged) |
|---|---|---|
| **E6x.1 Decision port and fake** | `DecisionPort` in `hexactra-agent/ports`, a deterministic fake, conformance cases | Port in the built output; the import scan passes; the fake answers every question type |
| **E6x.2 Masked state capture (opt-in)** | Per-round masked mark-list text in the run dataset, behind an owner switch | Off by default; a planted card number is found nowhere (like `run-dataset.db.spec.ts`); retention deletes it |
| **E6x.3 Offline replay harness** | Script under `scripts/runs/` that replays dataset rounds against a backend and prints coverage, accuracy, ECE and latency | Runs on a sample file; numbers reproducible with a fixed seed |
| **E6x.4 Backend A: self-hosted open model** | vLLM client through the platform AI service (or the seam workaround); label probabilities; temperature per question type | p50 ≤ 300 ms on the reference GPU; ECE ≤ 0.05 on held-out runs |
| **E6x.5 Platform seam request** | EnterpriseAppBase issue for label probabilities / decision endpoints | Filed with the template; workaround documented |
| **E6x.6 Reflex gate in the harness (shadow mode)** | Eligibility, thresholds, shuffling the options, the commit-class exclusion, handback log line, `decider: reflex` steps | Off is byte-identical (characterisation spec unchanged); architecture test: no reflex step is commit-class; Stop is honoured between reflex steps |
| **E6x.7 D3 page type + D5 replay judge** | The first live decision points (low risk) | Benchmark: success not worse; fewer `fast`-tier calls |
| **E6x.8 D1/D2 live behind the policy switch** | `context.reflex: 'on'` | Phase 3 go rule met on the benchmark |
| **E6x.9 Docs and threat model** | `console/docs/reflex.md`, a section in `security-*.md`, decision record | Reviewed by the owner |

---

## 13. Sources

All were read as search-engine summaries, not as full documents. Verify before citing externally.

**Vendors and products**
- [TypeSafe AI: Introducing System One Models & Jev](https://typesafe.ai/blog/introducing-system-one-models-and-jev); [TypeSafe docs: System One](https://docs.typesafe.ai/concepts/system-one); [Introduction](https://docs.typesafe.ai/introduction); [TypeSafe AI](https://typesafe.ai/)
- [TechCrunch: OpenAI makes its Jev competitor widely available](https://techcrunch.com/2026/10/22/openai-makes-its-jev-competitor-widely-available-as-decision-model-competition-heats-up/); [Classmethod: Decisions API GA on Azure OpenAI](https://dev.classmethod.jp/en/articles/azure-openai-decisions-api-ga/); [Precio Fishbone: OpenAI Decisions API on Azure](https://www.preciofishbone.com/knowledge-hub/openai-decisions-api-azure/); [eesel: Microsoft-Decision-1](https://www.eesel.ai/blog/microsoft-decision-1); [Rezolve: Jev vs Microsoft-Decision-1 vs OpenAI vs Gemini](https://www.rezolve.ai/blog/ai-decision-models-service-desk)
- [Snowflake Decision in Cortex AI Functions](https://www.snowflake.com/en/blog/snowflake-decision-cortex-ai-functions/); [Snowflake Decision Fast](https://www.snowflake.com/en/blog/snowflake-decision-fast-low-latency-ai-decisions/); [Cortex models and regions](https://docs.snowflake.com/en/user-guide/snowflake-cortex/aisql-regional-availability); [Routing tickets with Snowflake Decision (DEV)](https://dev.to/takimiko_gohan/routing-japanese-support-tickets-with-a-004m-token-model-in-snowflake-ha8); [Jev vs Snowflake Decision](https://jevhub.io/jev-vs-snowflake-decision)
- [Databricks: Introducing ai_decide](https://www.databricks.com/blog/introducing-aidecide-make-fast-decisions-your-governed-data); [Jane Zhang on X](https://x.com/jjanezhang/status/2105414552586432810); [TechJack: ai_decide public beta](https://techjacksolutions.com/ai-brief/databricks-ai-decide-public-beta-sql-classification/)
- Third-party explainers: [TrueFoundry](https://www.truefoundry.com/blog/typesafe-ai-jev), [Maxim](https://www.getmaxim.ai/articles/what-is-jev-system-one-model/), [DigitalOcean](https://www.digitalocean.com/resources/articles/what-is-jev), [DataCamp](https://www.datacamp.com/blog/system-one-models-jev)

**Open-weight work**
- [OpenJev](https://github.com/alanhuangyoo/OpenJev); [JevK5](https://github.com/allebee/jevk5); [open-alternative-jev](https://github.com/ikermoel/open-alternative-jev); [poorjev](https://github.com/rupeshpoojary9/poorjev); [Beveridge (arXiv 2611.18655)](https://arxiv.org/pdf/2611.18655); [DEV: open-source Jev alternatives](https://dev.to/rupesh_poojary_ce8e5e7994/open-source-jev-alternatives-run-typed-calibrated-llm-decisions-locally-4dfb); [DataCamp: top open-source Jev alternatives](https://www.datacamp.com/blog/top-open-source-jev-alternatives); [Awesome-Jev](https://github.com/reacher-z/Awesome-Jev)

**Research**
- [System1-Arena: Which Decisions Can Be Left to System 1? (arXiv 2610.21244)](https://arxiv.org/abs/2610.21244)
- [Reading Right, Acting Wrong (arXiv 2610.18579)](https://arxiv.org/html/2610.18579v1)
- [SO-Arena (arXiv 2611.15777)](https://arxiv.org/pdf/2611.15777)
- [Do I Need the Cloud? STEPGATE (arXiv 2610.07816)](https://arxiv.org/abs/2610.07816)
- [Evaluating and Benchmarking Jev (arXiv 2609.37647)](https://arxiv.org/pdf/2609.37647); [Small Heads, Strong Decisions (arXiv 2611.15592)](https://arxiv.org/pdf/2611.15592); [Hitchhiker's Guide to Agentic AI (arXiv 2606.24937)](https://arxiv.org/pdf/2606.24937); [Jev-IDS (arXiv 2610.01079)](https://arxiv.org/pdf/2610.01079)
- [DICE: interface attacks on System One models (arXiv 2610.14404)](https://arxiv.org/abs/2610.14404); [HiddenLayer finds Jev vulnerable to prompt injection](https://news.lavx.hu/article/hiddenlayer-finds-jev-decision-model-vulnerable-to-prompt-injection-attacks)
- [Evaluating Escalation Signals for LLM Routing (arXiv 2610.07354)](https://arxiv.org/html/2610.07354v1); [Cascading LLMs under adversarial attack (arXiv 2605.17288)](https://arxiv.org/pdf/2605.17288); [FrugalGPT cascade notes](https://github.com/pastorsj/LLMRouting/blob/main/cards/inter-model/frugalgpt-cascade.md)
- [Mind2Web / MindAct (arXiv 2306.06070)](https://arxiv.org/abs/2306.06070)

**Hexactra (this repository)**
- `console/docs/runner.md`: the layers, "A round, as the loop sees it", "How elements are identified", "The run plan", "Replay", "Plans of browser actions"
- `console/docs/runs.md`: "Exporting runs as a dataset", "Where the time went"
- `console/docs/benchmark.md`; `console/packages/hexactra-agent/src/{tiers,stall,stall-policy,plan,execute-tool}.ts`; `console/apps/api/src/runner/tier-request.ts`
- `AGENTS.md` (repository and console): one agent loop, `executeTool`, the invariants, simple by default
