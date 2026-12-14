# AGENTS.md

Shared rules for AI assistants working on this app (loaded by OpenCode, and by Claude Code through `CLAUDE.md`). Start at [README.md](README.md).

## What this repository is

An app on the published `@marinoscar/platform-*` packages, started from the platform starter. Stack: React 19 + MUI (web), NestJS 11 on Fastify + Prisma 7 + zod (API), PostgreSQL 16, the platform CLI, nginx same-origin, Docker Compose, Node 24.

## MANDATORY: never edit platform code here

The platform lives in `node_modules/@marinoscar/platform-*`. Never edit, patch, copy or vendor it, and never add `patch-package`, `npm link` or a `file:`/`workspace:` dependency on it: an app that edits its copy drifts from every other app, and `npm link` breaks the single-instance packages (Nest, React, MUI, zod). **Change it in the platform repository instead:** when a seam is missing, file a seam request with the platform's template (`https://github.com/marinoscar/EnterpriseAppBase/issues/new?template=seam_request.yml`), and work around it in this app's own code until the release that adds it.

Generated files are never hand-edited either: `apps/api/prisma/schema/` (`npm run db:compose`), the installed platform migrations recorded in `apps/api/prisma/platform.lock` (`npm run db:sync`), and the platform files under `infra/` recorded in `infra/platform-infra.lock.json` (`npm run platform:infra:sync`). `npm run platform:check` fails on any edit. Your own changes to the stack are overlays: `infra/compose/app.*.compose.yml`, `infra/compose/app.env.example`, `infra/nginx/app.d/`.

## Where things are

| What | Where |
|---|---|
| The platform's composition (every `forRoot()`, the host-port adapters, the seeded permissions) | `apps/api/src/platform/` |
| Which optional platform slices are mounted (storage, email, notifications, sharing, AI, backup, exports, onboarding, Android, telemetry) | `packages/shared/slices.json` `enabled` (read by the API and the web app); a slice is `apps/api/src/platform/<id>/` plus `apps/web/src/slices/<id>.tsx`; README, "Optional slices" |
| A feature to copy (model, permission, settings namespace, job, Doctor check) | `apps/api/src/skills/`, `apps/api/prisma/fragments/skills.prisma` (model, permission, settings, controller), `apps/api/src/recordings/recording-retention.jobs.ts` (job, cron, Doctor check); the sharing slice's sample record: `apps/api/src/platform/sharing/documents/`, `prisma/fragments/documents.prisma`. The starter's My notes sample was removed (#1494) |
| The routes and the two settings registries | `apps/web/src/App.tsx`, `apps/web/src/config/` (the core's cards; an optional slice's cards and routes are in `apps/web/src/slices/<id>.tsx`) |
| The CLI composition | `apps/cli/src/app.ts` |
| Updating the deployed console from Administration or the API (the platform's `software-update` slice, the host runner `hexactra deploy runner`; REST only, no MCP tool) | `apps/api/src/platform/software-update/`, `apps/web/src/slices/software-update.tsx`, [docs/software-update.md](docs/software-update.md) |
| The identity (name, repository, CLI name, colours) | `packages/shared/identity.json`; rename with `scripts/rename.mjs` |
| Each package's documentation and extension-point catalog | [platform-api](https://github.com/marinoscar/EnterpriseAppBase/tree/main/packages/platform-api/src) (one README per slice), [platform-web](https://github.com/marinoscar/EnterpriseAppBase/tree/main/packages/platform-web/src), [platform-contract](https://github.com/marinoscar/EnterpriseAppBase/tree/main/packages/platform-contract), [platform-db](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-db/README.md), [platform-cli](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-cli/README.md), [platform-infra](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-infra/README.md) |

README, "Add your first feature" is the recipe for a model, permission, settings card, job and Doctor check, copying `apps/api/src/skills/` and the recordings retention job.

## Working with a small context window

- Read package READMEs by section: `grep -n '^#' <file>` for headings, then read with `offset`/`limit`.
- Locate code with `grep -rn` before opening a file; read only the files a task names plus their direct neighbours.
- Use one subagent at a time and hand it the section to read, not the whole document.

## MANDATORY: Never a headless browser

Hexactra never uses a headless browser: not in a run, a benchmark, a test, a screenshot script or CI. Run Chrome headful, and under `xvfb-run -a` on a machine without a desktop. With Playwright, pass `headless: false`, because it defaults to headless. Never add a headless mode, flag, setting or fallback. The full rule, and how it is enforced, is in the repository's `AGENTS.md`, "MANDATORY: Never a headless browser" (#1091). `scripts/ci/check-no-headless.mjs` fails CI on a violation.

## MANDATORY: Agent run policies

A run's models and limits come from its agent policy ([README, Agent policies](README.md#agent-policies)). The rules below keep that true.

1. **Every browser-agent model call goes through the snapshot's resolved tiers.** The runner builds each call's provider, model, reasoning effort and output cap with `tierRequest(snapshot, tier)` (`apps/api/src/runner/tier-request.ts`), or `fallbackRequest` for a tier's fallback model. Never hard-code a model, never read `task.model` or `ai.defaultModel` in the runner, and never leave the model to the platform default for a `browser_agent` call.
2. **The runner reads only `runs.policy_snapshot`.** It never re-reads the policy row, the user's settings or the ceilings during a run: the snapshot (written once at the run's first step by `policySnapshot` in `runner/host/policy-snapshot.ts`) holds the spec, the effective budget and the resolved tiers.
3. **A new budget is added in two places together:** a nullable field in `budgetSchema` of `agentPolicySpecSchema` (`apps/api/src/policies/agent-policy.schema.ts`, with `BUDGET_LIMIT_KEYS`) and a key in `BudgetTracker` (`packages/hexactra-agent/src/budget.ts`, with `BUDGET_KEYS`, its stop reason and the ceilings schema). `null` always means unlimited, and every budget stop writes a typed `stop_reason`.
4. **Stall detection stays on for every policy, including Unlimited.** Do not add a way to switch it off. `stall.ts` keeps only digests, never typed text, secrets or images.
5. **A policy never widens the task's opt-ins** (allowed sites, confirmation before purchases) and never holds a secret. Built-ins are code in `builtin-policies.ts`: change a value by bumping its `version`.
6. **The export format is versioned** (`hexactra.agent-policies`, `formatVersion`): a change to the spec that older files cannot satisfy bumps `schemaVersion` and keeps the importer reading the old one.

## MANDATORY: The agent packages and the goal runner host

The agent harness and the browser toolset are workspace packages that the API **hosts** (E38.9, [decision record](docs/decisions/agent-packages.md), [docs/runner.md](docs/runner.md)): `@marinoscar/hexactra-agent` (`packages/hexactra-agent`, the generic harness) and `@marinoscar/hexactra-browser-agent` (`packages/hexactra-browser-agent`, the browser and desktop tools, the site and risk gates, vision). The web toolset (`packages/hexactra-web-agent`) and the files toolset (`packages/hexactra-files-agent`, E57.12: a new file tool is a new file and one line in a reserved slot, see its README, "Adding a tool") are packages of the same kind. `apps/api/src/runner/` keeps only the host: the bindings of the ports, the app's own tool families and the job entry point.

1. **A new tool, gate or loop behaviour goes in a package, with its test in the package. The app only binds ports.** A tool for a console service (a provider, a mailbox, a memory) is the one exception and lives in `apps/api/src/runner/host/tools/`. `apps/api/test/architecture/no-agent-logic.spec.ts` fails when a tool, a gate or loop code comes back into `apps/api/src/`.
2. **The harness package never imports a framework, a database client, the fabric, a provider SDK, a platform package or console code.** It imports only itself, `zod`, `@opentelemetry/api` and `node:` built-ins, and reaches the outside through the ports of `@marinoscar/hexactra-agent/ports`. A test scans the built output (`packages/hexactra-agent/test/imports.spec.ts`). The browser toolset imports only the harness.
3. **A tool is a `RunnerTool`** (`defineRunnerTool`): one file per tool or small family, `execute(ctx, args)` returning the text the model reads, the step recorded through `ctx.record` (never a database call of its own). A tool imports **neither the loop nor another tool**. Every call goes through `executeTool`; nothing bypasses the gates or Stop.
4. **No change in behaviour hides in a move.** A prompt, a tool name or description, a step text or the order of the offered tools changes what the agent does: it needs its own issue, and `test/runner-characterisation.db.spec.ts` (tool list and schemas, the input of each round, fabric actions, step rows, the final run row) is updated deliberately and the diff read.
5. **A host proves its bindings** with `runHarnessHostConformance` (`@marinoscar/hexactra-agent/testing`); the console runs it in `apps/api/test/agent-host-conformance.db.spec.ts`. A change to a port or to a binding keeps it green.
6. **The apps import the packages' built output.** Run `npm run build:packages` (from `console/`) after `npm ci` and after any change in `packages/hexactra-*`; the root `build`, `typecheck` and `test` scripts do it first, CI runs `build:packages`, `typecheck:packages` and `test:packages` before the apps, and the API image builds them. `npm run check:package-pack` dry-runs `npm pack`; publishing is off.
7. **No runner file is over 400 lines**, and `goal-runner.service.ts` stays a thin service (under 250). Adding a tool: the checklist in [docs/runner.md](docs/runner.md#how-to-add-a-tool).
8. **A tool that is set up and switched on is always available** (E50.17, #987). Every run and chat of an owner is offered web search, each active connected account at the capabilities switched on, and each MCP tool set to `read` or `write`; the owner's switch on the Accounts and tools page (and the administrator's deployment switches) is the only thing that turns one on or off. Three functions implement it: `runConnections` (`apps/api/src/runner/host/connections/run-connections.ts`, connections and MCP servers), `web-availability.ts` (`apps/api/src/runner/host/`, web search, E50.7) and `files-availability.ts` (the same folder, the file tools, E57.12: on while `files.enabled` and storage are on; an AI app's run also needs that app's `allowFiles`, E57.24). Never add a per-task or per-chat list, a model or a page that decides availability, and never drop an enabled MCP tool silently (over the per-run cap they wait behind `open_toolbox`). Every send or change still goes through the connection gate, which since E58.6 (#1213) lets a switched-on write through without a question and asks only after an unknown outcome (`runner/host/gates/connection-gate.ts`). A benchmark trial is the one exception: it runs isolated from the owner's account (E56, `benchmarkIsolated` in `runner/host/run-limits.ts`, `test/benchmark-isolation.db.spec.ts`). `apps/api/test/tools-always-available.db.spec.ts` proves the rule; `test/architecture/tools-always-available.spec.ts` fails when code reads `task_connections` or `conversation_connections` again.

## MANDATORY: Web search and diagnostics

Web search (epic E50, [owner guide](docs/web-search.md), [threat model](docs/security-web-search.md), [decision record](docs/decisions/web-search.md)): the tools are the package `@marinoscar/hexactra-web-agent`; the host is `apps/api/src/web-search/`; diagnostics are `apps/api/src/diagnostics/`. A later change must keep:

1. **A provider is one file.** `apps/api/src/web-search/providers/<id>.provider.ts` on the provider kit (`providers/provider-kit.ts`), its fake in `web-search/testing/`, registered in `web-search.module.ts`; the service, the tools and the web app do not change for it ([How to add a search provider](docs/web-search.md#how-to-add-a-search-provider)). The id is permanent.
2. **Every provider passes the contract test** (`apps/api/test/support/search-provider-contract.ts`, one `test/search-provider-<id>.spec.ts` each): cleaned and capped hits, closed codes with no provider text, Stop, the key in one header only, declared hosts only, the diagnostic stages.
3. **A code without a remedy fails a test.** Every code a stage can return has an entry in `packages/shared/diagnostics.json` (`test/diagnostics.spec.ts`, `test/web-search-diagnostics.spec.ts`); the table in `docs/web-search.md` is generated from it (`npm run docs:diagnostics`, checked in CI with `-- --check`): edit the JSON, never the table.
4. **No SDK.** A provider is called through `OutboundHttp`, or the platform AI service for an answer-type provider; never a provider SDK, and the hosted `web_search` tool only inside `apps/api/src/web-search/` (`test/architecture/hosted-web-search.spec.ts`).
5. **No price as fact.** A cost is `estimatedCostPerCallUsd`, dated in a comment, overridable by the administrator, and shown as an estimate; never a price in the UI, a doc or a claim that web search is cheaper or faster than the browser until the benchmark measured it (#1040).

## MANDATORY: Lessons from owner runs

A fix whose issue cites an owner run (a run id) adds or extends a lessons challenge (category `lessons`, `origin: { issue, run, lesson }`) in the same epic, failing without the fix and passing with it, or its PR says why it cannot be benchmarked (a phone, a connected account, the node's window geometry). The challenge site stays generic: no site's name, wording, page text, personal data or secret from the run. How: [docs/benchmark.md, "Lessons from real runs"](docs/benchmark.md#lessons-from-real-runs) and "How to add a challenge"; the backfill of earlier epics is the table there (E61.9, #1394).

## MANDATORY: Knowledge Graph

The Knowledge Graph (epic E46, [owner guide](docs/knowledge-graph.md), [threat model](docs/security-kgraph.md), [decision record](docs/decisions/knowledge-graph.md)) learns a saved task's procedure from the owner's own runs and replays it. It is experimental and off by default at four levels (deployment, user, task, run; the run level is not yet offered on the start-run form or API, #794). The engine is the package `@marinoscar/hexactra-kgraph` ([README](packages/hexactra-kgraph/README.md)); the host is `apps/api/src/kgraph/` and `apps/api/src/runner/host/kgraph/`. A later change must keep:

1. **Off is byte-identical.** With the feature off at any level, `apps/api/test/runner-characterisation.db.spec.ts` passes unchanged: same instructions, tool list and schemas, round input, fabric actions, step rows and run row.
2. **New tables only.** Knowledge Graph data lives in new `kg_` tables (per-task and per-run settings keyed by `task_id` / `run_id`); no column of an existing table changes, and no existing route, response or MCP tool changes shape.
3. **A failure never fails a run.** An error in capture, compile, replay, check or repair is logged and counted, and the run continues with the agent loop.
4. **Nothing bypasses `executeTool`.** A replayed step runs through the same wrapper as a model-chosen call: Stop, Pause, the gates, the span and intent recording.
5. **The graph grants nothing.** The gates read the run's own limits, never the graph: no widened site, connection, recipient, secret or saved approval comes from it.
6. **Sensitive changes need the owner.** A change that adds or changes a send, a payment, a recipient, a site, an account or a credential is approved only by the owner, signed in, in the console.
7. **The package core imports no harness.** `@marinoscar/hexactra-kgraph` imports only itself, `zod`, `@opentelemetry/api` and `node:` built-ins; only `src/harness/` may import `@marinoscar/hexactra-agent` (a test scans the built output).
8. **A site fact is data, made active only by the owner's own act** (phase 5, #847; E46.36, #892). It is never an instruction or a permission, never holds Secret Material (the memories secret rules and `sensitive-patterns` refuse it), and never widens a run's sites, accounts, recipients, secrets or approvals. A fact becomes active only when the owner approves it, signed in, in the console, or through their opt-in auto-approve setting (`kgraph.autoApproveFacts`, off by default), which covers ONLY a newly derived fact (source `derived`, from server records) of kind navigation, timing or quirk that passes `validateSiteFact`. A sign-in fact, an agent or MCP proposal and an imported fact always stay `proposed` until the owner approves it. Never add a path that activates any other fact automatically.
9. **Reuse across goals only offers.** With `kgraph.everyday` on, a chat or one-off run is offered matched procedures (exact registrable domain, `active` only, deterministic, no model) and site facts; a procedure runs only when the agent calls `run_procedure`, through `executeTool`. With it off, the run is byte-identical.

## MANDATORY: Decision model (epic E62)

The decision model (epic E62, #1395; [decision record](docs/decisions/decision-model.md), [threat model](docs/security-decision-model.md)) is a second agent mode: a fast decision model takes routine steps inside the LLM's current plan item. It is experimental and off by default (administrator, user, policy, run; E62.16 moved the per-item setting from the task to the agent policy, a per-user row keyed by the policy reference, never the policy's spec). A later change must keep:

1. **Standard is byte-identical.** With the agent mode `standard`, absent, or forced to Standard by a switch, `apps/api/test/runner-characterisation.db.spec.ts` passes unchanged. An architecture test fails if the Standard path can reach `DecisionPort`.
2. **One agent loop.** The decision model is a gate inside `runLoop`, never a second loop. Every action it picks goes through `executeTool`.
3. **Never commit-class, never typed text, never a gate.** A payment click, a send, a typed secret, an upload or an account write is never offered to the decision model. No gate reads its answer.
4. **A mode widens nothing.** Allowed sites, confirmation, budgets, tiers, approvals, recipients, connections and secrets are the run's own in every mode.
5. **Page text is data.** The state and the questions are fixed templates we own; no model or page text becomes a question, a threshold or the id of an option we act on.
6. **New `dm_` tables only.** No existing table, route, response or MCP tool changes shape.
7. **A decision-model failure never fails a run.** `DecisionPort.ask` never throws; the round goes to the LLM.
8. **Pinned versions.** A backend is called with a pinned model version, and its thresholds are stored with that version; a version with no thresholds runs only in shadow.

## MANDATORY: MCP tools

The console is an MCP server (`POST /api/mcp`). Hosted assistants (ChatGPT, Claude) sign in with OAuth and get only the scopes the owner ticked; personal access tokens and sessions keep every tool. Reference: [docs/mcp.md](docs/mcp.md); threat model: [docs/security-hosted-clients.md](docs/security-hosted-clients.md).

1. **One tool registry.** Every tool is an `McpTool` in `apps/api/src/mcp/mcp.tools.ts`; titles, scopes, annotations, schemas and card links are fields of it. Never keep a second list keyed by tool name outside the registry.
2. **A tool name is permanent.** Never rename or remove one; add. `apps/api/test/mcp-manifest.spec.ts` pins every name, hint and schema hash in `apps/api/test/__snapshots__/mcp-tools.json`.
3. **Every tool declares `title`, `scope`, `effect` (`read`, `write`, `destructive`) and `openWorld`.** A name is at most 64 characters and a description is narrow and accurate, with no instructions beyond what the tool does. No tool mixes reading and writing. A tool that needs no consent of its own still names the scope that offers it.
4. **Page-derived text is marked untrusted.** A result that carries text from a web page (page text, element labels, `browser_evaluate` values, tab titles, a run's answer and notes) starts with `UNTRUSTED_NOTICE` and sets `untrusted: true` (`apps/api/src/mcp/mcp.results.ts`).
5. **No tool returns a secret.** Not a token, a key, a handoff secret or the fabric token. Results pass the redaction in `mcp.redact.ts`, and the secret-egress test walks every tool for a personal access token and an OAuth app.
6. **Hosted callers never provide a secret.** `browser_type_secret` types what the owner entered on the signed-in console page; `inbox_answer` for an OAuth app refuses a secret and a high-risk confirmation (`answerable_here: false`). A card or tool links the owner to the console for a secret; it never collects one.
7. **Results respect the limits** (`apps/api/src/mcp/mcp.results.ts`): size, screenshots and the 220 s deadline for OAuth callers. Nothing long-running runs inline: a tool starts a queue job or a run and returns how to follow it (`run_wait`).
8. **A new tool is checked against the capability registry** (`packages/shared/capabilities.json`; a tool without a REST route behind it gets the route first, because tools call REST in-process) and, if it is new capability, has a row in [docs/parity.md](docs/parity.md).
9. **A new widget** (`apps/mcp-ui`) calls only the tools its bundle names in `scripts/check-bundle.mjs` (`WIDGETS`), makes no network request of its own, renders every string as text, and has no secret input ([docs/mcp-apps.md](docs/mcp-apps.md)).
10. **Update the manifest snapshot deliberately.** `UPDATE_MCP_MANIFEST=1 npx jest --config ./test/jest.config.js mcp-manifest` (from `apps/api`) rewrites the snapshot and the generated tables in `docs/mcp.md`; review the diff. Never hand-edit the text between the `mcp-scopes` and `mcp-tools` markers.
11. **The OAuth server and its scopes are the platform's.** The console only registers scopes and the protected resource (`apps/api/src/mcp/mcp.oauth.ts`, `mcp.scopes.ts`); a missing seam is an EnterpriseAppBase seam request.

## Platform invariants this app must still respect

The packages enforce these in their own code; your code must not undo them. `apps/api/test/conformance.spec.ts` (`runPlatformConformance()`) checks the first, third and fourth on every `npm test`.

1. **Every long-running activity is a queue job.** Anything that outlives the request or cron tick that started it is a registered `JobHandler` enqueued through `JobsService`. A `@Cron` only decides whether work is due and enqueues it (`enqueueHousekeepingJob`); a detached `void this.work()` or an `@OnEvent` that does I/O is a violation. A job declares `profile: { maxRuntimeMs, maxAttempts }` or takes the default. A job `type` string is permanent once jobs of it exist.
2. **AI.** Never import a provider SDK, never call AI from the browser, and never broker a key to a worker node: use the AI slice's `AiService.forUser(...)` server-side. AI jobs are server-only.
3. **Settings UI Pattern.** Every settings page is a card APPENDED to `apps/web/src/config/adminSections.tsx` or `userSettingsSections.tsx` (an optional slice declares its cards in `apps/web/src/slices/<id>.tsx`, composed into them, the Danger Zone staying last), rendered by the packaged `SettingsHub`; its `permission` is the exact string the API route enforces; a settings page is never a new tab on another page.
4. **Security by default.** Every route declares `@Auth()` (or a deliberate `@Public()`): there is no global guard. Validate every input with zod. A model with a foreign key to `User` is registered in the user-owned data registry with its purge and export policy, and read through `PrismaService.forUser(...)`.
5. **`notify()` after the commit.** A notification is sent after the triggering write commits, outside any `$transaction`.
6. **Environment variables.** Deployment secrets only (`infra/compose/.env.example` is generated: an app variable goes in `infra/compose/app.env.example`, then `npm run platform:infra:sync`). Storage, AI, SMTP and Web Push are configured at runtime in the admin UI and never get an environment variable. **Never add a commented `# KEY=value` line** to an `.env.example`: the CLI's env parser reads it as a declared variable and its conformance test fails.
7. **Migrations.** The platform's migrations are installed by `npm run db:sync` and never edited; yours are authored with `npm run prisma:migrate:dev` after them. The API never migrates on startup.
8. **An error code is registered.** The platform's exception filter keeps a thrown `code` only when `registerErrorCode` names it for that status; any other code reaches the caller as the status default (`CONFLICT`, `NOT_FOUND`). Register a new code in an `*.errors.ts` file next to the code that throws it, one status per code, then regenerate `packages/sdk/openapi.json` (`UPDATE_SDK_OPENAPI=1`, `sdk.db.spec.ts`) and the SDK types. `apps/api/test/error-codes-registered.spec.ts` fails on an unregistered code; never add one to its known list (#1502).

## Key commands

```bash
npm run setup                          # build the CLI and write infra/compose/.env
npm run platform:check                 # migrations, composed schema and infra fragments equal the packages'
npm run build:packages                 # the agent packages (packages/hexactra-*): first after npm ci; typecheck, test and build run it for you
npm run test:packages                  # their own tests; npm run check:package-pack dry-runs the tarballs
npm run typecheck                      # the packages and all three workspaces (or --workspace=api|web|cli)
npm test                               # API (with runPlatformConformance), web and CLI
npm run test:db --workspace=api        # real-Postgres tier (*.db.spec.ts)
npm run test:run --workspace=web       # Vitest, single run
npm run build
cd apps/api && npm run db:compose      # after editing a fragment in apps/api/prisma/fragments/; then prisma:generate
```

The db tier boots the app once per spec file. A db spec that reads `/api/openapi.json` or `/api/docs` boots it with `createApp({ docs: true })`; the others leave the API reference out, which saves about 4 s per file (#1043, `apps/api/test/db-tier-jobs.setup.ts`). In CI the tier runs as four shards, each with its own database (`.github/workflows/console.yml`, job `db`); never make one db spec depend on another's data.

Run the dev stack with the Compose commands in README, "Run it". Use the `npm run prisma:*` scripts, never bare `npx prisma`.

## Commits

Conventional Commits (`<type>(<scope>): <summary>`), small and single-purpose, a behaviour change with its tests. Do not push or open a pull request unless asked.

**Version bump.** A pull request that changes what users get (a CLI command, a TUI screen, an API route, a page) bumps the console version in the same pull request:
- **Minor** for a new command or capability. **Patch** for a fix.
- **All four manifests together:** `apps/api`, `apps/web`, `apps/cli` and `packages/shared` `package.json`, plus `npm install --package-lock-only`. These are the files `hexactra deploy` bumps, so they never drift apart.
- **Why:** the installer shows the old and new CLI version, and `hexactra --version` is how people know they have a change. A deploy's own `chore(release): x.y.z` commit is a patch on top of that.
