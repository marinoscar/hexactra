<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/hexactra-banner-dark.png">
    <img src="docs/brand/hexactra-banner.png" alt="hexactra: Hexactra acts as you. It uses your browser, your accounts and your files, under your control, from any AI assistant." width="100%">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/marinoscar/hexactra/actions/workflows/ci.yml"><img src="https://github.com/marinoscar/hexactra/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/marinoscar/hexactra/actions/workflows/console.yml"><img src="https://github.com/marinoscar/hexactra/actions/workflows/console.yml/badge.svg" alt="Console CI"></a>
  <a href="https://github.com/marinoscar/hexactra/actions/workflows/console-android.yml"><img src="https://github.com/marinoscar/hexactra/actions/workflows/console-android.yml/badge.svg" alt="Android CI"></a>
</p>

<p align="center">
  <a href="docs/promo/hexactra-promo.mp4"><img src="docs/promo/hexactra-promo.gif" alt="hexactra promo: an agent that works in a real browser on your machine, signs in with your saved login and a one-time code, and delivers a finished document" width="720"></a>
  <br>
  <a href="docs/promo/hexactra-promo.mp4"><b>▶ Watch the promo (72 s, with sound)</b></a> ·
  <a href="docs/promo/hexactra-teaser.mp4">teaser (24 s)</a> ·
  <a href="docs/promo/hexactra-teaser-vertical.mp4">vertical teaser</a>
</p>

**Hexactra acts as you.** It uses your browser, your accounts, your files and your phone, the way you would, under your control, from any AI assistant. It is a self-hosted personal agent with its owner's powers: your digital self. It picks the right capability for each job, learns a task once so the next run is faster and cheaper, and lets you watch and stop every step.

**What it can do:**

1. **Browser:** real, visible Chrome with your sign-ins, on a machine you own.
2. **Accounts:** your Google and Microsoft mail, calendar, documents, sheets and Drive, and the MCP tools you add.
3. **Files:** download, read, write and upload files, kept for a day.
4. **Web search:** search and read public pages without opening the browser.
5. **Phone:** place a call for you in English or Spanish and report back (epic E64 [#1503](https://github.com/marinoscar/hexactra/issues/1503); built and tested against fakes, not yet proven on a real call; [owner guide](console/docs/phone-calls.md)).

**Three ways to use it:**

1. **From an AI assistant over MCP** (ChatGPT, Claude or any MCP client): hand Hexactra a goal and get the result back. This is the main way in ([hosted clients](console/docs/hosted-clients.md), [MCP](console/docs/mcp.md)).
2. **The console**, the control room: chat, saved tasks and schedules, and the place where you watch a run, take over, answer its questions and set things up (web app, installable PWA, and the Android app).
3. **The API, SDK and CLI:** REST with a TypeScript SDK, and the `hexactra` CLI and TUI for scripts and terminals.

**How it works:**

- **Your powers, on your machines.** Real Google Chrome, never headless, with persistent profiles that keep their sign-ins. It runs on **nodes** you own, such as a mini PC on your home network, because many sites block datacenter IPs. A node connects out over HTTPS with no inbound ports, runs **unattended** (its own desktop) or **attended** (your desktop and Chrome), and updates itself between runs. See [docs/nodes.md](docs/nodes.md).
- **Chat, tasks and runs.** Ask in chat. Save what works as a task with parameters and a schedule. Every run is a durable, stoppable record with a live plan of what the agent is doing.
- **Secrets it uses but never sees.** Saved logins, identity details and cards come from the built-in store or Vault. Text-message codes are relayed by the Android app. The fabric types them into the page, and the model never sees them.
- **It learns.** The Knowledge Graph turns a task's recorded steps into a procedure it can replay without the model, and repairs it with AI when a site changes. Memories and saved approvals keep what you taught it.
- **You stay in control.** Stop takes effect before the next action. You can also pause, take over the browser, read a masked trace, record a run on video, and set per-task limits (allowed sites, confirmation before purchases).
- **One capability, every surface.** Web app (installable PWA), Android app, CLI and TUI, REST with a TypeScript SDK, and MCP for agent frameworks and for ChatGPT and Claude.

---

## What you can do with it

### Run work

| Capability | What it means |
|---|---|
| **Chat** | Ask, clarify, run, and save the result as a task, all in one thread. The chat finds the right saved task and can run a task over a batch of inputs. See [chat](console/docs/chat.md). |
| **Tasks** | A goal with parameters, the node and profile it runs on, an agent policy, allowed sites, confirmation before purchases, a schedule in your time zone, and deliveries after the run. The [task builder](console/docs/task-builder.md) drafts one by interviewing you, and ["Improve this task"](console/docs/task-improver.md) refines it from its runs. |
| **Runs (the AI goal runner)** | The server-side runner works step by step: observe, reason, act, verify. It keeps a **plan** you watch live. Every run is a durable state machine you can stop at any time. See [runner](console/docs/runner.md) and [runs](console/docs/runs.md). |
| **Live run view** | The browser as a live stream, the plan with the item in progress, where the time is going, and **Take over** when you want the browser yourself. |
| **Inbox (handoffs)** | Everything agents are waiting for (a CAPTCHA, a code, a sign-in, a confirmation) in one place. Answer it and the run continues. |
| **Files** | Download from sites, keep files for 24 hours, upload to sites and accounts, read PDF, Word and Excel, and write formatted documents. See [files](console/docs/files.md). |
| **Web search and skills** | Swappable search providers with their keys in the Vault ([web search](console/docs/web-search.md)), and [skills](console/docs/skills.md) you write once and every run can read. |

### Know you

| Capability | What it means |
|---|---|
| **Secrets** | Saved logins, identity details and cards from the built-in store or HashiCorp Vault. A secret is released only for the exact site open in the browser, and a card only with your approval per merchant and amount. See [secrets](console/docs/secrets.md), [text-message codes](console/docs/phone-codes.md). |
| **Memories and saved approvals** | Facts about you that runs reuse, and approvals you ticked once (a site, a category, a label). Only your own act creates either. See [memories](console/docs/memories.md), [approvals](console/docs/approvals.md). |
| **Knowledge Graph** | Learns a task's procedure from what the server recorded, replays it without the model, reuses it across goals on the same site, keeps site facts, and repairs it with AI. Off by default. See [knowledge graph](console/docs/knowledge-graph.md). |

### Act across your accounts

| Capability | What it means |
|---|---|
| **Connections** | Your Google and Microsoft accounts (mail, calendar, documents, sheets, Drive) and MCP servers over HTTPS. Mail is sent as formatted HTML. What you switch on is available to every task and chat, and a write the goal needs goes ahead; switch a capability off to stop it. A company on Microsoft Entra ID (Azure AD) can limit it to its own accounts, set up from Administration. Every connection has a Test and Diagnostics. See [connections](console/docs/connections.md) and [Microsoft Entra ID for a company](console/docs/microsoft-entra.md). |
| **Deliveries and notifications** | Results after a run to recipients you fixed, plus web notifications, email, Web Push and the Android app. Stop a run or approve a step straight from a notification. See [deliveries](console/docs/deliveries.md). |
| **Webhooks and alerts** | Signed outbound webhooks for run and schedule events. Alerts fire for an offline browser host, a schedule failing several times in a row, or a user over a token or budget limit. |
| **External agents** | Your own agent drives a browser through the console, and the console records it as a run: you see each step, can stop it, and answer its handoffs. |

### Trust and control

| Capability | What it means |
|---|---|
| **Stop, Pause and crash safety** | Every tool goes through one wrapper that checks Stop and Pause first. A payment, a typed secret or a send is recorded as an intent before it happens and is never repeated when its outcome is unknown. |
| **Trace, export and recordings** | A masked step-by-step trace with JSON and PDF export, and an opt-in video of a run that only its owner can play, with an admin retention setting. See [recordings](console/docs/recordings.md). |
| **Agent policies** | Choose which models a run uses (Fast, Standard or Frontier tiers, escalating when it is stuck) and how much it may spend: budgets for actions, model calls, time, tokens and cost, each optionally unlimited. See [Agent policies](console/README.md#agent-policies). |
| **Reliability** | Sign-in routines and health checks, a pre-flight before a run, a model guard, and a weekly review of your runs. See [runs](console/docs/runs.md#health-checks). |

### Measure

| Capability | What it means |
|---|---|
| **Usage and cost** | Token and cost reporting per run, task, model and user, with rollups and price overrides. See [usage](console/docs/usage.md). |
| **Run analytics** | A runs dashboard (yours and, for admins, everyone's), run statistics, and a dataset export for analysis. See [runs](console/docs/runs.md#exporting-runs-as-a-dataset). |
| **Benchmarks** | A challenge site run under several agent policies on a real node, graded from the site's state, with a scorecard of success, tokens and cost. See [benchmark](console/docs/benchmark.md). |

### Operate

| Capability | What it means |
|---|---|
| **Fleet** | Enroll nodes, run several named profiles per node, drain, revoke and restart them, and open a gated web viewer on any browser. Nodes update themselves between runs. |
| **Standalone extension** | The Chrome extension is also an AI browser assistant on its own: side-panel chat with your own OpenAI-compatible provider, no server required. |
| **Operations** | Sign-in with roles and personal access tokens, OpenTelemetry traces and metrics with a browser-agent dashboard, the admin Doctor, database backup and restore. |

## Use it from anywhere

| Surface | Where |
|---|---|
| **Web app**, installable as a PWA (desktop and mobile) | The console at `/` ([console/README.md](console/README.md)) |
| **Android app**: a Trusted Web Activity with deep links and actionable notifications | [console/docs/runbooks/android-app.md](console/docs/runbooks/android-app.md) |
| **CLI and terminal UI**: `hexactra tasks`, `runs`, `inbox`, `fleet`, ... | [console/apps/cli/README.md](console/apps/cli/README.md) |
| **REST API**, OpenAPI at `/api/docs`, with a generated TypeScript SDK | `console/packages/sdk` |
| **MCP** for agent frameworks (Hermes Agent, OpenClaw, Pi) with a personal access token: `POST /api/mcp` (Streamable HTTP) or `hexactra mcp serve` (stdio) | [console/docs/agent-frameworks.md](console/docs/agent-frameworks.md), reference [console/docs/mcp.md](console/docs/mcp.md) |
| **MCP for hosted assistants (ChatGPT, Claude, Claude Code): OAuth, scoped consent, in-chat cards** | Enable and use it: [console/README.md](console/README.md#use-hexactra-from-chatgpt-claude-and-other-assistants); per-client steps: [console/docs/hosted-clients.md](console/docs/hosted-clients.md) |
| **Chrome extension**: the hand inside each browser, and a standalone AI assistant | [apps/chrome-extension/DEMO_GUIDE.md](apps/chrome-extension/DEMO_GUIDE.md) |

**Use it from ChatGPT or Claude.** An administrator puts the console on a public HTTPS address and turns on sign-in for AI apps ([Enable it](console/README.md#enable-it-deployment-owner-or-administrator)); then anyone adds `https://<console>/api/mcp` as a connector, signs in on the console and ticks what the app may do ([Use it](console/README.md#use-it-everyone-with-an-account)).

`console/packages/shared/capabilities.json` is the parity registry: each surface's tests fail when a capability is missing from it without a recorded reason.

## How it fits together

```mermaid
flowchart LR
  subgraph Clients
    W[Web PWA]
    A[Android app]
    C[CLI / TUI]
    M[MCP / SDK / REST]
  end
  subgraph Console["hexactra Console (console/)"]
    API[API + AI goal runner<br/>tasks, runs, inbox, schedules,<br/>notifications, webhooks, alerts]
  end
  subgraph Fabric["hexactra Fabric (crates/)"]
    CP[Control plane /v1]
    HA[Host agent]
    NH[Native host]
  end
  EXT[Chrome extension<br/>in a real Chrome profile]

  W & A & C & M --> API
  API -- service token --> CP
  CP <-- long poll --> HA
  HA <--> NH <--> EXT
```

- **The Console** is the single user-facing control point. It holds identity, roles, tasks, runs and the AI goal runner, and it is the only client that holds the fabric's service token.
- **The Fabric** is the browser execution layer: a Rust control plane with durable state, and host agents that keep one browser per profile. It runs what it is told and has no agent loop: the one loop (observe, reason, act, verify) is the console's goal runner, `console/apps/api/src/runner/` ([decision record](docs/decisions/one-agent-loop.md)).
- **Nodes** are where the host agents run. The primary node is a machine on your residential network (a mini PC at home), connected outbound over HTTPS, in unattended or attended mode, or both. A browser host bundled on the VPS is optional, and expect more challenges from sites there. See [docs/nodes.md](docs/nodes.md).
- Architecture in depth: [VISION.MD §26](VISION.MD) (console and fabric) and §5 to §6.

## Get started

**1. Run the console on a server** (console and fabric in one Compose stack, with an optional bundled browser host):
[console/docs/runbooks/vps-stack.md](console/docs/runbooks/vps-stack.md)

**2. Install the `hexactra` CLI** (Node 24; it updates in place when re-run):

```bash
curl -fsSL https://raw.githubusercontent.com/marinoscar/hexactra/main/install.sh | bash
hexactra login --server https://<your console>
hexactra            # the terminal UI
```

<p align="center">
  <img src="console/apps/cli/docs/images/tui-logged-in.png" alt="The hexactra terminal UI: the grouped menu (Agent, Worker, Server, Developer, Account)" width="640">
</p>

The terminal UI groups everything into **Agent** (Inbox, Runs, Fleet, this machine as a browser node), **Worker** (jobs queue, worker node), **Server** (deploy, status), **Developer** (Android app, API calls) and **Account**. Logged out, it shows only what works without a server. Details and screenshots: [console/apps/cli/README.md](console/apps/cli/README.md#the-terminal-ui).

Re-running the same command updates the CLI. It prints the current and the new version (with their commits) before it builds, for example `current version: hexactra 0.1.1 (0822b47)` and `new version: hexactra 0.1.2 (…)`.

Install options, commands and screenshots: [console/apps/cli/README.md](console/apps/cli/README.md).

**3. Add a node at home** (the primary way to run browsers). On a Linux machine on your home network, with the CLI logged in to your console:

```bash
hexactra agent install --mode unattended   # its own desktop from boot; or --mode attended (your desktop and Chrome), or both
hexactra agent update                      # once: after that the node updates itself between runs
```

The node model, modes, automatic updates, security and troubleshooting: [docs/nodes.md](docs/nodes.md).

### For developers

**Drive your own signed-in Chrome on a Linux desktop**, from the `hexactra-fabric` CLI or the `hexactra-mcp` MCP server:

```bash
scripts/install-remote-control.sh   # build, install to ~/.local/bin, start user services
# load apps/chrome-extension/dist in Chrome (Developer mode -> Load unpacked)
hexactra-fabric status
hexactra-fabric navigate https://example.com && hexactra-fabric screenshot -o page.jpg
```

- Quickstart, remote access and safety: [docs/remote-control-quickstart.md](docs/remote-control-quickstart.md)
- Desktop off? Run the always-on container host (browser on demand, plus a web viewer): [docs/container-host.md](docs/container-host.md)
- Fabric `/v1` API: [docs/remote-control-api.md](docs/remote-control-api.md)
- Proven by a real-Chromium end-to-end test in CI: `tests/e2e/remote-control.e2e.mjs`

**Use the extension on its own**: build it (`pnpm --filter @hexactra/chrome-extension build`), load `apps/chrome-extension/dist` unpacked, and add your model provider in the side panel.

## Repository layout

```
console/            hexactra Console: NestJS API, React web app (PWA), CLI/TUI, Android TWA shell, TypeScript SDK
                    (an EnterpriseAppBase starter app; its own README and AGENTS.md apply inside it)
crates/             hexactra Fabric (Rust)
apps/
  chrome-extension/ MV3 extension: the in-browser driver, and the standalone side-panel assistant
  dashboard/        early standalone HITL inbox (the console's Inbox is the main one)
packages/           @hexactra/sdk (TypeScript SDK), @hexactra/contracts (OpenAPI and MCP contracts)
api/                openapi.yaml and JSON schemas (CI checks they parse)
deploy/             systemd units, container images and Compose for hosts
docs/               guides, runbooks and the brand (docs/brand/)
release/            built release artifacts
scripts/            install, build, release and brand scripts
tests/              end-to-end tests
```

<details>
<summary>The Rust crates</summary>

| Crate | Role |
|---|---|
| `hexactra-control` | Control plane: `hexactra-control serve`, the `/v1` API with durable state |
| `hexactra-agent` | Host agent: keeps a Chromium per profile, long-polls the control plane |
| `hexactra-native-host` | Chrome Native Messaging host: relays the extension to the agent |
| `hexactra-cli` | The `hexactra-fabric` CLI |
| `hexactra-mcp` | MCP server (stdio) exposing the fabric's browsers as tools |
| `hexactra-client` | HTTP client for the `/v1` API |
| `hexactra-core` | Core types and traits |
| `hexactra-credential-resolver`, `hexactra-notification-delivery` | Secret resolution; notification delivery |
| `hexactra-provider-sdk`, `hexactra-provider-tests`, `hexactra-demo-provider` | Provider SDK, conformance tests and a demo provider |
| `hexactra-desktop-input` | Desktop input driver |
| `hexactra-telemetry`, `hexactra-otel` | Tracing; OpenTelemetry setup and trace-context propagation |
| `hexactra-aef-connector`, `hexactra-benchmark` | Optional Agent Experience Framework connector and its benchmarks |
| `hexactra-worker` | Earlier session-worker scaffolding (not on the remote-control path) |

</details>

## Development

Prerequisites: Rust (stable), Node.js 22+ with pnpm for the workspace, Node 24 and Docker for the console.

```bash
# Rust
cargo fmt --all --check
cargo clippy --workspace --all-targets
cargo test --workspace --all-targets

# TypeScript workspace (SDK, contracts, extension, dashboard)
pnpm install --frozen-lockfile && pnpm build
pnpm --filter @hexactra/sdk --filter @hexactra/chrome-extension test
python3 scripts/ci/validate-contracts.py

# Console (Node 24)
cd console && npm ci && npm run platform:check && npm run build:packages && npm run typecheck && npm test && npm run build
```

CI runs all of the above (`.github/workflows/ci.yml`, `console.yml`), plus the Android build (`console-android.yml`).

Work is tracked in GitHub issues (epics `[EPIC Exx]` with child tasks). Contributor and agent rules: [AGENTS.md](AGENTS.md).

## Security

The agent works with its owner's full powers on the owner's own machines ([VISION.MD §27](VISION.MD)), so the controls are the owner's: Stop, takeover, a durable record of every step, and per-task opt-ins (allowed sites, confirmation before purchases). Hosted assistants (ChatGPT, Claude) connect with OAuth and get only the scopes the owner ticks; on the public internet the console rate limits `/api/mcp`, has one switch that cuts every external app off, asks the owner to approve an app's sensitive browser actions (secrets, password and payment forms, sensitive sites, the desktop, network-reaching JavaScript) where they are signed in, never hands a token to a model, and keeps an audit trail of every app's tool calls. How to expose only what must be public: [console/docs/runbooks/public-exposure.md](console/docs/runbooks/public-exposure.md); the threat model: [console/docs/security-hosted-clients.md](console/docs/security-hosted-clients.md). The fabric's own security: [docs/security.md](docs/security.md).

**Secrets.** A stored secret is fetched and typed by the fabric. It never enters a model's context, a step, a log, a span, a screenshot or an export. It is released only for the exact site open in the browser at the moment of typing, and a card needs your approval per merchant with an amount limit. An unreachable secrets provider makes the agent ask you; it never fails a run on its own. Threat model: [console/docs/security-secrets.md](console/docs/security-secrets.md).

## Documentation

| Topic | Read |
|---|---|
| Product vision and architecture | [VISION.MD](VISION.MD) |
| Console: features, layout, run it locally | [console/README.md](console/README.md) |
| Chat, tasks and runs: the runner, the run plan, the run page, export | [console/docs/chat.md](console/docs/chat.md), [console/docs/runner.md](console/docs/runner.md), [console/docs/runs.md](console/docs/runs.md) |
| Connections, deliveries and files | [console/docs/connections.md](console/docs/connections.md), [console/docs/microsoft-entra.md](console/docs/microsoft-entra.md), [console/docs/deliveries.md](console/docs/deliveries.md), [console/docs/files.md](console/docs/files.md) |
| Knowledge Graph, memories and approvals | [console/docs/knowledge-graph.md](console/docs/knowledge-graph.md), [console/docs/memories.md](console/docs/memories.md), [console/docs/approvals.md](console/docs/approvals.md) |
| Usage, cost and benchmarks | [console/docs/usage.md](console/docs/usage.md), [console/docs/benchmark.md](console/docs/benchmark.md) |
| Console operations, capacity, VPS stack, Android app | [console/docs/runbooks/](console/docs/runbooks/) |
| MCP and agent-framework recipes | [console/docs/mcp.md](console/docs/mcp.md), [console/docs/agent-frameworks.md](console/docs/agent-frameworks.md) |
| Hosted AI apps on the public internet: exposure runbook, threat model | [console/docs/runbooks/public-exposure.md](console/docs/runbooks/public-exposure.md), [console/docs/security-hosted-clients.md](console/docs/security-hosted-clients.md) |
| Saved logins, identity details and cards the agent uses but never sees (epic E37): the chapter, the threat model, what a node holds | [console/docs/secrets.md](console/docs/secrets.md), [console/docs/security-secrets.md](console/docs/security-secrets.md), [docs/nodes.md](docs/nodes.md#what-a-node-holds-of-a-secret) |
| Fabric: install, operations, API, security, recovery | [docs/installation.md](docs/installation.md), [docs/operations.md](docs/operations.md), [docs/api.md](docs/api.md), [docs/security.md](docs/security.md), [docs/recovery.md](docs/recovery.md) |
| Fleet orchestration | [docs/fleet-orchestration.md](docs/fleet-orchestration.md) |
| Deploying hosts (systemd, containers) | [deploy/README.md](deploy/README.md), [docs/container-host.md](docs/container-host.md) |
| Releases | [docs/release-checklist.md](docs/release-checklist.md) |
| Brand: logo, colors, type, icons | [docs/brand/README.md](docs/brand/README.md) |

## Brand

<img src="docs/brand/hexactra-app-icon-512.png" alt="hexactra app icon" width="96" align="left">

The **Trace** mark is one continuous line that starts at a single point and traces a hexagon: the path a person's hand takes. The wordmark is always lowercase **hexactra**. Logos, PNG exports, the color tokens (primary `#4B4BE8`, accent `#FF6B4A`) and usage rules are in [docs/brand/](docs/brand/README.md).

<br clear="left">
