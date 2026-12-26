# Hexactra Console

Hexactra acts as you. Watch, take over, answer and set up from the control room.

**Hexactra acts as you.** It uses your browser, your accounts, your files and your phone ([phone calls](docs/phone-calls.md), epic E64 [#1503](https://github.com/marinoscar/hexactra/issues/1503), not yet proven on a real call), the way you would, under your control, from any AI assistant. Hand it a goal from ChatGPT, Claude or any MCP client, or from here.

**The console is the control room.** Whichever way a job started, from an AI assistant over MCP, a chat, a saved task or a schedule, this is where you **watch** it (the live view, the plan, the masked trace), **take over** the browser when you want it yourself, **answer** what the agent is waiting for in the Inbox, and **set up** what it may use: accounts and tools, secrets, nodes, policies and the AI apps you connected.

[![CI](https://github.com/marinoscar/hexactra/actions/workflows/console.yml/badge.svg)](https://github.com/marinoscar/hexactra/actions/workflows/console.yml)

This app was started from the platform starter. The platform (sign-in, users and organizations, settings, the job queue, the admin Doctor, the CLI, the Compose and nginx stack) comes from the published `@marinoscar/platform-*` packages. This repository holds only what is yours: the composition (`apps/api/src/platform/`, `apps/web/src/App.tsx`, `apps/cli/src/app.ts`), your domain code, and your appearance.

**Never edit platform code here.** There is none to edit: it lives in `node_modules`. When the platform lacks a seam you need, ask for it upstream with a [seam request](https://github.com/marinoscar/EnterpriseAppBase/issues/new?template=seam_request.yml); see [Changing the platform](#changing-the-platform).

## What the console adds

The console drives the **Hexactra Fabric**: the Rust control plane and its browser hosts (`../crates`, `../docs/remote-control-api.md`). Every capability is a REST operation, and lives on the web, CLI, TUI and MCP surfaces unless [packages/shared/capabilities.json](packages/shared/capabilities.json) says why not. That file is the parity registry: each surface's tests fail when a capability it names is missing there, or when a REST operation, command or MCP tool belongs to no capability.

| Capability | Web | API | CLI / TUI | Permission |
|---|---|---|---|---|
| Fabric connection (URL and `hxs_` service token, stored encrypted; Doctor checks `fabric.*`) | Administration → Browser fabric | `GET/PUT/DELETE /api/fabric/connection`, `POST …/test` | `hexactra fabric show\|set URL --token-stdin\|test\|clear --yes` | `fabric_config:read` / `:write` |
| Scheduled next on Runs (the next firings; the Overview page was removed, [Where the Overview went](#where-the-overview-went)) | `/runs` | `GET /api/home/summary` | none: the CLI and TUI list each part on their own | any signed-in user; each block needs its own (`runs:read`, `tasks:read`, `fleet:read`) |
| Tasks: saved goals with a profile, an agent policy (budgets and models), optional allowed sites, opt-in confirm-before-purchase ([Create a task](#create-a-task), [A task's page](#a-tasks-page)) | `/tasks`, `/tasks/new`, `/tasks/:id`, `/tasks/:id/edit` | `/api/tasks` | `hexactra tasks list\|create\|update\|run [--watch]\|pause\|resume\|delete` | `tasks:read` / `tasks:write` |
| Agent policies: named, versioned bundles of model tiers, budgets (any of them unlimited), stall detection and context settings; four built-ins, a default per user, one per task, schedule or run ([Agent policies](#agent-policies)) | Settings → How the agent runs → Agent policies; Administration → Limits | `/api/agent-policies` | `hexactra policies`; MCP `policies_*` and `policy_*` tools; SDK `hx.policies` | `agent_policies:read` / `:write` |
| Runs: the AI goal runner (`browser.goal.run` job): steps, handoffs, Stop (the agent stops before its next action, within about two seconds: [docs/runs.md](docs/runs.md#stop-e381)), Pause and Resume (a held run keeps its browser and its budget: [docs/runs.md](docs/runs.md#pause-and-resume-e382)), crash safety (a restart continues the run and never repeats a step you confirmed: [docs/runs.md](docs/runs.md#crash-safety-e383)) and one OpenTelemetry trace per job ([operations runbook](docs/runbooks/operations.md#find-a-runs-trace-and-read-it)); the list is paged, filtered and searched on the server, with counts per status; finished runs can be deleted, one, many or everything a filter matches; every run keeps a masked trace (steps, questions and answers, guidance, key-moment screenshots) and exports as a JSON trace or a PDF report ([docs/runs.md](docs/runs.md#the-run-trace-epic-536)); a run can also keep an opt-in, unmasked video recording, owner-only, deleted after an admin-set period (30 days by default, or kept indefinitely) ([docs/recordings.md](docs/recordings.md)) | `/runs`, `/runs/:id` | `/api/runs`, `GET /api/runs/counts`, `POST /api/tasks/:id/runs`, `POST /api/runs/:id/cancel`, `POST /api/runs/:id/pause`, `POST /api/runs/:id/resume`, `DELETE /api/runs/:id`, `POST /api/runs/delete`, `GET /api/runs/:id/steps/:seq/screenshot`, `GET /api/runs/:id/export` | `hexactra runs list\|start\|show\|watch\|cancel\|pause\|resume\|delete [--older-than DAYS]\|export <id> [--pdf]` | `runs:read` / `runs:write` / `runs:delete` |
| Chats: say what you want done; the AI replies, asks one clarifying question, or starts a browser run whose result lands in the thread, and passes what you add to a working run (a `chat.turn` job, AI feature `chat_orchestrator`; runs carry the trigger `chat`). Rename, archive, delete; machine, profile, policy, allowed sites and purchase confirmation per chat ([Chat](#chat)) | `/chat`, `/chat/new`, `/chat/:id` | `/api/chats`, `POST /api/chats/:id/messages`, `GET /api/chats/:id/stream`, `POST /api/chats/:id/task-draft`, `POST /api/chats/:id/task-link` | none: a chat is a web surface | `chat:read` / `chat:write` |
| Task builder: an AI that interviews you about a task (outcome, sites and accounts, what changes each run, what to keep, guardrails, schedule, policy), suggests defaults, keeps "Task so far" beside the thread and drafts the whole task, schedules included, for you to review and save in the task form; it never runs or saves anything itself (a `task_builder.turn` job, AI feature `task_builder`) ([docs/task-builder.md](docs/task-builder.md)) | **Build with AI** on `/tasks` and `/tasks/new`; `/tasks/builder/:id` | `/api/task-builder` | none: the CLI creates a task from flags with `hexactra tasks create` | `tasks:write` |
| Memories: facts you let the agent use (people, accounts, preferences); never a password, code or full card or account number; a changed value supersedes the old one; export as a `hexactra.memories` file ([docs/memories.md](docs/memories.md)) | Settings → What the agent knows → Memories (`/settings/memories`) | `/api/memories`, `GET /api/memories/export` | `hexactra memories list\|show\|add\|rm\|export`; no MCP tool | `memories:read` / `memories:write` |
| Skills: how you want the agent to do a kind of job, in your words (a name, when to use it, the text, optional sites); a run or chat whose job fits is shown the name and the agent reads it with `skill_read`; guidance only, it never grants a site, a payment, a recipient or a secret; Fill from a SKILL.md file in the browser ([docs/skills.md](docs/skills.md), [threat model](docs/security-skills.md)) | Settings → What the agent knows → Skills (`/settings/skills`); Administration → Skills for everyone | `/api/skills` | `hexactra skills list\|show\|add\|edit\|enable\|disable\|archive\|delete`; no MCP tool | `skills:read` / `skills:write` |
| Run recordings: an opt-in, unmasked video of a run's tab, played and deleted on the run page; an administrator's retention (30 days by default, or indefinitely), enforced nightly ([docs/recordings.md](docs/recordings.md)) | Task form → Record video; New run → Record video; the run page's Recording card; Administration → Retention → Run recordings | `GET /api/runs/{id}/recording`, `POST /api/runs/{id}/recording/link`, `DELETE /api/runs/{id}/recording`; the `recordings` namespace of `/api/system-settings` | — | `runs:read` / `runs:delete` (owner only); `system_settings:read` / `:write` for the retention |
| Knowledge Graph (epic E46, **experimental, off at every level**): a saved task can learn its steps from your own runs and replay them without the model; the AI repairs what no longer matches, a change that adds or changes a send, a payment, a recipient, a site, an account or a saved login waits for you, signed in; a failure never fails a run, every replayed step goes through the same tool wrapper and gates, and the graph grants nothing. With **Use in chats and one-off runs** on (off by default), chats and one-off runs are offered matched procedures; **site facts** are short notes about a site that runs read as data, active only once you typed or approved them ([docs/knowledge-graph.md](docs/knowledge-graph.md), threat model [docs/security-kgraph.md](docs/security-kgraph.md)) | `/kgraph` (Procedures, Map, Sites, Reviews, History), `/kgraph/procedures/:id`, the task page's Knowledge Graph control, the run page's panel; Settings → Knowledge Graph; Administration → Knowledge Graph for everyone | `/api/kgraph/*`, `GET\|PUT /api/tasks/{id}/kgraph`, `GET\|PUT /api/admin/kgraph/settings` | `hexactra kgraph status\|list\|show\|versions\|restore\|forget\|on\|off\|everyday\|sites\|facts`; MCP `procedures_list`, `procedure_get`, `procedure_run`, `site_facts_list`, `site_fact_propose` while it is on | `kgraph:read` / `kgraph:write` / `kgraph:admin` |
| Run history: each user's retention rule (keep N days, the newest N per task), enforced nightly; a deployment limit for administrators ([Run history and retention](#run-history-and-retention)) | Settings → Cost and history → Run history; Administration → Retention → Run history limit | `GET /api/runs/retention`, `GET /api/runs/retention/preview`, `POST /api/runs/retention/apply`; the `runs` namespace of `/api/user-settings` and `/api/system-settings` | — | `runs:delete`; `system_settings:read` / `:write` for the limit |
| Saved approvals: steps the owner told the agent not to ask about again, matched by the server on the page's site, the commitment and the exact button label; limits can be tightened, never loosened, and Pause all turns them off. Made only by ticking "Don't ask again" on a request ([docs/approvals.md](docs/approvals.md)) | Settings → Saved approvals (`/settings/approvals`) | `GET /api/approval-rules`, `GET\|PATCH\|DELETE /api/approval-rules/:id`, `PUT /api/approval-rules/paused` | none (web only; no command creates a rule) | `approvals:read` / `approvals:write` |
| Connections (epic E39): your Google and Microsoft accounts, several per provider, each with a name you choose and its own switches for Mail, Calendar and Documents (read, or read and write). Tokens are encrypted, refreshed in the background and never leave the server; a connection that stops working says so and tells you once; what you switch on is available to every task and chat (pause an account or switch a capability off to keep the agent away from it), each send or change still asks, and the account is always explicit. The administrator registers the Google and Microsoft apps (bring your own app); both are real adapters behind one provider-neutral interface, and any **MCP server** can be added as a connection (https only, every tool off until you switch it on, a changed tool switched off again for review). The agent uses a connection only in a task or chat that lists it, reads freely and asks before it sends or changes anything, and prefers an account over the browser when the account can do the job (tool families, epic E41). Tested against fakes; no real account yet ([docs/acceptance-connections.md](docs/acceptance-connections.md)). [docs/connections.md](docs/connections.md), threat model [docs/security-connections.md](docs/security-connections.md) | Settings → What the agent can use → Accounts and tools (`/settings/connections`); Administration → Setup → Google and Microsoft apps | `GET /api/connections`, `GET /api/connections/{id}`, `GET /api/connections/providers`, `POST /api/connections/authorize`, `GET /api/connections/callback/{provider}`, `PATCH /api/connections/{id}`, `POST /api/connections/{id}/pause\|resume\|test`, `DELETE /api/connections/{id}`, `GET /api/connections/admin/apps`, `PUT\|DELETE /api/connections/admin/apps/{provider}`, `GET\|POST /api/connections/mcp…`, `GET\|PUT /api/connections/admin/mcp`, `GET /api/connections/{id}/files\|activity`, `POST …/picker` | `hexactra connections list\|test\|tools\|pause\|resume\|rm`; **no MCP tool** | `connections:read` / `connections:write`; `system_settings:read` / `:write` for the apps |
| Web search (epic E50): the agent searches the public web through a provider the administrator chose (Brave Search by default; Tavily, Exa, a self-hosted SearXNG, OpenAI web search) and reads public pages as text from the server (`web_fetch`), in every run and chat while it is set up and switched on; keys per user, organization or deployment (write-only, optionally in your Vault); limits per run and per day; an estimated cost per search; Test with a staged report and a remedy for every code ([docs/web-search.md](docs/web-search.md), [threat model](docs/security-web-search.md)). Tested against fakes only | Settings → Accounts and tools, Web search; Administration → Web search | `/api/web-search/*`, `/api/service-credentials/*` | `hexactra search status\|providers\|test\|query\|on\|off\|keys\|key\|admin` | `web_search:read` / `web_search:write`; own keys `connections:write`; `system_settings:read` / `:write` for the deployment |
| Deliveries after a run (epic E39): a task sends its result where you said when a run ends: an email with the masked PDF report, a signed webhook, a spreadsheet row, files in a folder. Recipients and destinations are fixed when you set it up; a run cannot add one; each is sent once and a failure never changes the run ([docs/deliveries.md](docs/deliveries.md)) | The task form's **Where the result goes**; the run page's Deliveries block | `GET\|POST\|PATCH\|DELETE /api/tasks/{id}/deliveries`, `POST …/{deliveryId}/test`, `GET /api/runs/{id}/deliveries`, `POST …/retry`, `GET\|POST /api/delivery-recipients`, `GET /api/reports/{token}` | `hexactra tasks deliveries list\|test`, `hexactra runs deliveries [--retry]`; **no MCP tool** | `runs:read` / `runs:write` |
| Email triggers (epic E39): a task starts when a matching email arrives, from a sender you named, after the provider's own sender check; one run per message, with caps ([docs/connections.md](docs/connections.md#start-a-task-from-an-email-e398)) | A task's **When an email arrives** | `GET\|POST /api/tasks/{id}/mail-triggers`, `PATCH\|DELETE /api/mail-triggers/{id}`, `POST …/test`, `GET …/events` | `hexactra tasks triggers list`; **no MCP tool** | `runs:read` / `runs:write` |
| Secrets (epic E37): saved logins and their authenticator codes, identity details and payment cards the agent **uses but never sees**. The fabric fetches a value from the owner's provider for the page's exact origin and types it; the model sees names and labels only. Two providers: the owner's **Vault**, connected with OAuth (the console holds only an encrypted refresh token, rotated on use, and hands the fabric a short-lived access token), or the **built-in store** (switched on in Administration → Saved logins for everyone, logins only, ciphertext under `SECRETS_STORE_KEY`, which the installer generates). Off by default at every level: the deployment, the owner, each task, chat and AI app; a card needs the owner's approval per merchant with an amount limit; a provider that cannot answer makes the agent ask. The sign-in card itself offers **Save this sign-in for *site*** (unticked; E37.16): ticked, the login is saved as soon as the sign-in works, with no second card; a sign-in answered where the box is not shown can still be offered on a card (**Save**, **Not now**, **Never for this site**). The fabric, not the console, sends the typed password to the owner's provider (their Vault or the built-in store), within ten minutes. [docs/secrets.md](docs/secrets.md), threat model [docs/security-secrets.md](docs/security-secrets.md) | Settings → What the agent can use → Saved logins (`/settings/secrets`): the provider card, the switches, what the agent can reach, the Activity of what it used, the "Save this login?" card's never-list; `/secrets` (built-in store: My saved logins); Administration → Saved logins for everyone | `GET /api/secrets/status`, `PUT /api/secrets/vault/client`, `POST /api/secrets/vault/connect`, `GET /api/secrets/vault/callback`, `POST /api/secrets/vault/disconnect`, `GET\|PUT\|DELETE /api/secrets/vault/default-client`, `GET /api/secrets/activity`, `GET /api/secrets/reach`, `GET /api/secrets/identity`, `GET /api/secrets/store/status`, `GET /api/secrets/store/state`, `POST /api/admin/secrets-store/rewrap`, `GET /api/secrets/admin/summary` | none: no command and **no MCP tool reads or manages a secret** | `secrets:read` / `secrets:write` (`secrets:delete` for the built-in store) |
| Inbox: what agents wait for (CAPTCHA, code, sign-in, confirmation); answers resume the run. History: what was asked and how it ended, kept 7 days by default, and the default wait for an answer, both set by an administrator ([runbook](docs/runbooks/request-history-retention.md)) | `/inbox` | `GET /api/inbox`, `POST /api/inbox/:runId/respond` | `hexactra inbox list\|answer RUN --done\|--value\|--choice\|--secret-stdin\|--decline`; TUI **Agent ▸ Inbox** | `runs:read` / `runs:write` |
| Questions: an agent asks its user a typed question (text, choice, multi-choice, number, confirm, none, takeover; a secret only in a browser session) and waits for the typed answer; the person answers on any channel, the first answer wins ([docs/questions.md](docs/questions.md)) | `/inbox`, `/inbox/q/:id` | `/api/questions`, `POST /api/questions/:id/answer\|cancel\|answer-by-token` | `hexactra questions ask\|list\|show\|answer`; TUI **Agent ▸ Inbox** | `runs:read` / `runs:write` |
| Live run view: steps over SSE, live screenshot, take over | `/runs/:id` | `GET /api/runs/:id/stream\|screenshot\|viewer` | `hexactra runs watch`; TUI **Agent ▸ Runs** | `runs:read` |
| External agents: a browser session through the console, recorded as a run (trigger `external`); the user sees each step, can stop it, and answers its handoffs | `/runs` | `POST /api/browser/sessions`, `…/:runId/actions\|handoffs\|artifacts/:id`, `DELETE …/:runId` | via MCP | `runs:read` / `runs:write` |
| MCP server for agent frameworks: delegate goals or drive browsers, with every call going through the REST API as the user ([docs/mcp.md](docs/mcp.md)) | — | `POST /api/mcp` (Streamable HTTP) | `hexactra mcp serve` (stdio) | the tools' routes |
| Fleet: hosts, enrollment, drain, revoke, profiles | `/fleet` | `/api/fleet/…` | `hexactra fleet hosts\|enroll\|drain\|undrain\|revoke\|commands`, `hexactra fleet profile create\|delete\|restart\|close`; TUI **Agent ▸ Fleet** | `fleet:read` / `fleet:write` |
| Remote desktop of a host: a viewer session bound to the host, the person and the organization; every connect re-checks the permission (docs/nodes.md) | `/fleet/hosts/:id/desktop` (Fleet → Open desktop) | `POST/DELETE /api/fleet/hosts/{id}/viewer-session` | `hexactra fleet desktop <host>`; TUI **Agent ▸ Fleet** key `o` | `fleet:desktop` |
| Take over a host's desktop: the agent's next steps wait until you release it; keyboard and mouse pass only while you hold the lease | Desktop page **Take over** / **Release** | `/api/fleet/hosts/{id}/takeover` (GET, POST, renew, DELETE) | `hexactra fleet takeover\|release <host>` | `fleet:desktop` |
| Google sign-in status of each profile (`signed_in` with the full email, `signed_out`, `expired`, `unknown`), a "needs sign-in" count per host, a **Needs sign-in** filter, and the count on Home ([docs/nodes.md, "Sign-in status"](../docs/nodes.md#sign-in-status), epic #926) | `/fleet` | `GET /api/fleet/hosts` (`profiles[].signin`, `accounts`, `checkedAt`) | `hexactra fleet hosts` marks a profile that needs sign-in; `hexactra agent doctor` on the node prints each profile's status | `fleet:read` |
| One-click guided Google sign-in: the console takes over the desktop, opens the profile at Google's sign-in, notices the sign-in, closes Chrome so the profile is saved, and gives the desktop back; **Fix sign-ins** steps through every profile that needs it | Fleet **Sign in** / **Fix sign-ins** → `/fleet/hosts/:id/desktop?signin=<id>`, `/fleet/signin-queue` | `POST /api/fleet/hosts/{id}/profiles/{name}/signin`, `GET /api/fleet/signin-sessions/{id}`, `POST /api/fleet/signin-sessions/{id}/cancel` | none: the person signs in on the node's desktop, which only the console shows | `fleet:desktop` |
| Alerts: a browser host offline (or the fabric unreachable), a browser profile signed out of Google, a schedule failing 3+ runs in a row, a user's runs over their token, cost or budget limits, a user's runs stalling, one expensive run ([Watching a run's spend](#watching-a-runs-spend)); incidents fire, notify the holders of `alerts:read` (and `alerts.alert.*` webhooks) and resolve on their own | Administration → Alerts | `/api/admin/alerts/…` (the platform slice) | — | `alerts:read` / `alerts:write` |

**Connect ChatGPT and Claude with OAuth.** A hosted AI app (ChatGPT, Claude on the web, desktop and mobile, Claude Code) connects to `https://<console>/api/mcp` without a token to copy: it finds the console's sign-in from the first `401`, sends you to the console's consent page, and gets a short-lived token limited to the scopes you tick (delegating goals, tasks and the Inbox by default; driving a browser, running JavaScript, controlling the desktop and changing agent policies only when you allow them). The OAuth server is the platform's and ships off: an administrator switches it on and allows the client hosts in Administration → **OAuth clients**, and each user sees, limits and disconnects their apps in Settings → **AI apps**. Agent frameworks keep using personal access tokens, unchanged. How to enable and use it: [Use Hexactra from ChatGPT, Claude and other assistants](#use-hexactra-from-chatgpt-claude-and-other-assistants); the scope table: [docs/mcp.md](docs/mcp.md#sign-in-with-oauth-chatgpt-claude). Safe on the public internet (rate limits, a kill switch, approval of sensitive browser actions, an audit trail): [docs/runbooks/public-exposure.md](docs/runbooks/public-exposure.md) and [docs/security-hosted-clients.md](docs/security-hosted-clients.md).

**In-chat run card.** In AI apps that render [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) (Claude on the web, desktop and mobile, and ChatGPT), a run started or followed over MCP appears in the chat as a live card. The card shows the browser's latest screenshot, what the agent is doing, its budget, **Stop**, and **Open in Hexactra**. It updates itself through the AI app, never by contacting the console directly. It is one self-contained HTML file (`apps/mcp-ui`, under 300 KB) served as the resource `ui://hexactra/run-card`. Two more cards answer an agent's question with one tap (`ui://hexactra/question-card`: choices, numbers, text and low-risk confirmations; codes, passwords and risky approvals still open Hexactra) and list your tasks with Run and Pause (`ui://hexactra/tasks-card`). Clients without MCP Apps get the same text results as before. Details: [docs/mcp-apps.md](docs/mcp-apps.md).

![The live run card in the MCP Apps reference host (ext-apps basic-host), against a local console](docs/images/mcp-run-card.png)

Run it all on a VPS (console, fabric and an optional browser host in one stack): [docs/runbooks/vps-stack.md](docs/runbooks/vps-stack.md). Run the browsers on **nodes** at home, which keep a residential IP and connect outbound over HTTPS: [../docs/nodes.md](../docs/nodes.md).

**Deleting runs** ([docs/runs.md](docs/runs.md#deleting-runs)):
- `DELETE /api/runs/:id` deletes one run; `POST /api/runs/delete` deletes a list of ids (up to 500) or every finished run that matches a filter. All three need `runs:delete` (contributors and organization admins), which is separate from `runs:write`.
- Deletion is permanent and covers the run, its steps, its questions and its stored screenshots.
- Live runs are never deleted: a run that is queued, running or waiting for a person must be cancelled first.
- A filter that matches more than 500 finished runs is deleted by a queue job (`browser.runs.delete`); the request answers `202` with the job id.
- Deleting runs also removes their cost and stop-reason history from task spend and from alert counts. The AI usage report keeps its own records and is not affected.

**The goal runner**:
- It uses the AI slice: feature `browser_agent`, a model with `tools`. Configure a provider at Administration → AI.
- The model never sees secrets: codes and passwords the owner types come from handoffs, and saved logins, identity details and cards come from the owner's provider; the fabric types them into the page (`type_secret`, `type_from_provider`) and the console never holds a handoff value ([docs/secrets.md](docs/secrets.md), [docs/security-secrets.md](docs/security-secrets.md)).
- Steps store redacted arguments only.
- It works like a person at the computer, with your full powers (VISION §27, epic #366):
  - every model round starts with a screenshot of the page, with the interactive elements numbered;
  - it acts by selector, by mark or by position, with trusted mouse and keyboard;
  - it runs JavaScript in the page;
  - it uses the node's desktop for native dialogs and file pickers.
  A model without vision keeps working from the page's text and elements.
- A run's limits come from its [agent policy](#agent-policies) (the built-in Balanced by default: 60 actions, 20 active minutes). No confirmation before purchases. Two limits are opt-in per task: an allowed-sites list, and "Ask me before purchases".
- Every model call is priced from the admin's `agentPricing` table (USD per million tokens, [Model prices](docs/runbooks/operations.md#model-prices)): a run shows its model calls, tokens and cost (a lower bound, "at least", while a model has no price) and a task its spend over 30 days.

The CLI's commands use the login from `hexactra login`, or `HEXACTRA_SERVER_URL` and `HEXACTRA_TOKEN`. Install it with one `curl | bash` line; the terminal UI groups its screens into Agent, Worker, Server, Developer and Account; the guide, with screenshots, is [apps/cli/README.md](apps/cli/README.md).

## Use Hexactra from ChatGPT, Claude and other assistants

Add your console's URL to ChatGPT or Claude (web, desktop, phone) or Claude Code. The assistant signs in on **your** console, you choose what it may do, and from then on you can say "book me a table for Friday" and watch the browser work inside the chat, answer its questions there and stop it at any time. Nobody copies a token. Agent frameworks (Hermes Agent, OpenClaw, Pi) keep using personal access tokens.

**What you get**
- **Delegate by default.** The default consent lets the assistant hand goals to your Hexactra agent, follow runs, manage tasks and schedules, and relay the agent's questions. It is not offered a single browser tool.
- **Drive by opt-in.** Controlling a browser step by step, running JavaScript, controlling the desktop and changing agent policies are separate boxes on the consent page. If the assistant needs one later it asks again (a step-up).
- **Visible and revocable.** Every run says **Started by** the app; **Settings → AI apps** pauses, limits or disconnects it; an administrator can cut every external app off with one switch.
- **In the chat.** Apps that render MCP Apps show a live run card (screenshot, activity, budget, **Stop**), a question card and a tasks card.

![The live run card in a chat: the browser's latest screenshot, what the agent is doing, its budget, Stop and a link to the console](docs/images/mcp-run-card.png)

### Enable it (deployment owner or administrator)

Once per deployment, in this order. Each step links to its reference.

1. **Give the console a public HTTPS address and set `APP_URL` to it exactly** (scheme and host, no path, no trailing slash) in `infra/compose/.env`, then restart the API. ChatGPT and Claude call from their vendors' servers, and the OAuth issuer and every token's resource derive from `APP_URL`. The three supported shapes (the VPS stack, a home console behind a tunnel, only the MCP and OAuth paths public) are in [docs/runbooks/public-exposure.md](docs/runbooks/public-exposure.md). Claude Code is the exception: it runs on your computer, so an address your computer reaches is enough.
2. **Let the sign-in paths through.** The stack's nginx already serves the discovery documents `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource/api/mcp` at the site root (`infra/nginx/app.d/locations/oauth-server.conf`) and gives `/api/mcp` a 300 s timeout (`locations/mcp.conf`). Anything you put in front (a tunnel, a proxy, a WAF) must pass `/api/mcp`, `/api/oauth/*` and `/.well-known/oauth-*` with no login page, bot challenge or cache, and you must be able to open `/oauth/consent` and the login from wherever you use the assistant ([runbook, section 1](docs/runbooks/public-exposure.md#1-what-must-be-public-and-what-need-not-be)). On the VPS stack, run `hexactra deploy update` once after upgrading to 1.45.0 or later, so the host proxy also allows 300 s.
3. **Turn on sign-in for AI apps.** Administration → Access → **OAuth clients** (`/admin/settings/oauth-clients`): switch on **Let other apps connect with OAuth** and check that **Issuer URL** is your `APP_URL`. It ships off.
4. **Allow the hosts the apps sign in from.** On the same page, under **Allowed client hosts**, allow the suggestions (**Suggested by this app** → **Allow this host**): `claude.ai` for Claude (web, desktop, phone) and Claude Code, `chatgpt.com` for ChatGPT, and only the ones you use. Leave **Allow apps from any host** off. **Allow apps that run on the person's own computer** is needed only when **Accept client metadata documents** is off and Claude Code registers itself. Which host each client uses: [docs/hosted-clients.md, Before you start](docs/hosted-clients.md#before-you-start).
5. **Several API replicas? Share the rate limits.** By default each API process counts the limits in its own memory. With more than one replica set `MCP_RATE_LIMIT_STORE=postgres` in `infra/compose/.env`, run `npm run prisma:migrate` (table `rate_limit_windows`) and restart the API ([runbook, section 4](docs/runbooks/public-exposure.md#4-the-limits-that-apply)). Leave `TRUST_PROXY` empty (the default trusts the stack's nginx and other private addresses), so the per-address limits count each caller apart; `false` makes every caller share nginx's bucket (same section).
6. **Review the guardrails.** Administration → Limits → **AI app limits** (`/admin/settings/ai-app-limits`): the **Kill switches** (every app signed in with OAuth, or personal access tokens over MCP), the rate limits, the per-app ceilings, and **Sensitive sites** (`mcp.sensitiveHosts`, empty by default: add your banks and payment providers, so an app driving the browser waits for the owner's approval there). Details: [docs/mcp.md, On the public internet](docs/mcp.md#on-the-public-internet-limits-kill-switch-approvals-audit).
7. **Upgrade the fabric and the extension with the console.** Allowed sites (a task's, a chat's, or an app's) are enforced by the browser itself only with a fabric (control plane and host agent) and a Chrome extension from the same release as console 1.51.0 or later. Older ones ignore the list, and only the console's check of each navigation the agent asks for applies ([docs/remote-control-api.md, Allowed sites](../docs/remote-control-api.md#allowed-sites)).
8. **Verify it works.**
   - Administration → **Doctor**: `oauth.public_url`, `oauth.well_known`, `mcp.endpoint`, `mcp.public_reachability`, `mcp.exposure` and `mcp.trust_proxy` pass.
   - From outside your network:

     ```bash
     curl -s https://<console>/.well-known/oauth-protected-resource/api/mcp   # JSON naming your console as the authorization server
     curl -s https://<console>/.well-known/oauth-authorization-server         # JSON listing the endpoints
     curl -si -X POST https://<console>/api/mcp -H 'content-type: application/json' -H 'accept: application/json' -d '{}'
     # 401, with WWW-Authenticate: Bearer resource_metadata="https://<console>/.well-known/oauth-protected-resource/api/mcp"
     ```

     HTML or a `404` from a well-known path means a proxy, tunnel or WAF answers instead of the console ([troubleshooting](docs/hosted-clients.md#troubleshooting)).
   - Settings → **AI apps** → **Connect an AI app** (or `hexactra apps check`): every preflight line passes.

### Use it (everyone with an account)

1. **Add the connector.** Settings → **AI apps** → **Connect an AI app** gives the URL to copy, `https://<console>/api/mcp`, and the steps for your assistant. In short: Claude, Customize → Connectors → Add custom connector; ChatGPT, a custom MCP server in developer mode; Claude Code, `claude mcp add --transport http hexactra https://<console>/api/mcp`. The full recipe per client: [docs/hosted-clients.md, Steps per client](docs/hosted-clients.md#steps-per-client).
2. **Sign in and consent on your console.** The page names the app and the host it signs in from. The five default boxes let it give goals to your agent, follow runs, manage tasks and schedules, and relay the agent's questions. Tick **Control a browser on your machines directly** only if you want it to click and type itself; JavaScript, the desktop and agent policies are separate high-risk boxes. You can leave them all unticked: when the app needs one later, it asks again (a step-up). [Which boxes to tick](docs/hosted-clients.md#the-consent-page-which-boxes-to-tick).
3. **Ask.** For example:
   - "Use Hexactra to find the opening hours of the public library in my town." The app hands the goal to your agent; the run card shows the browser working, with **Stop**.
   - "How is my Hexactra run doing?" It follows the run (`run_wait`) and reports progress.
   - "Does my agent need anything from me?" It lists the agent's questions and passes on your answer. Codes, passwords and high-risk confirmations are never answered in the chat: the app gives you a link to your console's Inbox.
   - "Which of my tasks run on a schedule?" Read-only.
   - With **Control a browser** ticked: "Open example.test and click Sign in." It drives the browser itself, step by step.
4. **See what it did.** Every run it starts shows **Started by** with the app's name, and the Runs page filters by app. Settings → **AI apps** → the app shows its runs, its spend and its **Activity** (every tool call, never what was typed or read).
5. **Limit, pause or disconnect it.** On the app's page: **Sites it may visit**, runs at once and per day, spend per day, the policies it may use, **Ask me before its sensitive browser actions** (on by default), **Paused** and **Disconnect**. From the CLI: `hexactra apps list|show|pause|resume|disconnect|limits|activity`. Reference: [docs/mcp.md, Per-app limits](docs/mcp.md#per-app-limits).
6. **Allowed sites hold in the browser.** The app's sites are intersected with the task's, and the browser blocks every page outside them, including redirects and pop-ups a page opens on its own. Each blocked page shows in the run as a `navigation_blocked` step (the host only), and a session confined to sites cannot use the desktop tools.

| Read | For |
|---|---|
| [docs/hosted-clients.md](docs/hosted-clients.md) | The recipe for each client, what to tick, pausing and disconnecting, troubleshooting |
| [docs/mcp.md](docs/mcp.md) | The reference: connect, scopes and tools, protocol revisions, results and limits, following a run, questions, step-up, per-app limits, errors |
| [docs/mcp-apps.md](docs/mcp-apps.md) | The in-chat cards |
| [docs/security-hosted-clients.md](docs/security-hosted-clients.md) | The threat model |
| [docs/connections.md](docs/connections.md) | Connections, one chapter: Google and Microsoft accounts and MCP servers, capabilities and defaults, the administrator's setup and the capability matrix, how tokens are kept, what the agent can do and the rules, the mail trigger, limits, what is not offered |
| [docs/microsoft-entra.md](docs/microsoft-entra.md) | Microsoft Entra ID (Azure AD) for a company, with pictures: one organization, a certificate or a client secret, the administrator's approval, what people see, rotation, what is not supported |
| [docs/deliveries.md](docs/deliveries.md) | Deliveries after a run: the four kinds, outputs, masking, recipients, retries, the report link |
| [docs/security-connections.md](docs/security-connections.md) | Threat model for connections and deliveries: what stops each threat and what does not |
| [docs/acceptance-connections.md](docs/acceptance-connections.md) | The owner's acceptance checklist (eleven steps) and what only a real account can confirm |
| [docs/secrets.md](docs/secrets.md), [docs/security-secrets.md](docs/security-secrets.md) | Saved logins, identity details and cards the agent uses but never sees: the chapter, and its threat model |
| [docs/files.md](docs/files.md), [docs/security-files.md](docs/security-files.md) | Agent files (epic E57): the owner guide (download, 24-hour storage, uploads to sites and accounts, the Files page, settings, limits, troubleshooting) and the reference, and its threat model |
| [docs/acceptance-files.md](docs/acceptance-files.md) | The owner's acceptance of agent files on a real node, unattended and attended, and what only a real node, desktop, account or S3 can confirm |
| [docs/runbooks/public-exposure.md](docs/runbooks/public-exposure.md) | Putting the console on the internet safely |
| [docs/runner.md](docs/runner.md) | How a browser run is driven in code: the agent packages (`@marinoscar/hexactra-agent`, `@marinoscar/hexactra-browser-agent`) and the host, the ports, the life of a run and of one tool call, Stop, Pause and Resume, crash recovery (`intent`, `done`, `unknown`), traces, the replay suite and the checklist for adding a tool |
| [docs/runbooks/run-harness-acceptance.md](docs/runbooks/run-harness-acceptance.md) | Acceptance run for the run harness (E38): the automated evidence, the steps to measure Stop, Pause, crash safety, traces and behaviour on a deployed stack, and the results table |
| [docs/decisions/agent-packages.md](docs/decisions/agent-packages.md) | Decision record: the harness and the browser toolset as packages, what is generic, the build and release, what stays in the app |
| [docs/knowledge-graph.md](docs/knowledge-graph.md) | The Knowledge Graph, for owners: the switches (with everyday, for chats and one-off runs), the three modes, what is learned and never stored, reviews, restore and forget, the Map, the ledger, export and import, site facts and the Sites tab, the CLI, the API and the known gaps |
| [docs/phone-codes.md](docs/phone-codes.md) | Sign-in codes from text messages (E59.4): the Android app answers a run's code request with the owner's permission; what leaves the phone, the threat model |
| [docs/kgraph-sign-in.md](docs/kgraph-sign-in.md) | Site sign-in routines (E59.1): learned from a clean signed-in run, replayed by the harness without the model, what they can and cannot do |
| [docs/security-kgraph.md](docs/security-kgraph.md) | Threat model for the Knowledge Graph: poisoning (of procedures and of site facts), lookalike sites, secrets, replay controls, reviews, MCP and imports |
| [docs/decisions/knowledge-graph.md](docs/decisions/knowledge-graph.md) | Decision record: the Knowledge Graph (epic E46), its no-impact contract, data model, switches, promotion rule and security rules |
| [docs/benchmark.md](docs/benchmark.md) | Benchmarks: the web pages and `hexactra benchmarks`, how one runs (trials as ordinary runs, the scripted owner, grading, the spend cap and the timeout), the `/api/benchmarks` routes, how the challenge site is served at `/benchmark/`, the challenges of the suite, and how to add a challenge |
| [docs/decisions/benchmark.md](docs/decisions/benchmark.md) | Decision record: benchmarks that compare agent policies on a real node, graded from the challenge site's state; the suite contract; how this differs from the replay suite |
| [docs/phone-calls.md](docs/phone-calls.md), [docs/decisions/voice-calls.md](docs/decisions/voice-calls.md), [docs/security-voice.md](docs/security-voice.md) | Phone calls (epic E64): the owner guide (setup, writing phone instructions, what happens on a call, recording, costs, MCP, call-backs, legal notes, troubleshooting, adding a provider), the decision record (one tool call per call, four kinds of provider, the call brief, numbers, the seven hard rules and the settings) and the threat model |
| [docs/agent-frameworks.md](docs/agent-frameworks.md) | Hermes Agent, OpenClaw and Pi with a personal access token |
| [docs/parity.md](docs/parity.md), [docs/directory-readiness.md](docs/directory-readiness.md) | Which client does what; what a ChatGPT or Claude directory listing would still need |

The recipes were written from the vendors' published documentation and a scripted client that runs in CI; they are not yet verified on the live ChatGPT and Claude apps ([docs/hosted-clients-acceptance.md](docs/hosted-clients-acceptance.md)).

## Agent policies

An **agent policy** says which models a run may use and how much it may spend. It is a named, versioned, personal bundle. The spec is `console/apps/api/src/policies/agent-policy.schema.ts`, the single source of truth: the API, the OpenAPI document, the built-ins, the run snapshot, the export file and the web editor all derive from it, and every field carries its own description.

A policy holds four blocks, and every one is enforced:

| Block | What it sets | Read more |
|---|---|---|
| **Models** | The start tier and the highest tier (`fast`, `standard`, `frontier`) a run may escalate to, whether a tier's fallback model may be used on a provider error, and optional **model pins** | [Model tiers](#model-tiers) |
| **Budget** | Most browser actions, model calls, active minutes, input tokens, output tokens and cost in US dollars, and a warning threshold. **`null` means unlimited**, for any of them | [Budgets](#budgets) |
| **Stall** | Failures in a row, a repeated action, actions without progress, and what to do (nudge then escalate, escalate, ask a person, fail). **Always on**, even when every budget is unlimited | [Stall detection and escalation](#stall-detection-and-escalation) |
| **Context** | Screenshots kept, prune batch, model calls per chunk and observation size | [Context settings](#context-settings) |

### Built-in policies and your own

The four **built-in policies** are code (`builtin:economy`, `builtin:balanced`, `builtin:thorough`, `builtin:unlimited`): read-only, versioned with the console and never pinning a model. Duplicate one to edit a copy.

| | Economy | **Balanced** | Thorough | Unlimited |
|---|---|---|---|---|
| Tiers (start to max) | fast to standard | standard to frontier | frontier to frontier | standard to frontier |
| Actions / model calls | 40 / 80 | 60 / 120 | 200 / 400 | no limit |
| Active minutes / cost | 10 / $0.50 | 20 / $2 | 60 / $10 | no limit |
| On a stall | nudge, escalate once | nudge, escalate twice | ask a person | nudge, escalate twice |
| Screenshots kept / calls per chunk | 1 / 8 | 2 / 10 | 3 / 10 | 2 / 10 |

Your own policies are personal (organization-shared policies are not offered; a [JSON file](#export-and-import) is how you share one). Names are unique among your policies, and every edit bumps the policy's `version`.

**The default.** Each user has one default policy, stored as `browserAgent.defaultPolicyRef` in their user settings (`GET`/`PUT /api/agent-policies/default`). With none chosen it is `builtin:balanced`. A default cannot be deleted.

**On and off** (#1453). Turn a policy you do not use off, built-ins included, with its switch on **Settings → Agent policies** (`PUT /api/agent-policies/{id}/enabled` `{ enabled }`, `hexactra policies off|on <policy>`, `hx.policies.setEnabled`). A policy that is off is not offered in the chat, the task form, New run, "Run with…" or the schedule editor; nothing else about it changes. A task, schedule or chat that already names it keeps it and runs with it, and its picker shows that choice marked "(off)" so it can be kept or changed. Hiding is not a permission: the API still accepts a policy that is off when it is named, and the runs filter still lists it. Your default (Balanced while you have not chosen one) cannot be turned off (`409 POLICY_IS_DEFAULT`), so one policy is always on; choosing a policy that is off as the default turns it back on. The switch is per user (`agent_policy_prefs`, no row means on), is never part of a policy's spec, version or export, and goes when the policy is deleted. Hexactra's MCP server lists only the policies that are on (`policies_list`) and has no tool that turns one off.

### Which policy a run uses

Most specific first:

1. the run's own `policyId` (`POST /api/runs`, `POST /api/tasks/:id/runs`: "Run with...");
2. the schedule's `policyId`, for a scheduled run;
3. the task's `policyId`;
4. the user's default;
5. `builtin:balanced`.

A reference to a deleted policy (or someone else's) falls through to the next level. The fall-through is logged and noted in the run's first log line, and never fails the run.

**The policy is snapshotted onto the run** at its first step (`runs.policy_snapshot`, with `policy_ref`, `policy_version` and `policy_source`) and never changed. The snapshot also holds the effective budget and the resolved model tiers. The runner and the budget engine read only the snapshot, so editing a policy, your settings or a ceiling later does not affect a run in flight. Run responses carry `policy: { id, name, version, source, builtin }`, where `source` is `run`, `schedule`, `task`, `user_default` or `system_default`.

### The API

`/api/agent-policies`, with permissions `agent_policies:read` / `:write` (granted like `tasks:*`). The per-endpoint reference is the OpenAPI document at `/api/docs`; in short:

- **List** (built-ins and your own, each with `isDefault`, `usage`, `hasNoHardStop` and `enabled`; `?enabled=true` lists only those that are on), **create**, **read**, **duplicate**.
- **On and off**: `PUT /:id/enabled` `{ enabled }`; `409 POLICY_IS_DEFAULT` for your default.
- **Edit** with `PATCH` and `If-Match: <version>` (`412 POLICY_VERSION_CONFLICT` on a stale version; built-ins answer `403`).
- **Delete**: `409 POLICY_IN_USE` lists the tasks and schedules that use it, or pass `?reassignTo=<id>`; `409 POLICY_IS_DEFAULT` for your default.
- **Default**: `GET`/`PUT /default`. **Tiers**: `GET /model-tiers/effective`. **Share**: `GET /export` and `POST /import`.
- Tasks and schedules take `policyId`; `null` follows the next level.

**The earlier task fields are deprecated.** `maxSteps`, `maxMinutes` and `model` on a task still work, and are removed in the release after the one that introduced agent policies. Sending one (with no `policyId`) saves a derived personal policy named `Task: <task name>`, built from Balanced (`maxActions` = `maxSteps`, `maxActiveMinutes` = `maxMinutes`; a model becomes the `standard` pin and caps `maxTier` at `standard`), and answers with a `Deprecation: true` header. The `agent_policies` migration converted existing tasks the same way. Use `policyId` instead.

### Model tiers

Models are chosen by **tier**, not by name. There are three fixed tiers: **Fast** (cheap and quick), **Standard** (the everyday one) and **Frontier** (the strongest, for a run that is stuck). A tier is a model, a reasoning effort (`none`, `low`, `medium`, `high`; blank is the provider's default), a cap on output tokens and an optional fallback model. A policy only says which tier a run starts on and how high it may climb, and may pin a model to a tier.

**Model pins.** A policy may pin one model to a tier: `provider:modelId`, or a bare model id. A pin beats the tier's own definition for runs under that policy. Saving a policy refuses (`400 POLICY_PIN_INVALID`) a pin to a model that is not enabled for you, or that lacks tool calls and vision (one check, `PolicyModelCheck`). Built-in policies never pin, so they follow your tiers.

**Where tiers are defined**, once, in two layers (the spec is `console/apps/api/src/policies/model-tiers.schema.ts`):

- the **deployment default**, the `browserAgentTiers` system setting, edited by an administrator (`PATCH /api/system-settings`, `system_settings:write`; the page is **Administration → Limits → Agent model tiers**);
- **your own override**, `tiers` in your `browserAgent` user setting (`PATCH /api/user-settings`), per tier and per field. A field you leave out uses the deployment's.

**Which model a tier uses**, most specific first:

1. the policy's **pin** for that tier;
2. your tier;
3. the deployment's tier;
4. **fill-down**: a tier with no model borrows the nearest tier that has one (Fast and Frontier borrow Standard first; Standard borrows Frontier, then Fast);
5. your default model in your AI settings (`ai.defaultModel`).

If none gives a model the run fails at once, before a browser is allocated, with `No model selected`, naming the Model tiers page. The effort, output cap and fallback are the tier's own (your tier, then the deployment's, else unset): they are never borrowed, so Fast keeps the provider's default effort even when it borrows Standard's model. `none` asks the provider for the least reasoning it offers; an effort is not sent to a model that cannot reason. The per-model output caps an admin set in the AI settings still clamp the tier's cap.

**Same model, different effort.** Standard and Frontier may name the same model with a lower and a higher effort (for example Standard = model X at `low`, Frontier = model X at `high`). Escalating then changes only how hard the model thinks, so the provider's prompt cache stays warm, which is cheaper and faster than switching models.

**Checked at the start of a run.** Every resolved model must be one you can call right now (enabled by the administrator, on an enabled provider, with a key) and must support tool calls; otherwise the run fails with a message naming the tier. A model **without image input** is allowed: the run starts with screenshots off (it works from `observe_elements` and `read_text`) instead of finding out from a refused call.

**Fixed for the run.** The resolved tiers (model, provider, effort, cap, fallback and what each can do) are written to the run's policy snapshot (`resolvedTiers`) when it starts. Every model call reads them from there, so editing the tiers while a run is in flight changes nothing for it; the next run picks the change up.

**Reading them.** `GET /api/agent-policies/model-tiers/effective` (`agent_policies:read`; `?policyId=` resolves for another policy) returns the tiers a new run of your default policy would use, with where each value came from (`pin`, `user`, `deployment`, `fill_down`, `ai_default`) and `vision` / `tools` flags.

**Under the hood.** The console binds the platform's `AI_TARGET_RESOLVER` (`console/apps/api/src/platform/ai/browser-agent-target.resolver.ts`). The goal runner always names the tier's provider and model (the `browser_agent` feature); every other feature (`run_title`, `task_builder`, ...) resolves exactly as the platform does by default.

### Budgets

A run is held to six budgets: **actions**, **model calls**, **active minutes** (time waiting for a person never counts), **input tokens**, **output tokens** and **cost** (US dollars, from the admin price table; an unpriced call counts nothing toward the limit and the run shows "at least"). The budget engine is `console/packages/hexactra-agent/src/budget.ts` (`BudgetTracker`, pure and unit tested).

- **`null` is unlimited ("No limit" in the editor).** A policy with every budget `null` (the built-in Unlimited) has no hard stop: the run ends when it finishes, when you stop it, or when it stalls. The first line of its run log says so, and the editor warns (but does not block saving). Stop and takeover always work.
- **Ceilings.** The deployment's admin sets ceilings in the `browserAgentCeilings` system setting (**Administration → Limits → Agent budget ceilings**; same keys as a policy's budget, each nullable, none by default). A run's effective limit is `min(policy, ceiling)`; it is unlimited only when both are `null`, so a ceiling also caps an Unlimited policy. The effective budget is written to the run's snapshot at its first step (`policy_snapshot.effectiveBudget`, with where each limit came from: `policy` or `ceiling`), so changing a policy or a ceiling never changes a run in flight.
- **Where it is checked.** After every model call (model calls, tokens, cost), before every browser action (actions) and before each chunk (everything, active time included). A run continued after a handoff or in a new job starts from what it already used, never from a fresh budget.
- **Warning.** The first time a budget reaches the policy's `warnAtPercent`, the model's next round carries: `Budget: <budget> is at <p>% (<used> of <limit>). Finish the goal now if you can; otherwise call finish with what you achieved and what remains.` The run log records it once per budget.
- **Wrap-up.** When a budget is used up the run makes one last model call with only the `finish` tool (one step, a capped output), exempt from the exhausted budget and counted in the run's totals, so a stopped run still returns a partial result: `finish(success: true)` ends the run `succeeded`; anything else ends it `failed` with the model's summary as `result` and the budget message (for example `Step budget exhausted`) as `error`. If the model calls no `finish`, the run ends with the budget message alone.
- **`stopReason`.** Every finished run carries a typed `stopReason` (`runs.stop_reason`): `finished`, `budget_actions`, `budget_model_calls`, `budget_active_time`, `budget_input_tokens`, `budget_output_tokens`, `budget_cost`, `stalled`, `cancelled`, `error`, `no_model`, `site_blocked_signin` (the site never completed a sign-in, after the wait and a fresh-browser retry; the result is the evidence) or `owner_declined` (the owner declined a takeover or a question). A wrap-up that succeeds keeps the budget reason, so the run page can say what forced the stop. Runs from before the column have `null`.
- **API.** Run responses (and the `run` events of `GET /api/runs/:id/stream`) carry `stopReason` and `budget: { effective, used, percent, source, costKnown, enforcement, over }`: the limits, what the run used (active time in minutes, cost in USD), the percent of each limit (`null` when unlimited), and the source of each limit. `budget` is `null` until the run's first step.
- **Chat runs: soft budgets.** A run a chat starts is interactive (the owner is present and can press Stop), so its budgets are soft: counted, shown and warned about, never enforced, whatever their source (#537). `budget.enforcement` is `soft` and `budget.over` lists the budgets past their limit; the chat card warns near and over a limit, one `runs.over_budget` notification is sent, and the model is never told to hurry. Every other trigger keeps hard budgets. Details: [docs/chat.md](docs/chat.md#budgets-in-a-chat).
- **Stalls.** Stall detection is always on, so a run with no budget still ends when it loops (see Stall detection and escalation below).

### Stall detection and escalation

Stall detection is **always on**, including under the Unlimited policy. The detector is `console/apps/api/src/runner/stall.ts` (pure, unit tested); the runner feeds it every recorded action and the page as measured at the start of every chunk. Its state lives in the run's memory, so it survives chunks, jobs and handoffs, and holds only short digests, normalised selectors and URLs without a query: never typed text (only its length), never a secret value, never an image. Typing a handoff secret is not fed to it at all.

**Signals** (thresholds are the policy's `stall` block):

| Signal | Fires when |
|---|---|
| Failures in a row | `maxConsecutiveFailures` failed actions in a row. |
| Repeated action | The same action fingerprint occurs `maxRepeatedAction` times in the last 10 actions. A fingerprint is a hash of the action type, its arguments (redacted first: typed text is its length, URLs lose their query, positions are rounded to 10 pixels), whether it succeeded, the page URL, what it returned (the scroll position, a digest of read content) and a digest of the page. Re-reading a page that changed (`read_text`, `observe_elements` or `run_javascript` returning new content) is therefore never a repeat, while reading identical content again is (#909). |
| Repeated action, over the whole run | The same successful action that changes the page (not a read, a look or a scroll), from the same page, `maxRepeatedAction` times **anywhere in the run** (E52.2, #1017). This catches a cycle of any length: going from a list to a page and back, picking the same item each time. "The same page" is a **stable digest** of the screenshot's numbered elements: their selectors and text without positions, with clock times ("9:41 PM") and relative times ("2 min", "3 hours ago") blanked, so a ticking clock does not make two visits different, while a quantity, a price or a page number still does. After a nudge, one more repeat signals again, so the policy moves on to escalate, then to ask. |
| No progress | `noProgressActions` actions with no change of URL, page title or page view (a digest of the numbered elements on the screenshot, or of the screenshot itself when it has none; computed in the console, never sent to the model), and no successful `read_text`, `observe_elements` or `run_javascript` that returned content not seen recently. Observations alone are never progress, and neither is coming back to a page the run has already been on (its stable digest, E52.2): going round in a circle shows a different page every round. The page is only measured when a screenshot is taken, so this signal is judged at chunk boundaries. Without screenshots (vision off) a new successful change of the page counts as progress. |
| No action | Three rounds in a row that record no action at all (a model that only talks). |

A `request_human` or any handoff resets every counter, the run-wide counts included. **Every answer to a stall is a step in the trace** (E52.2): a `note` step, `ok: false`, in the harness's own words, `Stalled: <reason>. Nudged the agent to try another way.` (or `Asked the owner to get it moving.`, or `Ended the run.`); an escalation's routing step already says why. The handoff `ask_human` opens is tagged `source: 'stall'` on its question (set by the runner, never from model text), so a benchmark reports it as `stalled`, not as a question (#909).

**Responses** (`stall.onStall`):

| Mode | What happens |
|---|---|
| `nudge_then_escalate` | The first stall at a tier adds a nudge to the next round: `You appear stuck: <reason> (last actions: ...). Do not repeat the same action. Try a different approach (another selector, position, keyboard, run_javascript, or a different page), or call finish if the goal is impossible.` The next stall escalates one tier. When there is nothing left to escalate to, the run asks a person, or fails as `stalled` when it runs unattended (a scheduled run) or has already asked three times. |
| `escalate` | Escalates at once; with no escalation left the run fails as `stalled`. |
| `ask_human` | Opens a `takeover` handoff (kind `other`) whose prompt gives the reason and the last 5 actions, through the same path as `request_human`, and waits (`waiting_human`). |
| `fail` | Ends the run as `stalled`, after the same one-call `finish` wrap-up a used-up budget gets. |

**Escalation.** The run moves to the next tier above its current one, up to `models.maxTier`, at most `stall.maxEscalations` times per run; a tier whose model, effort and output cap are the same as the current one is skipped, as is one that is not usable. The model only ever changes between chunks (the chunk that stalled ends first), so provider caching holds inside a chunk. The tier, the escalation count, the stall counters and the fingerprint window are kept in the run's memory; `runs.current_tier` and `runs.escalations` (and `currentTier`, `escalations` on run responses and the live stream) show them. If the new tier's model has no vision, screenshots turn off for the run.

**Before giving up** (E49.4, #961). A run that would finish as failed, while it can still escalate (a tier above it up to `models.maxTier`, and an escalation left under `stall.maxEscalations`), escalates once instead. The failed `finish` stays in the trace, the run moves up a tier, and the next round reads: `You were about to finish without reaching the goal ("<its words>"). A stronger model continues now. Look at the page again before deciding: …`. A second failed finish ends the run. It does not apply after the owner said no in that run (a confirmation denied, or a question declined or left unanswered), to the wrap-up after a budget is spent, or to a run already on its max tier. A run whose steps all succeed never stalls, so without this it could give up on the cheapest tier without ever trying a stronger one.

**De-escalation.** After 5 successful actions in a row that were not repeats, on an escalated tier, the run returns to its start tier at the next chunk boundary. A single hard step does not move the whole run onto the strongest model. Escalations are still counted against `maxEscalations`.

**Provider fallback.** When the policy has `allowProviderFallback` and the tier has a fallback model, a chunk whose model call fails with `AI_PROVIDER_UNAVAILABLE` (down, overloaded, a 5xx), `AI_RATE_LIMITED` or `AI_MODEL_NOT_REACHABLE` is retried once on the fallback model, and the next chunk goes back to the primary. A fallback is not an escalation. Without a fallback the error stands as before: a rate limit defers the job, other errors fail the run.

**A model that cannot drive a browser** (E59.6, #1297). A model is fit for a browser run when it takes tool calls and images and did not average more than 8 s per call in your runs of the last 30 days (`GET /api/agent-policies/model-speed`, which also gives each model's success rate on those runs and `capable`: the deployment's Frontier, Standard or Fast model, then your own, that is fit). The policy editor warns under a tier whose model takes no tool calls or images (and, as before, under a slow one); the task form says **This policy can't drive a browser reliably** when no tier of the task's policy is fit, and offers to set the policy's Frontier tier to the capable model. At run start the snapshot notes an unfit tier (`policy_snapshot.browserFit`: why per tier, and the capable model); when a run on an unfit model stalls twice and no stronger tier with a fit model is left, it moves to the capable model for the rest of the run, even when the policy pinned every tier to one model. The owner chose reliability over cost: the move is a `routing` step (`kind: capable`) whose reason, and the log, say it may cost more. Switching provider fallback off is the opt-out: the stall is then answered within the policy, as before. A run whose models are fit or unknown is unchanged.

**Visibility.** Every escalation, de-escalation and fallback writes a run step of kind `routing` with `args: { from, to, reason, kind }`. A routing step is not an action: it counts toward neither `stepCount` nor the actions budget. While the run is on an escalated tier its activity carries a `note` (for example `Escalated to Frontier (stuck: repeated click on #submit)`) that the run page shows, and the run log the model reads says so too.

### Context settings

Most of a long run's cost is context re-sent on every model call. The policy's `context` block (read from the run's snapshot, never from constants) sets how much each round carries:

| Knob | Range | What it does | Cost and accuracy trade-off |
|---|---|---|---|
| `callsPerChunk` | 1-20 | Model calls per chunk (the `runTools` step cap). A chunk ends, and the conversation of tool outputs resets, after this many calls; the step log (last 60 lines) carries continuity. | Smaller: less re-sent output (input grows roughly with the square of the calls in a chunk) but a new screenshot and log each chunk. Larger: fewer resets, more cost, better short-term memory. |
| `actionsPerReply` | 1-5, optional | Actions one model reply may carry on an unchanged page (E54.1, #1082). Absent or 1 (every built-in): one, as before. Above 1: fill-type actions (typing without submitting, reading, scrolling, hovering, listing tabs) may follow each other, and the reply stops at the first action that may change the page (a click, a key, navigate, typing that submits), fails or asks a person; the rest of the reply is not run and the model is told why. | Higher: fewer model round trips on forms and lists (each round trip is most of a run's time). Turn it on per policy and compare with a benchmark first: a model that acts before it sees a result can do more wrong in one reply. |
| `actionResults` | `plain` or `delta`, optional | What an action's result tells the model (E54.2, #1083). Absent or `plain`: as before. `delta`: a click or key press that changed the page also says where the page is now (`Now at <url> — "<title>"; a dialog is open.`), read by the page check that already runs after it (no extra browser call), and each round names the open tabs when there are several (one tabs read per round). | On: fewer turns spent on `read_text`, `observe_elements` and `tabs` to find out where the page went. One tabs read per round costs a little time; compare with a benchmark first. |
| `planActions` | boolean, optional | E58.27 (#1278). Absent or `true` (the default, every built-in): the model is offered `browser_plan`, a short plan of browser actions (2-8 steps of `type_text`, `click`, `click_mark`, `click_at`, `press_key`, `key`, `type_keys`, `scroll`, `scroll_at`, `hover_at`, `wait_for`, `navigate`, `go_back`, `type_handoff_secret`, `sign_in_with_saved_login`, `type_saved_code`, `fill_from_identity`) run in order without a model call in between. Each step goes through `executeTool` (Stop and Pause first, the gates, intent recording) and is its own step row; the plan stops early when a step fails, ends the turn, commits something (a gated or confirmed click, anything intent-recorded that submits) or moves the page (a new address or title, a dialog opened or closed, a new announcement). An action that changed the page also says how in its result (the address and whether it is new, the title, a dialog, what the page announced in `[role=alert]` or an assertive live region), and typing that submits is checked like a click. Not offered with `actionsPerReply` above 1. `false`: one action per model call and the plain results, exactly as before (the characterisation spec runs with it off and is unchanged). | Fewer model round trips: on replays of the owner's sign-ins, Marriott 8 to 5 model calls and AT&T 9 to 7, same outcome (`test/scenarios-plans.spec.ts`). Switch it off only to compare with a benchmark. |
| `elements` | `basic` or `inspector`, optional | How the page's elements are identified (epic E55, #1104; [runner.md](docs/runner.md#how-elements-are-identified-epic-e55-1104)). Absent or `basic` (every built-in): the numbered marks as before. `inspector`: the marks also reach elements inside web components and same-origin frames (deep selectors `host >>> inner`), are named as Chrome names them (accessible name, role, type, placeholder, state), the agent gets `inspect_at` (what is at a point) and position clicks say what they hit, and a selector that matched nothing points to the marks. | On: fewer steps spent finding elements, fewer position clicks and made-up selectors. Needs a node with the E55 extension; compare with a benchmark first. |
| `screenshotWhen` | `every_round` or `on_change`, optional | When a round takes a new screenshot (E54.3, #1084). Absent or `every_round`: each round, as before. `on_change`: the round first reads the page check; when it equals the one taken with the last picture (and the model did not ask to `look`), no new picture is taken or sent, the stall detector gets the same page facts, and the log says `(No new screenshot this round: the page has not changed since the last one. Use look to see it again.)`. | On: fewer image tokens on rounds that only read or type (a page check per round costs a little time). `screenshotsKept` still sets how many recent pictures each round carries. |
| `connectionReadMessages`, `connectionReadChars` | 1-500; 1000-2000000 | Optional (E39.7). The most mail messages (default 25) and characters of content (default 200000) a run may read through the owner's connections (mail bodies, documents, sheets, events). A tool that would pass a cap says so and returns nothing. |
| `observationChars` | 500-20000 | Most characters of one `read_text`, `run_javascript`, `observe_elements` or `tabs` result sent to the model. `observe_elements` lists at most `min(80, floor(chars / 75))` elements. | Smaller: cheaper rounds, but a long page may be cut off. |
| `screenshotsKept` | 0-5 | Screenshots in the model's context: the current one plus earlier ones. `0` turns vision off (text only, the same as a model that refuses images). | More images show what changed but each costs tokens on every round they stay. |
| `pruneBatch` | 1-50 | Older screenshots go in batches, not one per call: once the window is full only the newest image is replaced, so the older images, and the prompt prefix up to them, stay byte-identical for `pruneBatch` chunks (provider prompt caching keeps hitting). Then the window is trimmed to the current screenshot and refills. | A larger batch caches better but keeps a stale image longer. |

The built-ins' screenshots and calls per chunk are in the table above; all use 6000 characters and a prune batch of 10. The settings the runner used before policies (20 calls, 6000 characters, 1 screenshot) appear only as the baseline of the measurement below.

**What stays the same on purpose.**
- Screenshots live only in the job's memory: `runs.transcript` keeps digests (`shots`), never images. After a job hop or a handoff the window restarts with the current screenshot.
- The instructions and tool definitions contain no per-run value, so they are byte-identical for every run (a test hashes them). The round input is ordered goal and allowed sites, step log, screenshots, then the volatile tail (what the screenshot shows, steps used).
- Provider cache hints: the platform exposes only an untyped `providerOptions` escape hatch and documents no cache option, so none is set. Providers with automatic prefix caching benefit from the stable prefix; explicit hints (for example a cache key or breakpoints) need an EnterpriseAppBase seam request.
- Each model call records `app.runs.input_tokens_per_call` (histogram) in the "Browser agents" telemetry.
- Each model call and tool call is also a span of the run's OpenTelemetry trace, with the model, tokens and cost on the call: [Reading a run's trace](docs/runbooks/operations.md#find-a-runs-trace-and-read-it).

**Measurement.** A deterministic fixture (`apps/api/test/context-efficiency.db.spec.ts`): the same scripted run of 30 actions on a large page, a fake model that reports input tokens as the size of everything it would be sent (characters / 4, plus 850 per image), run under the old settings and under Balanced. It measures context size, not provider prices or task success on real sites: real-provider benchmarking was not possible in the build environment.

| Settings | Chunks | Model calls | Input tokens | Result |
|---|---|---|---|---|
| Old (20 calls, 6000 chars, 1 screenshot) | 2 | 31 | 443,728 | succeeded |
| Balanced (10 calls, 6000 chars, 2 screenshots) | 4 | 31 | 364,417 | succeeded |

Balanced sends 18% fewer input tokens here even though it shows one more image. The saving grows with page size and run length; a model that must remember more between chunks may need larger chunks.

### Export and import

A policy is personal, so a JSON file is how it is shared with a colleague or moved to another deployment.

- **Export:** `GET /api/agent-policies/export?ids=<id>,<id>|all&includePins=true|false` (permission `agent_policies:read`) answers a JSON attachment `agent-policies-<yyyymmdd>.json`, not wrapped in the `data` envelope. `ids` defaults to `all` (the built-ins, then your own); built-ins can be exported as a starting template. `includePins=false` strips every model pin, so the file only relies on tiers and works on any deployment.
- **Import:** `POST /api/agent-policies/import` with `{ "file": <the JSON>, "onConflict": "rename" | "skip" | "replace" }` (permission `agent_policies:write`). On a name you already use: `rename` (the default) adds ` (2)`, ` (3)`; `skip` leaves yours and lists the entry under `skipped`; `replace` overwrites yours in place, keeps its id and the tasks that use it, and bumps its version (a run in flight keeps its own snapshot).
- **Atomic:** the whole file is written in one transaction. Any invalid policy rejects the file with `400 POLICY_IMPORT_INVALID`, whose `details.errors` lists every invalid entry (`index`, `name`, Zod `issues`); nothing is created. A newer `formatVersion` or `spec.schemaVersion` than the deployment reads is `400 POLICY_IMPORT_UNSUPPORTED_VERSION`. Limits: 100 policies and 256 KB (`413 POLICY_IMPORT_TOO_LARGE`).
- **Pins:** a pin to a model that is unknown, disabled or without tools and vision on this deployment is dropped (that tier falls back to your tier definition) and listed under `warnings` with code `PIN_DROPPED`; the policy is still created.
- **Ceilings:** a budget above the deployment's ceilings is stored as written and listed under `warnings` with code `EXCEEDS_CEILING`; it is clamped when a run uses it, so an import never weakens a ceiling.
- **What the file holds:** names, descriptions and specs only. No ids, user, version, timestamps, task usage or secret. The response is `{ created, replaced, skipped, warnings, errors }` (`errors` is always empty on success).

```json
{
  "kind": "hexactra.agent-policies",
  "formatVersion": 1,
  "exportedAt": "2026-11-17T12:00:00.000Z",
  "policies": [
    {
      "name": "Careful shopping",
      "description": "Frontier from the start, ask a person when stuck",
      "spec": {
        "schemaVersion": 1,
        "models": { "startTier": "frontier", "maxTier": "frontier", "allowProviderFallback": false },
        "budget": { "maxActions": 200, "maxModelCalls": 400, "maxActiveMinutes": 60, "maxInputTokens": null, "maxOutputTokens": null, "maxCostUsd": 10, "warnAtPercent": 80 },
        "stall": { "maxConsecutiveFailures": 4, "maxRepeatedAction": 3, "noProgressActions": 10, "onStall": "ask_human", "maxEscalations": 0 },
        "context": { "screenshotsKept": 3, "pruneBatch": 10, "callsPerChunk": 8, "observationChars": 6000 }
      }
    }
  ]
}
```

### Using it in the console

Everything above is on the console's pages (`apps/web/src/pages/`, one client for every call in `src/policies/api.ts`). Built-ins show a lock; your own policies show their version, and every policy shows its tiers, a budget summary ("60 actions · $2 · 20 min" or "Unlimited") and how many tasks and schedules use it. The editor's help texts are the API's own field descriptions.

**Create a policy**

1. Open **Settings → How the agent runs → Agent policies** (`/settings/agent-policies`).
2. Choose **New policy** and pick the built-in to start from, or **Duplicate** any policy (name the copy; the editor opens on it).
3. In the editor, fill in **General** (name, description), then **Models**: the start and max tier (Fast | Standard | Frontier), provider fallback, and optional pins per tier. Each tier shows the model it resolves to for you and where that comes from.
4. Under **Budgets**, set each limit or turn on its **No limit** switch (saved as `null`). With every budget off, the page warns: "Nothing will stop this run except finishing, Stop, or stall detection." Saving is still allowed. When an administrator set a ceiling, it shows under the field ("Capped at 300 actions by your administrator").
5. Adjust **When the agent is stuck** and, under **Advanced: context**, the context settings; then **Save**. If someone changed the policy meanwhile, the page says so and offers **Reload**.

**Set your default**

1. On **Agent policies**, open a policy's **⋮** menu and choose **Set as default**. The **Default** badge moves to it.
2. Tasks whose policy is **Default** (and ad-hoc runs) now use it. A default cannot be deleted; deleting a policy that tasks or schedules still use asks which policy they move to.

**Choose a policy for a task, a schedule or one run**

1. In the task form ([Create a task](#create-a-task)), pick **Policy**: *Default (name)*, a built-in, or one of yours. The line under it summarises the choice; **Manage policies** opens the list. The form sends `policyId` only.
2. The Tasks list shows each task's policy ("Balanced (default)" when it follows your default) and the model its start tier uses.
3. When adding a schedule, **Policy override** runs that schedule under another policy (default: the task's).
4. **Run with…** (the arrow next to **Run now**, on every row of the Tasks list) starts one run under the policy you pick from the menu, without changing the task. The menu marks the policy the task usually runs under.

**Export and import**

1. **Export all** downloads every policy as one JSON file; a policy's **⋮ → Export** downloads just that one. Turn off **Include model pins** for a file that works on any deployment.
2. **Import** opens a file picker. The dialog lists the policies in the file and asks what to do when you already have one with the same name (keep both and rename, skip, or replace yours), then reports what was created, replaced and skipped, with any warnings (for example a pin to a model this deployment does not have, which is dropped).

**Model tiers.** **Settings → How the agent runs → Model tiers** (`/settings/agent-model-tiers`, shown while AI is on) has one card per tier: model, reasoning effort, max output tokens and fallback model. Each tier **inherits from the deployment** until you switch that off; "Now:" shows what it resolves to.

**Helper models.** **Settings → How the agent runs → Helper models** (`/settings/helper-models`, shown while AI is on) picks two models outside the tiers: the **title model**, which writes the short titles of runs and chats (with a switch for each), and the **task model**, which Build with AI, the chat's task draft and Improve this task use. Empty is your default AI model; a pick that can no longer be used falls back to it. Stored in the `aiHelpers` namespace of your user settings (`provider:modelId` or null).

**For administrators**, under **Administration → Limits**: **Agent model tiers** (`/admin/settings/agent-model-tiers`, the deployment default for every user), **Agent budget ceilings** (`/admin/settings/agent-ceilings`, the most any run may spend, also capping Unlimited policies; **No ceiling** per budget) and **Model prices** (`/admin/settings/agent-pricing`, US dollars per million input, output and cached input tokens per `provider:modelId`). All three read with `system_settings:read` and save with `system_settings:write`.

### Watching a run's spend

**All of it at once:** Settings → **My usage & cost** shows your AI tokens and cost for the last 7, 30 or 90 days or by month for a year, by model, token type or feature, with a CSV export. Administration → **AI usage & cost** shows the same for every user (`GET /api/usage/report`, `hexactra usage report|export`, MCP `usage_report`). Your own model prices (Settings → **My model prices**), how cost is computed, rollups and the monthly spend alert: [docs/usage.md](docs/usage.md).

The run page (`/runs/:id`) shows the run's **policy** (name, version, and whether it came from your default, the task, the schedule or this run), its **tier** (`tier: Standard`, highlighted as `tier: Standard → Frontier` once a stall escalated it) and the **model** that tier uses. Under them, a **budget meter** has one bar per limited budget (used / limit and the percent; a deployment ceiling is marked), turning orange at the policy's `warnAtPercent` and red at 100%; an unlimited budget shows what was used and "∞", and an unpriced cost reads "≥ $x". The meter follows the run's live stream and ticks active time between events. When the run ends, one line says why (for example "Stopped: cost budget reached ($2.00)." with the agent's summary). Escalations, de-escalations and model fallbacks appear in the step timeline as their own rows (↑, ↓, ⇄). The runs list shows each run's cost and says a budget, stall or missing-model stop in its status chip ("failed · cost budget", "failed · stalled"); a task card and the task's runs view show its last 30 days: runs, cost, tokens and the average cost of a successful run (`spend30d.succeeded`, `spend30d.avgSuccessCostUsd`). Run responses carry the tier as `tier: { start, max, current, escalations, model }`. Cost-aware alerts: [operations runbook](docs/runbooks/operations.md#the-run-budget-meter-stop-reasons-and-cost-alerts).

![The run page: policy, tier and model chips over the budget meter](docs/images/run-budget-meter.png)

### CLI, SDK and MCP

The same policies are reachable from scripts and agents ([docs/mcp.md](docs/mcp.md#agent-policies), [apps/cli/README.md](apps/cli/README.md#agent-policies), [packages/sdk/README.md](packages/sdk/README.md)).

- **CLI:** `hexactra policies list|show|export|import|default`, and `--policy <id|name|builtin key>` on `runs start`, `tasks run|create|update` and `schedules create`. `runs list|show` and the terminal UI show each run's policy and cost (and tier, budget use and stop reason when the API reports them).
- **MCP:** `policies_list`, `policy_get`, `policy_create`, `policy_update`, `policy_set_default`, `policies_export`, `policies_import`, and `policy_id` on `run_goal`, `task_create`, `task_update`, `task_run` and `schedule_create`. Each tool calls the REST route as the caller, so `agent_policies:read` / `:write` apply: a read-only user is refused the write tools with `403`. Deleting a policy is not an MCP tool.
- **SDK:** `hx.policies.list|get|create|update|setDefault|export|import`, `hx.tasks.create|update|run` and `hx.runs.start` (each with `policyId`), and the exported `AgentPolicySpec` type.

Tasks, schedules and runs have the same reach: `hexactra tasks pause|resume` and `runs delete`, the MCP tools `schedule_preview`, `task_pause`, `task_resume`, `task_create` with `schedules` and a paged `runs_list`, and the SDK's `hx.runs.list|delete|deleteMany`, `hx.tasks.pauseSchedules|resumeSchedules` and `hx.schedules.preview`. What each client has and what it deliberately does not (an agent cannot delete runs) is in [docs/api-tasks-runs.md](docs/api-tasks-runs.md#client-parity).

## Using the console

What each page of the web app is for and how to use it, from a phone, a tablet or a desktop. The pages share one design: lists are searched, filtered and paged by the API, every destructive action asks first, and a table becomes cards on a phone.

| Page | What it is for |
|---|---|
| [Chat](#chat) (`/`, `/chat`) | The home: say what you want done and follow it in one thread. |
| [Inbox](#inbox) (`/inbox`) | The questions your agents are waiting on. |
| [Tasks](#tasks) (`/tasks`), [a task's page](#a-tasks-page), [the task form](#create-a-task) | What your agents do, and when: create, schedule, pause, run. |
| [Schedules](#schedules) | The schedule editor inside the task form and the task's page. |
| [Runs](#runs-find-filter-and-delete) (`/runs`) | Every run: find, filter, open, delete. |
| [Run history](#run-history-and-retention) (Settings → Cost and history) | How long finished runs are kept. |

Models, tiers and budgets are [agent policies](#agent-policies): these pages show a policy where you choose one (the task form's **Model and budget**, a schedule's **Policy override**, **Run with…**) and show what it cost (the lists' cost and stop reason, spend on a task's page). The routes behind the pages are in [docs/api-tasks-runs.md](docs/api-tasks-runs.md); what the CLI, the SDK and MCP can do with them is in its [client parity](docs/api-tasks-runs.md#client-parity) table. The screenshots in this chapter are the production build with sample data, at 1440 px and 390 px.

### Where the Overview went

The **Overview** page (`/overview`) was removed (E63.2, #1495): Runs, Inbox and Chat already showed most of it, and the owner did not use it. `/overview`, and `/` for a person without `chat:read`, now open [Runs](#runs-find-filter-and-delete). What only the Overview showed moved to pages opened daily:

- **An account that must be connected again**: a warning with **Reconnect** at the top of Runs and of the Inbox.
- **Up next** (the next firings): **Scheduled next** at the top of Runs, each task's name linking to [its page](#a-tasks-page).
- **Health checks** that failed: a block at the top of Tasks, with what broke and the one thing to do.
- **This week**: Runs → **Analytics** (`/runs/analytics`) gives the same and more. **Machines**: the Fleet page.

The route that fed the page, `GET /api/home/summary`, stays: the web app reads its next firings for Scheduled next, and the SDK exposes it ([docs/api-tasks-runs.md](docs/api-tasks-runs.md#home)).

### Settings, by what you want to do

Settings (`/settings`) groups its cards by what you want to do (E63.5, #1498). No group holds more than five cards; every card kept its address and permission.

| Group | Cards |
|---|---|
| What the agent can use | Accounts and tools, Saved logins, Saved approvals |
| What the agent knows | Memories, Skills, Knowledge Graph |
| How the agent runs | Agent policies, Model tiers, Helper models, Decision model |
| Cost and history | My usage & cost, My model prices, Run history |
| Apps that control Hexactra | AI apps, Webhooks (while webhooks are mounted) |

Then come the platform's groups: Account, Security, Sharing and Your data, with the Danger Zone last. A new card goes in the group whose question it answers (the `APPEND` comments in `apps/web/src/config/userSettingsSections.tsx`).

### Administration

**Administration** (`/admin/settings`, and the rail on every `/admin/*` page) groups its pages by what you came to do (E63.6, #1499):

| Group | Pages |
|---|---|
| Setup | Browser fabric, Google and Microsoft apps, Web search, Storage, Email, Browser notifications, Web Push, AI, AI Models, Organization AI keys, Setup guide |
| Limits | Agent budget ceilings, AI app limits, Model prices, Agent model tiers |
| Retention | Run history limit, Run recordings, Request history, Agent files |
| Features | Knowledge Graph for everyone, Skills for everyone, Decision model for everyone, Saved logins for everyone |
| Reports | AI usage & cost, Runs analytics, Benchmarks, AI Usage |
| Access | Users & Allowlist, Organization, Organizations, OAuth clients |
| Operations | Jobs, Job Insights, Doctor, System webhooks, Alerts, About, Broadcasts, Database Backup, Android app, Software update |
| Observability | Telemetry, Telemetry Explorer, Telemetry Dashboard |
| Danger Zone | Factory reset (always last) |

A page shows only to those who hold its permission, and a page of a slice that is not mounted is not listed. The groups are `ADMIN_GROUPS` in `apps/web/src/config/adminSections.tsx`; a slice names its group in `apps/web/src/slices/<id>.tsx`. A group holds at most 11 pages, and only Setup and Operations more than 5 (`apps/web/src/__tests__/admin-groups.test.ts`).

### Chat

Chat is the home of the console: `/` opens a new chat (#713), and `/chat` lists them. Say what you want, and follow it in one thread. A chat needs `chat:read`; writing in one needs `chat:write`. The chat answers with **your default AI model**: Settings → AI Keys (`/settings/ai`) → *Default model*, chosen from the models an administrator enabled under Administration → AI Models. There is no per-feature model setting; with no default chosen and a single configured provider, that provider is used, otherwise the thread says no model is selected. (Task runs use their agent policy's model tiers instead.)

| Desktop, dark | Phone, light |
|---|---|
| ![The chat on a desktop in the dark theme: the chat list, the thread with the Browser card and an approval request with the page it is about, Allow and Deny](docs/images/chat-desktop-dark.png) | ![The chat on a phone in the light theme: an approval request with the page it is about, Allow and Deny, above the message field](docs/images/chat-phone-light.png) |

The same two screens in the other theme: [desktop, light](docs/images/chat-desktop-light.png), [phone, dark](docs/images/chat-phone-dark.png). The pictures are from a build with sample data. How a chat becomes runs, what the model is and is not shown, and what other clients do instead: [docs/chat.md](docs/chat.md).

- **Start.** `/` and **New chat** open an empty thread with a greeting, three examples and, when requests wait, a link to the Inbox. Your first message creates the chat and names it: at once with the message cut to 80 characters, then, a few seconds later, with a few words from your title model (E55.3; a title you gave yourself is never replaced). Enter sends on a desktop (Shift+Enter breaks the line); on a phone Enter breaks the line and the send button sends.
- **Options in the message field** (#713). Under the field, **+** opens **Agent policy**, **Machine** and **All chat settings** (a menu on a desktop, a sheet from the bottom on a phone), and two chips show the policy and the machine the next run uses; tapping a chip opens its list. On an open chat a choice is saved at once. On a new chat it is kept until your first message creates the chat, and only what you chose is sent, so your defaults (accounts, saved logins) still apply; **All chat settings** on a new chat creates the chat and opens its settings.
- **What comes back.** The assistant replies, asks one clarifying question with suggested answers you can tap, or starts a browser run. A run shows as a **Browser** card (below); when it ends, a result card says how, with the number of steps, the cost, **Run again** and a link to the run. Three dots show while the assistant is working, and the line under the title says what is happening ("Thinking…", "Working in the browser…", "Waiting for you").
- **The list.** Chats are listed with their last line, most recently active first; a green dot marks a chat whose run is live. **Active** and **Archived** switch the list. Each row's menu, and the menu of the open chat, has **Rename**, **Archive** (an archived chat is read-only until you unarchive it) and **Delete** (the chat, its messages and its runs; refused while a run is live).
- **Chat settings** (the open chat's menu): the machine, the browser profile, the agent policy, the sites its runs may visit, and **Ask me before a purchase or another step that is hard to undo**, which is on by default in a chat. They apply to the next run the chat starts.
- **Your saved tasks** (#1007). The chat knows your saved tasks and runs the one that does what you ask, with the values from the conversation, even if you do not say "task": "text Ana that dinner moved to 7" runs **Send a text**. Two that fit: it asks which. None: an ordinary run. The Browser card of a task run starts with **Using your task "…"**, a link to the task, because that run has the task's own limits. **Use my saved tasks when one fits** in Chat settings (under **Suggest memories**) turns it off. Details: [docs/chat.md](docs/chat.md#your-saved-tasks-in-a-chat).
- **Widths.** From 900 px the list is beside the thread; from 600 px it is a drawer behind the menu button; on a phone the list and the thread are two screens with a back arrow. The chat fills the window, edge to edge, with no frame of its own (#1098): the thread scrolls, the window does not, and the message field stays above the on-screen keyboard (the page asks the browser to resize for it, and pads itself where a browser overlays the keyboard instead). The new-chat screen starts at its top, so the greeting is whole on a short window.

- **The Browser card.** One card per run. While the run is live it shows what the browser is doing, a picture of it that refreshes every 5 seconds while the card is on screen, **Open browser**, and the run's **Steps**. When the run ends the card keeps the status and a link to the run; the picture is gone, because it was never stored.
- **Open browser** shows the browser large, refreshed every 2 seconds, with a marker where the agent is acting: beside the thread from 1200 px, above the thread on a tablet, full screen on a phone. From there you can **Stop** the run (it asks first; needs `runs:write`) and **Take over** on the machine that runs it (needs `fleet:desktop` and a machine whose desktop can be opened). It closes when the run ends.
- **Secrets.** While the agent waits for a secret (a code, a password), the picture is hidden in the card and in the pane, and none is fetched.

- **Requests.** When the agent needs you, the request is a card in the thread, with the time left: an approval shows the page it is about, **Review** (opens the browser) and Deny / Allow (a high-risk one asks twice); a code or a password has its masked field and **Open the browser** to do the step by hand; a choice lists its options. Answering needs `runs:write`. After you answer, the card becomes one line ("Allowed", "Provided", "Sent"); a request answered elsewhere, cancelled or expired says so in its place. A secret goes to the agent's browser and nowhere else: it is not in the thread, and the line says only "Provided".
- **Sign-ins.** When a site needs you to sign in, the agent asks for your username and password in one card in the thread (**Sign-in needed**: "Username or email", "Password", **Sign in**), types them itself and carries on. Your phone's password manager can fill the card. A code the site then sends to your phone is a second card. You are not sent to the remote browser to sign in. The password and the code go to the machine that types them: they are not stored by the console and no AI model sees them. When the site shows a code to scan (a sign-in QR code, a number to match in an app, Chrome's "use a phone or tablet" passkey code), the card shows a live picture of it to scan from your phone, with the site's name in a warning; the picture is taken by the console when you look at it and never stored. Chrome's passkey code needs your phone near the machine, with Bluetooth on. The agent asks you to take over the browser only for what cannot be typed or scanned for you (a passkey on that machine or a security key, a puzzle it cannot pass), or when you decline to sign in.
- **Remember me.** When the site offers to remember the sign-in or the device ("Keep me signed in", "Trust this device"), the card shows that option in the site's words, ticked by default; untick it if you'd rather not. The agent sets the site's box the way you chose. The site then keeps you signed in, in that browser profile, so the next job on it usually does not ask.
- **When you are away.** A chat run's notifications (the request, its reminders, "Run finished") open the chat instead of the Inbox, and their buttons (Approve, Stop run, Remind me in 15 min) work as before. While that chat is open and in front, no notification pops for it. The Inbox still lists the request, with an **Answer in chat** link, and it can be answered there too.

- **Save as task.** When a run succeeded, its result card has **Save as task** (needs `tasks:write`). The assistant writes a short name and a standalone goal from the whole conversation: your request, what you clarified, what worked. The task form then opens with that draft, the chat's machine, profile, policy, allowed sites and purchase confirmation already filled in. Nothing is saved until you press Save, and you can change anything first. You can also just ask ("save this as a task"): the draft then appears as a card in the thread with **Review and save**. Once saved, the thread gets a line with a link to the task. If no model answers, the draft is the run's own goal, so you still get a form to edit. A code or a password you entered is never part of a draft.

- **Steer a job while it works.** While a run is live, the message field reads **Add something for the agent**. What you type there ("use the 7:30 showing instead") is passed to the working agent, which reads it at its next step: your message shows **Queued for the agent**, then **Seen by the agent**, or **Not seen: the job had ended** when the run finished first. Guidance is advice, not a permission: it cannot add an allowed site or skip the confirmation before a purchase (those are the chat's settings). "Stop" stops the run.
- **Follow up.** After a run has ended, asking for more starts a new run in the same browser profile, so sign-ins hold. The new run is told the previous job's goal and how it ended, so "now book it" is enough.

### Inbox

**Inbox** (`/inbox`) is where an agent's questions wait for you. The number of pending questions is on the Inbox entry of the navigation (rail, bottom bar and user menu) and in the tab's title ("(2) Hexactra Console"). A notification about a question opens the Inbox with that question first; `/inbox/q/:id` shows one question on its own.

| On a desktop | On a phone |
|---|---|
| ![The Inbox: a code request from a run and a high-risk confirmation, on a desktop](docs/images/inbox-desktop.png) | ![The Inbox: a code request from a run and a high-risk confirmation, on a phone](docs/images/inbox-phone.png) |

Each request is a card: what kind it is, how long you have ("4 min 05 s left", ticking; at zero the form is replaced by "This request expired."), the prompt, the run or agent that asked, and for a question from a browser a small picture of the page. What you answer with depends on the question:

| The agent asks for | You get |
|---|---|
| Text or a number | A field with its limits (length, range, unit) and a counter. |
| A choice, or several | Full-width rows; "2 of 3 selected" for several. |
| A confirmation | The two buttons the agent named. A high-risk one asks "Are you sure?" first. |
| A code, a password or another secret | One field with an eye button. See below. |
| You to do something in the browser (a CAPTCHA, a sign-in) | **Open the browser**, then **Done**. |

- **A secret is typed, sent and gone.** It goes straight to the agent's browser, which types it into the page; the console never stores it, logs it or shows it again, and the model never sees it. The field's label is "Code", "Password" or "Secret".
- **Show or hide what you type.** The eye button switches between dots and the characters. A one-time code starts shown (typing it blind causes retries); a password starts hidden. A shown value hides again when you send it, when you leave the tab, and after 30 seconds without a keystroke.
- **Decline** is always the last button. Declining a question from a run asks first, because the run cannot go on without an answer.
- **After you answer**, the card says "Sent." and folds away, and the run resumes. If the question was answered on another device or expired meanwhile, the card says so instead of showing an error.
- The list refreshes every 5 seconds without interrupting what you type. Answering needs `runs:write`; with `runs:read` alone you see the questions.

The reference for question types, channels (Android app, CLI, notification buttons, webhooks) and the REST routes is [docs/questions.md](docs/questions.md).

### Tasks

**Tasks** (`/tasks`) lists what your agents do, and when. Each row answers five questions without opening the task: what it does, whether it is scheduled, when it runs next, how the last run went and what it cost in the last 30 days. On a phone each task is a card with the same facts.

| On a desktop | On a phone |
|---|---|
| ![The Tasks list: search, filter chips, each task with its schedule, next run, last run, spend and Scheduled switch, on a desktop](docs/images/tasks-desktop.png) | ![The Tasks list: search, filter chips, each task with its schedule, next run, last run, spend and Scheduled switch, on a phone](docs/images/tasks-phone.png) |

| On the row | What it tells you |
|---|---|
| **Schedule**, **Next run** | The first schedule in words ("Monday to Friday at 09:00", "+2 more" when there are several) and when the task fires next; "Paused" when its schedules are off, "Not scheduled" when it has none. A schedule that failed three times in a row says so. |
| **Last run**, **7 days** | The last run's status and time (a link to the run), the live run while one is going, and the last 7 days by outcome ("12 ✓ · 1 ✗"). |
| **Policy**, **Spend 30 d** | The agent policy and the model it starts on, and the cost of the task's runs in the last 30 days ("≥ $4.20" when a call could not be priced; the tooltip has the number of runs and the average per successful run). The policy shows only to someone who may read agent policies. |

- **Find a task.** Search by name or goal, filter with the chips (Scheduled, Paused, Not scheduled, Failing, Never run), sort by newest, name, last run, next run or spend, and filter by policy once your tasks use more than one. The search, filter and sort are in the address (`/tasks?q=…&filter=…&sort=…&policyId=…`), so a view can be bookmarked or shared. The list loads 50 tasks at a time (**Load more**) and keeps itself current while the page is open.
- **The Scheduled switch.** Off pauses every schedule of the task; on resumes them. That is all it does: a task that is off **still runs** when you press Run, or when it is started through the API, the CLI or MCP, and a run that is going when you switch it off finishes. "Partly paused" means some of the task's schedules are paused and some are not; switching it on resumes them all. A task without a schedule has an **Add schedule** link instead. The switch needs `tasks:write`; without it you see "Scheduled" or "Paused".
- **Run now and Run with….** **Run now** starts a run under the task's own policy. The arrow next to it lists the other policies: pick one to use it for that run only, without changing the task. The list stays where it is, so you can start several tasks; "Run started · View" links to the new run. While a task is running the button reads **Run again** and asks before starting a second run. Running needs `runs:write`.
- **New task** opens the form ([Create a task](#create-a-task)); **Edit** in a task's ⋮ menu opens the same form for that task.
- **The ⋮ menu.** Open ([the task's page](#a-tasks-page)), Edit, Duplicate (a new task that starts as a copy, with its schedules paused), View runs (the task's page, at its runs), and Delete. Delete asks first and says what happens: the task's schedules are deleted, and its runs stay in Runs as one-off runs.

### A task's page

`/tasks/:id` is a task's home: open it from the task's name in the list. It shows what the task does, how it is set up, when it runs next, how its runs have gone and what they cost. The page needs `tasks:read`.

| On a desktop | On a phone |
|---|---|
| ![A task's page: the header with Run now, statistics, the run history, the goal, schedules and configuration, on a desktop](docs/images/task-page-desktop.png) | ![A task's page: the header with Run now, statistics, the run history, the goal, schedules and configuration, on a phone](docs/images/task-page-phone.png) |

- **The header** says when the task runs next and on which schedule ("Next run in 3 h · Monday to Friday at 09:00"), "Schedule paused", or "Runs only when you start it".
  - **Run now** starts a run and opens it; the arrow is **Run with…** another policy for that run only. While a run is going it reads **Run again** and asks first. Needs `runs:write`.
  - The **Scheduled** switch pauses or resumes every schedule of the task, as on the list. **Edit** opens the form; the ⋮ menu has Duplicate and Delete (the page then returns to Tasks).
- **While a run is live**, a banner says what the agent is doing, with **Watch**; when the run waits for you it reads "Needs you", with **Answer** (your Inbox).
- **Statistics** (with `runs:read`) for the last 7, 30 or 90 days:

  | Tile | What it shows |
  |---|---|
  | **Success rate** | Succeeded runs out of those that succeeded or failed; "n/a" when none did. Cancelled runs are not counted. |
  | **Runs** | Runs started in the period. |
  | **Average duration** | Of the finished runs, with the average number of steps; the tooltip has the time 95 % of runs finish within. |
  | **Spend** | The period's model cost ("≥" when a call could not be priced) and the average per successful run. Absent when no run has a cost. |
  | **Last run** | Its status and time; "Stopped: cost budget" or "Stopped: stalled" when a budget or a stall ended it. |

  The chart under the tiles has one bar per day, stacked by outcome (succeeded, failed, cancelled). On a phone it shows the last 14 days. The same numbers are in a table for screen readers.
- **Runs** (`/tasks/:id#runs`) is the [Runs list](#runs-find-filter-and-delete) fixed to this task, with its status tabs, search, filters and delete. **Open in Runs** shows the same runs on the Runs page.
- **Goal**, with a button to copy it.
- **Schedules** (`/tasks/:id#schedule`): each schedule in words with its policy override, when it runs next and its last run.
  - The **Active** switch pauses one schedule; the others keep running.
  - **Edit** and **Add a schedule** open the [schedule editor](#schedules) and save at once, unlike the task form, which saves schedules with the task.
  - **Delete** asks first.
  - A schedule that failed three times in a row carries a warning with a link to its last run. The notification about it opens the page here.
- **Configuration**: the agent policy ("(default)" when the task follows your default; a link to the policy; its tiers and limits) and the model it starts on (both with `agent_policies:read`), the machine (with a warning while it is offline or disabled), the browser profile, the allowed sites, whether it asks before risky steps, and when the task was created and last edited.

On a phone the page is one column in this order: statistics, runs, goal, schedules, configuration. Goal and Configuration fold, and start folded when the goal is long.

### Build a task with AI

Not sure what the form needs? Press **Build with AI** on Tasks or on New task (a goal you passed as `?goal=` becomes your first message). The task builder asks one question at a time, with answers you can tap, and suggests defaults: what must be true at the end, which sites and accounts, what changes between runs (each becomes a `{{parameter}}`), what to keep (outputs), the guardrails (confirm before purchases, saved logins, details and cards), when it runs and which policy. **Task so far** beside the thread (a tab on a phone) fills in as you answer, with what is still open; you can edit it there too. Say **create** or press **Create task**: the task form below opens with every field and the schedules filled in, and a warning for anything it could not carry over. **Save** is the only way the task is created. The builder never runs a job, saves a task or reads your accounts, and it never asks for or keeps a password, a code or a card number. Details: [docs/task-builder.md](docs/task-builder.md).

| On a desktop | On a phone |
|---|---|
| ![The task builder: the conversation beside "Task so far", on a desktop](docs/images/task-builder-desktop.png) | ![The task builder's conversation on a phone](docs/images/task-builder-phone.png) |

### Create a task

A task is created at `/tasks/new` and changed at `/tasks/:id/edit`. Both are one form with five sections, read top to bottom, and **Save** stores everything in one step. Both pages need `tasks:write`.

| On a desktop | On a phone |
|---|---|
| ![The task form: what the agent should do, where it runs, model and budget, safety and schedule, on a desktop](docs/images/task-form-desktop.png) | ![The task form: what the agent should do, where it runs, model and budget, safety and schedule, on a phone](docs/images/task-form-phone.png) |

1. **What should the agent do?** A name (up to 200 characters) and the goal (up to 4,000). Say what you want done and what you want back; **Tips** has three reminders.
2. **Where it runs.**
   - **Machine**: any available machine, or one you name. For a named machine, the switch decides whether another machine may take the run when that one is unavailable; a warning shows while the machine is offline or disabled.
   - **Browser profile**: the sign-ins the agent uses. The list holds the chosen machine's profiles (or every profile in the fleet, with how many machines have it). A warning shows when the machine does not have the profile. Without `fleet:read` the profile is typed by name.
3. **Model and budget** (with `agent_policies:read`). The task's [agent policy](#agent-policies): *Default (name)*, a built-in or one of yours. The line under it shows the model the policy starts on and its limits. The policy controls the models and every limit of a run (actions, cost, time); the form has no step, minute or model field.
4. **Safety.** Both are off unless you turn them on.
   - **Allowed sites**: the agent may only visit these sites. Type or paste a site, then Enter, a comma or a space; a pasted address keeps its hostname; `*.example.test` covers every subdomain. Empty allows any site.
   - **Ask me before purchases and other irreversible steps**: the agent pauses and asks in your Inbox.
5. **Schedule.** **Add a schedule** opens the [schedule editor](#schedules) in the form (up to 10 per task). Schedules are saved with the task: a new task and its schedules are created together, and on an existing task an added, changed or removed schedule takes effect only when you save. A removed schedule shows "will be removed when you save" with **Undo**.

### Accounts and deliveries in the form

Two more sections of the task form (E39.10, #607) are folded until you use them and say in one line what they hold. They need `connections:read` and `runs:read`; without `runs:write` they are read-only.

- **Tools and accounts.** Nothing to choose (E50.17): one read-only line, "The agent can use everything you switched on in Accounts and tools: …", with a link. Every task and chat can use each account you connected, at the capabilities you switched on, and each MCP tool you set to read or write; to keep the agent away from one, pause it or switch a capability off on the Accounts and tools page. The agent still asks before it sends or changes anything unless you told it not to ask again. A job your accounts can do opens no browser (the `needsBrowser: auto` default of E39.7). **Chat settings → Tools and accounts** shows the same line. The approval card a connection call asks shows what the server built: for an email the From, To, Subject and a preview with **Show all**; for an event the title, time, attendees and "They will be notified"; for a row the file and the cells. **Don't ask again** offers *these people* or *anyone at their domain*, never anyone. Approvals that wait on you from an unattended run are in their own group in the Inbox, and a run page names the account for each step ("Sent an email from Personal to 1 person").
- **Notify me and send results** (named **Where the result goes** before E58.5, #1212). **Add a delivery** offers *Email* and *Webhook* first, then, under **More: export without the agent**, *Spreadsheet row* and *Save to a folder*; the section says that the agent can save to a folder or log to a sheet itself when the goal says where ([docs/task-builder.md](docs/task-builder.md#writing-a-goal-that-saves-to-drive-e585)). The editors: *Email* (from the console or one of your mail accounts, to chips with your own addresses offered first, a subject with a menu of details, the PDF, the JSON trace or screenshots), *Spreadsheet row* (an account, a spreadsheet you search for, paste a link to or have created on the first send, and a **column mapping**: one row per column with a header and a source, **Fill from outputs**, and a preview row), *Save to a folder* (Hexactra storage or a folder you browse and create, which files, a file-name template with a live example) and *Webhook* (an https address; its signing secret is shown once when the task is saved). An address that is not yours shows "You'll be asked to confirm this address" and a dialog naming it; you can save the delivery switched off instead. **Send a test** sends a clearly marked sample once the delivery is saved; move up and move down reorder. Nothing is created until you press **Save**: deliveries are saved after the task, and a delivery the server refuses is explained and the task stays saved. A delivery whose account lacks the permission says so and offers **Allow this account to …**. For a Google account with the narrow `drive.file` permission, **Choose from Google Drive** opens Google's own file picker (the script loads only then; [docs/connections.md](docs/connections.md#choosing-files-the-picker-e3910)).
- **Keep a record of each run** (the empty state of the deliveries section) is a three-step guide: what to capture, email me the report, add a row to a spreadsheet. It only fills the form with the outputs and two deliveries; you still save.

**The car-loan example**, the owner's original use, from start to the monthly run. Pay the car loan on a schedule, keep the evidence, tell me, and file a row.

1. **Connect an account** once: Settings → Accounts and tools → connect Google or Microsoft, name it ("Work"), switch on Mail (read and write) and Documents (read and write). **Test** passes for each switch.
2. **New task.** Name "Pay the car loan"; the goal has one blank, `{{Amount}}` (a money parameter), and your saved login and the payee details are saved values or [saved logins](docs/secrets.md), so a run asks for one thing: the amount.
3. **Tools and accounts:** nothing to do: *Work* is switched on, so every task can use it. (The agent still asks before it sends or changes anything.)
4. **Outputs** (what the agent must return): *Amount paid* (money), *Confirmation number* (text), *Payment date* (date), *Remaining balance* (money).
5. **Notify me and send results** (or the guided **Keep a record of each run**): an **email** to yourself with the PDF report (its screenshot of the confirmation is masked); a **spreadsheet row** in a new "Car loan log" spreadsheet, one column per output through **Fill from outputs**, with the run id last; and a **folder** delivery that saves the PDF and the JSON trace. **Send a test** for each.
6. **Schedule:** day 1 of the month at 09:00. **Save.**
7. **Each month** the run appears in Runs. If a payment needs your approval, a request waits in your Inbox (unless you told it not to ask again for that site and amount). When the run ends, the **email** arrives with the four outputs and the PDF, the **spreadsheet** has one new row, and the **folder** has the files. The run page's **Deliveries** block says where each went, with **Retry** for one that failed; a failed delivery never fails the run. The task page and list show chips ("3 deliveries"), and Settings → Accounts and tools shows what each account is used for and its recent activity: the operation, the time and the run, never content.

What stops the agent from mailing your bank details to a stranger is in [docs/security-connections.md](docs/security-connections.md), including what it does not stop; whether this works end to end on your own accounts is the eleven-step checklist in [docs/acceptance-connections.md](docs/acceptance-connections.md).

![The task form with the accounts and deliveries sections open, on a phone](docs/images/task-form-accounts-phone.png)
![A run's page with account steps, outputs and deliveries, on a desktop](docs/images/run-connections-desktop.png)

**Tasks with parameters.** A goal can hold named blanks: `Send ${{Amount}} today to {{Phone Number}} using Zelle … ending in {{Account Last 4 Digits}}`. Each `{{Name}}` becomes a parameter with a type (text, number, money, date, choice, phone, email), a default (a value, or one of your memories) and optionally *sensitive* (asked every time, typed by the browser, never stored). Give `Phone Number` and `Account Last 4 Digits` defaults and running the task asks one thing: the amount. Every missing value is asked at once, in one form, before the browser opens; schedules keep their own values. The rules, the API and the CLI (`hexactra tasks run Zelle --input amount=25`) are in [docs/api-tasks-runs.md, "Tasks with parameters"](docs/api-tasks-runs.md#tasks-with-parameters).

**Batch runs.** Run a saved task once per row of values, one run after another: "text Ana, Luis and Marta that dinner moved to 7, each in a personal tone" in a chat becomes one batch of three runs of your `Send a text` task, and you review every row before the first one starts. On the task page, **Run for several** takes a table (paste rows from a spreadsheet); the CLI takes a file (`hexactra tasks run "Send a text" --rows people.csv`). Each row is an ordinary run with its own approvals; Stop on any of them stops the batch. [docs/api-tasks-runs.md, "Batches"](docs/api-tasks-runs.md#batches), [docs/chat.md, "Batches in a chat"](docs/chat.md#batches-in-a-chat). Checked with scripted tests, not on a real node.

In the form (#556):
- **The goal is Markdown** (#1256). Above it, **Text**, **Formatted** and **Preview** show the same text three ways: **Text** is the plain field (with a formatting bar that writes Markdown around the selection: bold, italic, heading, lists, link, code); **Formatted** is a rich editor where bold, lists and links look as they will; **Preview** is the goal rendered, each `{{Name}}` a chip. Switching views never changes the goal; the formatted editor writes back only when you edit in it, and a `{{Name}}` always comes back exactly as typed. The view you chose is remembered in this browser. The task page and the run page's **Goal** show the goal formatted, with the same renderer: no HTML is rendered, a link opens in a new tab, and an image is shown as a link (nothing remote loads). The agent reads the same Markdown text as before; nothing changes in the API.
- The goal draws each `{{Name}}` as a token while you type; it stays one plain, labelled text area. A malformed placeholder is underlined with the reason. **Insert parameter** asks for a name and puts `{{Name}}` at the caret. A preview line under the goal shows it with the saved values filled in, masked.
- A **Parameters** section lists one row per placeholder, in order: label, type (Text, Number, Amount of money, Date, Choice, Phone, Email), Required, the options of a choice, and how it gets its value: **Ask every time**, **Always use this value**, or **From a memory** (a memory and one of its values, e.g. "My wife → phone"; shown with `memories:read`). **Sensitive** replaces those with "Asked every time, never stored". Help text, and under **More** a minimum, maximum and maximum length. Removing a placeholder from the goal removes its row with **Undo**. A server problem with a parameter shows on its row.
- **Run now** on a task with a value still missing opens a dialog (a bottom sheet on a phone) with one typed field per missing value and the saved ones under "Using saved values", each with **Change** for this run. The last values you typed for the task are offered as suggestions, kept in this browser only and never for a sensitive parameter. A sensitive value is asked in a secure field when the run starts. A task with nothing missing starts at once.
- A schedule's editor has **Values for this schedule** for each parameter without a saved value; an active schedule cannot be saved while a required one is missing. A run started elsewhere (a schedule, the API, an AI app, the chat) without every value waits on one **A few details to start** card in the Inbox and the chat.
- The run page shows an **Inputs** block under the goal: each value masked, and where it came from (you entered, saved value, from a memory, schedule).

**Task outputs.** A task can name the values its runs must return: `Amount paid` (money), `Confirmation number` (text), `Paid on` (date), `Remaining balance`. The agent has to give them when it finishes; the server reads each by its type (`$1,234.50`, `March 25, 2026`), asks the agent again (twice at most) for a missing required one or one that does not parse, and keeps the values on the run with `outputsComplete`. They are shown in an **Outputs** block on the run and in the chat's result card, in a table of the last runs on the task page, in the webhook (`runs.run.finished`), the JSON trace and the PDF report, and in MCP's `run_status` and `run_wait`. A *sensitive* output reads `[hidden]` everywhere. `hexactra tasks outputs <task> --csv` writes the history for a spreadsheet. The rules, the API and the clients are in [docs/api-tasks-runs.md, "Task outputs"](docs/api-tasks-runs.md#task-outputs).

In the form (E39.5):
- An **Outputs** section lists one row per output: label, type (Text, Number, Amount of money, Date, Date and time, Yes or no, Web address, Choice), Required, Sensitive and *What to look for* (the agent reads it). **Add an output**, move a row up or down, or remove it; under **More** the key (derived from the label, used in exports, webhooks and the API) can be edited. A scheduled task with no outputs shows "Add outputs to keep a record of each run."
- A finished run's page shows an **Outputs** block under its result (the same block is in the chat's result card): each label and value, "Not found" with the reason for a missing one, `[hidden]` for a sensitive one. The task page has an **Outputs** table of its last runs (a card per run on a phone, **Show older runs** for more). **Save as task** in a chat proposes outputs from what the finished run reported; you review each row before saving.

**Export and import a task** (#1257, [docs/api-tasks-runs.md](docs/api-tasks-runs.md#export-and-import-a-task-1257)). A task's **⋮** menu has **Export**: a JSON file with its goal, parameters, outputs, allowed sites, settings, policy, schedules and deliveries, never a secret, a token or an id of this console. **Import** on the Tasks page loads such a file as a new task (a name you already use gets " (imported)"), with its schedules and deliveries switched off; a summary says what to check, what was left out (a policy, memory or account not found here by name) and shows a webhook's new signing secret once. CLI: `hexactra tasks export <task> [-o file]`, `hexactra tasks import <file>`.

**Deliveries after a run** (E39.6, [docs/deliveries.md](docs/deliveries.md)). A task can send its result where you said when a run ends, without you doing anything: an **email with the PDF report**, a **signed webhook** with the run's fields, a **row in a spreadsheet** (through a connection) and **files saved to a folder**. A job reads the finished run and your settings and sends; the model is not in that step, so nothing a page said can change a recipient or a destination. Recipients and destinations are fixed when you set the delivery up; an address that is not yours must be confirmed by you once, and its owner is told and can stop the emails. Attachments are always the masked report; a sensitive output reads `[hidden]` unless you set that delivery to carry it. Each delivery is sent once, retried up to five times for a rate limit or a network error, and a failure never changes the run: the run's page lists what was sent, with a **Retry**. Set up in the form's **Where the result goes** section (E39.10, [below](#accounts-and-deliveries-in-the-form)) or through `POST /api/tasks/{id}/deliveries`; `hexactra tasks deliveries list|test` and `hexactra runs deliveries <run>`.

- **Save and run now** (with `runs:write`) saves, starts a run and opens it.
- A value the server refuses is shown on its field, and the form scrolls to it.
- Leaving the page with unsaved changes asks first.
- `/tasks/new?goal=<text>` starts with that goal; `/tasks/new?from=<task id>` starts from a copy of that task, with its schedules paused.
- On the edit page, **Danger zone** deletes the task (its schedules go with it; its runs are kept).

### Schedules

A task runs on a schedule you build in the schedule editor (in the [task form](#create-a-task) and on [a task's page](#a-tasks-page); a task without a schedule has an **Add schedule** link on the Tasks list). You do not need to know cron: choose how it repeats, and the editor says in words what that means and lists the next five runs before you save.

| On a desktop | On a phone |
|---|---|
| ![The schedule editor: Weekly, Monday to Friday at 09:00, with the next runs, on a desktop](docs/images/schedules-desktop.png) | ![The schedule editor: Weekly, Monday to Friday at 09:00, with the next runs, on a phone](docs/images/schedules-phone.png) |

| Repeats | What you choose |
|---|---|
| **Minutes** | Every 5, 10, 15, 20 or 30 minutes. |
| **Hourly** | Every 1, 2, 3, 4, 6, 8 or 12 hours, at a minute of the hour. |
| **Daily** | One to four times a day. Times in one schedule share the same minute (09:00 and 17:00); for 09:00 and 17:30, add a second schedule. |
| **Weekly** | The days of the week (with the presets Weekdays, Weekends and Every day) and one time. |
| **Monthly** | Up to five days of the month and one time. A month without day 29, 30 or 31 is skipped; "last day of the month" is not available. |
| **Advanced** | Any 5-field cron expression (`minute hour day-of-month month day-of-week`), for what the builder cannot say. |

- **The 5-minute minimum.** A schedule cannot run more often than every 5 minutes; the editor does not offer less, and an Advanced expression that does is refused.
- **Time zone.** A schedule runs in your profile time zone (Settings → Profile). **Change** picks another zone for that schedule. Changing your profile later does not move the schedules you already have: the editor shows that a schedule's zone differs from your profile, with a button to use your profile's.
- **If the previous run is still going**, the schedule skips that run (the default) or starts another one anyway.
- **Policy override.** A schedule's runs use the task's agent policy unless you choose another for that schedule.
- **Active or Paused.** A paused schedule keeps its settings and does not run.

What is stored is always a 5-field cron expression, so the CLI, the SDK and MCP read and write the same schedules. An agent can check an expression before saving it with the `schedule_preview` MCP tool, and the SDK has `hx.schedules.preview`. A schedule the builder cannot show (for example one made with `hexactra schedules create`) opens in Advanced, unchanged.

### Runs: find, filter and delete

`/runs` lists every run, newest first, 50 at a time (**Load more**, or scroll to the end). It stays usable with thousands of runs: the API filters, searches and pages ([docs/runs.md](docs/runs.md)), and the page never loads everything.

| On a desktop | On a phone |
|---|---|
| ![The Runs page: status tabs with counts, search and filters, and the list, on a desktop](docs/images/runs-desktop.png) | ![The Runs page: status tabs with counts, search and filters, and the list, on a phone](docs/images/runs-phone.png) |

- **Status tabs** with the number of runs in each: All, Live, Needs you, Paused, Succeeded, Failed, Cancelled. A paused run counts as live and under Needs you. Beside them, how many runs match and what they cost ("≥" when a call could not be priced).
- **Search** looks in the goal and the short title. **Filters**: task (or "One-off goals"), trigger, started by (Console, CLI, Schedule, any AI app, or one app), a date range (Today, 7, 30 or 90 days, or two dates, cut in your profile time zone), "Stopped by" (Budget, Stalled, Error, No model; on the All and Failed tabs) and policy. On a phone they are behind the **Filters** button.
- **Every filter is in the URL** (`?view=failed&q=invoice&trigger=schedule&from=2026-11-01`), so a filtered view can be bookmarked or sent, and survives a reload. Active filters show as chips; **Clear all** removes them.
- **Each run** shows its status (with the reason a failed run stopped), its **short title** on one line (E55.4; a run without one shows the start of its goal), task, trigger, steps, when it started, how long it took, its cost, and what a running one is doing right now. The list refreshes the live runs every 5 seconds while the tab is visible.
- **The ⋮ menu of a run:** Open, Run again, Run again with… (another policy), Export PDF, Export JSON ([A run's page](#a-runs-page)), Cancel (a live run) and Delete (a finished run). "Run again" keeps the original policy only when it was chosen for that one run. For a run that carried out a step you confirmed (a payment, an order), "Run again" asks first, because it may do it twice ([docs/chat.md](docs/chat.md#after-a-step-you-confirmed)).
- **New run** (top right) starts a one-off goal: the goal, the browser profile, the machine and the policy. `/runs?new=1` opens the page with this dialog.

**Deleting runs** needs the `runs:delete` permission (contributors and organization administrators have it).

1. Tick the runs (on a phone, press **Select** first). The box in the header ticks every loaded run.
2. To delete more than what is loaded, choose **Select all N finished runs that match**: the delete then goes by the current filter, not by a list.
3. Press **Delete** in the bar at the bottom and confirm. More than 100 runs asks you to type `delete`.

A run's steps and answers are deleted with it, and its cost and stop reason leave the task's spend and the alerts. This cannot be undone. A run that is queued, running, waiting for you or paused is never deleted: cancel it first. More than 500 runs are deleted in the background; the page says so and refreshes when it is done. One run can also be deleted from its own page (`/runs/:id`, **Delete**).

For code: the list is `RunList` (`apps/web/src/components/RunList.tsx`) over the `useRunList` hook (`useRunList.ts`); `<RunList scope={{ taskId }} />` is the same list fixed to one task.

### Pausing a run

**Pause** holds a running job: it finishes the step it is on, then nothing happens (no actions, no model calls, no time counted against its budget) and its browser stays exactly where it is, so you can look at the page, take over the desktop, and **Resume** when you are ready; the agent then looks at the page again before it acts. Pause sits beside **Stop** in the chat's browser pane and on the run page, and works in words in the chat ("hold on", "continue"). A paused run never resumes by itself: you get one notification after an hour, and a run paused for more than 72 hours (`runs.maxPausedHours`) is cancelled. `hexactra runs pause <id>` and `runs resume <id>`, and the MCP tools `run_pause` and `run_resume`, do the same. Details: [docs/runs.md](docs/runs.md#pause-and-resume-e382).

### How a run is driven

**Under the hood.** One agent loop drives every run: the console's goal runner (the Rust planning loop that used to sit in the fabric is gone, so there is one place where the agent's behaviour is defined). It is two workspace packages the API hosts, `@marinoscar/hexactra-agent` (the generic harness: loop, tool registry, gates, budgets, checkpoints, ports) and `@marinoscar/hexactra-browser-agent` (the browser and desktop tools, the site and risk gates, vision), with the console's own bindings in `apps/api/src/runner/host/`. Every tool call goes through one wrapper, `executeTool`, so **Stop and Pause are checked before the next action and nothing bypasses them or the gates**; an action that can commit something (a payment, an order, a message) is **recorded as an intent before it is sent**, and when a worker dies before its result is known the step is `unknown`, is never repeated, and the owner is asked again. Every job of a run is one OpenTelemetry trace with a span per model call and tool call (telemetry, not the audit trail). A replay suite of scripted scenarios (`npm run scenarios --workspace=api`, run in CI) checks a change to a prompt, a tool or a gate against these rules before it ships. To measure a change on the real product (real Chrome on a node, real models), run a **benchmark**: Administration → Benchmarks or `hexactra benchmarks run --policy builtin:economy --policy builtin:thorough --wait` runs the built-in challenge suite under each policy, grades every trial from the challenge site's own state, and reports success, reliability, speed, tokens and cost per policy, with a comparison against an earlier benchmark ([docs/benchmark.md](docs/benchmark.md)). The chapter for engineers and agents, including how to add a tool: [docs/runner.md](docs/runner.md); measuring all of it on a deployed stack: [docs/runbooks/run-harness-acceptance.md](docs/runbooks/run-harness-acceptance.md).

### A run's page

`/runs/:id` is headed by the run's **short title** (E55.4, [docs/runs.md](docs/runs.md#the-short-title-e552-1095)); without one, by its task's name, and without a task by the start of its goal. The whole goal is the **Goal** section under the heading: three lines, then **Show more**. The header's back link goes to the run's task, or to Runs. On a phone or a tablet the secondary facts (the policy and model, the inputs, the memories and skills used, the saved logins and details used, the trace id) are behind one **Details** header, closed until you press it (E55.6); its header says what is inside. An error, a card payment with its amount warning, and "this could have used your account" are never folded. On a desktop everything is on the page. It tells the story of one run without leaving the console (#544): what it did, what it asked you and what you answered, what you added in the chat, and the masked picture of each key moment.

| On a desktop | On a phone |
|---|---|
| ![A run's page: the steps with two questions and their answers, the owner's guidance, a confirmed step and the thumbnails of the key moments, on a desktop](docs/images/run-trace-desktop.png) | ![A run's page on a phone, with Export in the sticky bar](docs/images/run-trace-phone.png) |

- **Questions.** A step where the agent asked you shows the full question (masked), a chip for its kind (Confirmation, Sign-in, Code, Choice) and the answer under it: "Allowed · from the chat · 12:41 PM · waited 38 s", "Declined", "Provided (not recorded)" for a code, password or sign-in (the value is never kept), or "Expired". A question still waiting links to its card.
- **Your guidance.** What you typed in the chat while the run worked reads "You added: …".
- **Confirmed steps** carry a "Confirmed by you" marker.
- **Pictures.** A step with a stored picture shows a thumbnail with its moment ("The screen when the agent asked", "After the confirmed step", "When it stopped", "Final screen") and how many areas were masked. Pressing it opens a lightbox: the full picture, previous and next across the run (or the arrow keys), Escape to close, pinch to zoom on a phone. **Pictures** above the steps shows only the steps with one. A picture that cannot be loaded shows a neutral placeholder; a run without stored pictures (recorded before #541, or with storage off) says "This run has no stored pictures."
- **Export.** The **Export** button (in the header; below 900 px in the sticky bar at the bottom) offers **PDF report** and **JSON trace**, and **Include screenshots** (on by default, remembered in this browser). Sensitive data is masked in both, but pictures can still show personal details: turn them off before sharing a file outside. A live run's file is marked partial. The same Export is on the chat's result card (beside **Open run**) and in a run's ⋮ menu on the Runs page (**Export PDF**, **Export JSON**). It needs `runs:read`; a file too large with its pictures says so and suggests turning them off. The files: [docs/runs.md](docs/runs.md#the-run-page).

![The lightbox: one key moment's masked picture with its caption, step and position, and the previous and next buttons](docs/images/run-trace-lightbox-desktop.png)

For code: the timeline is `RunTimeline` (`apps/web/src/components/RunTimeline.tsx`; `runId` turns on the pictures, `RunPictures.tsx`), its wording is `runTrace.ts`, and Export is `RunExport.tsx` over `exportRun` (`apps/web/src/api.ts`).

### AI apps

**Settings → AI apps** (`/settings/ai-apps`, `connected_apps:read`) lists ChatGPT, Claude and the other AI apps connected to your account with OAuth: what each may do (the scopes in words; the risky ones in warning colour), when it was connected and last used, its runs and spend over 30 days, and a **Paused** switch. An app's page has its limits (its default policy, the policies it may choose, the sites it may visit, runs at once, runs and spend per day, always ask before purchases), the runs it started, and **Disconnect**. Every run shows who started it (**Started by**: Console, CLI, Schedule, or the app by name), and the Runs page filters by it.

**Connect an AI app** (`/settings/ai-apps/connect`) first checks that an app can connect at all (sign-in for AI apps on, a public HTTPS address, the app's host allowed; each problem says who fixes it), then gives the console's MCP URL to copy and the steps for ChatGPT, Claude, Claude Code or another MCP client. Administrators cap every app, switch them all off at once, set the rate limits and the sensitive sites, and see every user's apps and their activity in **Administration → AI app limits**. An app's page has its **Activity** (every tool call, without what was typed or read) and **Ask me before its sensitive browser actions** (on by default). From the CLI: `hexactra apps list|show|pause|resume|disconnect|limits|check|activity`, `hexactra runs list --app <app>` and, for an administrator, `hexactra mcp status|disable|enable`. Details: [docs/mcp.md, Per-app limits](docs/mcp.md#per-app-limits) and [On the public internet](docs/mcp.md#on-the-public-internet-limits-kill-switch-approvals-audit). Putting the console on the internet for ChatGPT and Claude: [docs/runbooks/public-exposure.md](docs/runbooks/public-exposure.md); the threat model: [docs/security-hosted-clients.md](docs/security-hosted-clients.md).

| On a desktop | On a phone |
|---|---|
| ![AI apps: ChatGPT and Claude Code with what each may do, last use, 30-day runs and spend, and the Paused switch, on a desktop](docs/images/ai-apps-desktop.png) | ![Connect an AI app: the preflight, the ChatGPT tab with the MCP URL to copy and the steps, on a phone](docs/images/ai-apps-connect-phone.png) |

### Run history and retention

Run history does not grow without limit: each user has a retention rule, and a nightly job deletes the finished runs that fall outside it. Set it at **Settings → Cost and history → Run history**.

**What a run keeps, and storage sizing.** Each run records its steps, the questions it asked and the answers given, the owner's chat guidance, and masked screenshots of its key moments (#541, [docs/runs.md](docs/runs.md#what-a-run-records)): 5 to 15 images per run, at most 40, about 150 kB each, in object storage under `runs/<userId>/<runId>/`. Plan about 1.5 MB of storage per run kept (1,000 kept runs ≈ 1.5 GB). Without the storage slice no image is taken and everything else is still recorded. Images go with their run.

| On a desktop | On a phone |
|---|---|
| ![Settings, Run history: the three limits, the preview of what would be deleted, Save and Apply now, on a desktop](docs/images/run-history-desktop.png) | ![Settings, Run history: the three limits, the preview of what would be deleted, Save and Apply now, on a phone](docs/images/run-history-phone.png) |

**By default, finished runs are kept for 90 days.** This applies to every user who has not chosen a rule, including users who existed before this feature.

The rule has three limits. A run is deleted when either of the first two says so:

| Limit | Meaning | Default |
|---|---|---|
| Keep runs for N days | A finished run is deleted N days after it finished. **Forever** switches this off. | 90 |
| Keep only the latest N runs of each task | Only the newest N finished runs of each task are kept. Runs started without a task count together as one group. | no limit |
| Keep failed runs longer | A separate number of days for failed runs. Empty: the same as the first limit. | empty |

What retention never deletes:
- a live run (queued, running or waiting for a person);
- a run with an unanswered question;
- a run that finished less than 24 hours ago. This floor is longer when an enabled alert rule looks further back at runs (its `windowHours`), so retention never empties a window an alert is counting.

How it runs:
- **Nightly.** The `browser.runs.retention` job is enqueued at 03:20 server time and deletes through the same service as [deleting runs](docs/runs.md#deleting-runs): steps, questions and stored screenshots go with the run.
- **The first-night notice.** A user who never chose a rule is told once, in a notification, before the default deletes anything. Nothing is deleted for them that night; deletion starts the next night. Saving a rule on the page counts as choosing: no notice is sent.
- **The preview.** The settings page shows how many runs the rule would delete, their recorded spend and the oldest run that would be kept, before you save.
- **Apply now.** Applies the saved rule at once, after a confirmation that names the count.
- **Run recordings.** A run's video has its own retention, set in Administration → Retention → **Run recordings**: deleted after 30 days by default, or kept indefinitely; the nightly job `browser.recordings.retention` enforces it, and deleting a run deletes its video ([docs/recordings.md](docs/recordings.md)).
- **Agent files.** A file the agent holds (a download, a file you gave it) is temporary: deleted 24 hours after it was stored by default. **Files** (`/files`, in the rail; in the user menu on a phone) lists them with their source, the run or chat they came from and the time left, and is where you download, delete or add one; a run's page has the same list for that run ([docs/files.md](docs/files.md#the-files-page)). The hours, the largest file and the storage per owner are set in Administration → Retention → **Agent files**; the hourly job `agent.files.retention` enforces them, a file past its hours cannot be read even before the job ran, and deleting a run deletes its files ([docs/files.md](docs/files.md#retention)).
- **The administrator's limit.** Administration → Retention → **Run history limit** sets the most days any user's runs are kept. A longer rule, or Forever, is cut to it when the job runs; the user's page says "Capped at N days by your administrator".
- **Task spend.** A task's spend covers 30 days. With fewer than 30 days kept, it only reflects the runs that remain.
- **What goes with a run.** Deleting runs, by hand or by retention, removes their cost and stop-reason history from task spend and from alert counts. There is no undelete: a run that is gone comes back only from a [database backup](docs/runbooks/run-retention.md#recover-from-a-rule-that-deleted-too-much).
- **From the CLI.** `hexactra runs delete --older-than <days>` deletes once, by age; the standing rule is set on this page.

Operators: [docs/runbooks/run-retention.md](docs/runbooks/run-retention.md). The API: [docs/runs.md](docs/runs.md#retention).

### On a phone, a tablet and a desktop

Every page above works at any width, and none scrolls sideways. On a phone the bottom bar has **Chat, Tasks, Runs and Inbox** (Files, Fleet, Settings and Administration are in the user menu), tables are cards, a page's main action stays in reach, and filters fold behind a **Filters** button. The breakpoints, what is pinned where and how it is checked (`npm run ui:screens`) are in [Responsive rules](#responsive-rules).

## Layout

```
apps/api/          NestJS API: src/platform/ binds the packages (slices/ + one folder per optional slice), src/<feature>/ one folder per Hexactra feature
  prisma/          fragments/ (your models), schema/ (GENERATED), migrations/, platform.lock, seed.ts
apps/web/          React app: App.tsx (routes, the packaged shell), slices/ (one file per optional slice), config/ (the two settings registries, the navigation), theme.ts, pages/, ui/ (the UI kit), types/ (the API shapes pages share)
apps/cli/          the CLI: createCli() with this app's identity
packages/hexactra-agent/          @marinoscar/hexactra-agent: the generic agent harness (loop, tools, gates, budgets, checkpoints, ports); built to dist/, imported by the API
packages/hexactra-browser-agent/  @marinoscar/hexactra-browser-agent: the browser and desktop tools, the site and risk gates, vision
packages/shared/   identity.json: the ONE identity source (name, repository, CLI name, colours); slices.json: the ONE slice manifest
infra/             platform fragments GENERATED by platform-infra sync, plus your app.* overlays
scripts/rename.mjs rebrand this app (identity.json plus the few literal targets)
```

## UI kit

`apps/web/src/ui/` is the console's own set of building blocks (it never goes into a platform package). **Pages compose the kit; a new destructive action uses `useConfirm()`.** Import from `../ui`:

| Export | Use it for |
|---|---|
| `PageContainer` | The frame of every page: `width="narrow"` (forms, the inbox), `"default"` or `"wide"` (lists, dashboards). |
| `PageHeader` | The title (`h1`), an optional `back` link, `actions` and the `primary` action. Below 600 px the secondary actions collapse into one "More" menu and the primary stays visible. |
| `StatusChip` | A run status as colour, icon and words, with a budget or stall stop appended ("failed · cost budget"). `STOP_REASON_LABEL`, `isLive(status)`, `isTerminal(status)`. |
| `useConfirm()` | `if (await confirm({ title, body, confirmLabel, destructive: true })) ...`. Resolves `false` on Cancel, Escape and a backdrop click. `requireText` makes the user type a word first. `ConfirmProvider` is mounted once in `App.tsx`; a page test wraps the page in one. |
| `EmptyState`, `ErrorBanner`, `ListSkeleton`, `CardSkeleton` | Nothing to show, a failure (`role="alert"`), and the first load. |
| `ResponsiveList` | A table at 900 px and up, cards below. It renders the items it is given: paging stays with the API. `selection.disabledReason` disables one item's checkbox with a tooltip; a column marked `grow` takes the spare width instead of the first; `windowAfter={300}` replaces rows far from the viewport with a spacer once the list is longer than that. |
| `useBreakpoint()` | `{ isPhone, isTablet, isDesktop }` from the theme's breakpoints. |
| `aboveBottomBar()`, `BOTTOM_BAR_HEIGHT`, `APP_BAR_HEIGHT` | The offset of anything pinned above the phone's bottom bar or under the top bar ([Responsive rules](#responsive-rules)). |
| `formatDateTime`, `formatRelative`, `<RelativeTime iso />` | Dates in the **profile time zone** (the one `UserTimeZoneSync` stores), never `toLocaleString()`. An empty or invalid date renders `n/a`. |
| `useApiAction()` | `run(key, fn)` with `busy`, `error` and `clearError` around an API call. |
| `formatCost(usd, known)` | "$4.20", "≥ $4.20" when a call could not be priced, "<$0.01", or `null`. |
| `<AdminSetupHint permission to page action? />` | On an owner page that a deployment setting blocks: "Turn it on in **Administration → page**", a link, shown only to a viewer who holds that admin page's `permission`; anyone else reads the page's own plain reason. Text and a link: it grants nothing (E63.8). |

Rules:

- A page imports shared shapes from `apps/web/src/types/` (`runs.ts`, `tasks.ts`, `fleet.ts`), never from another page.
- No `window.confirm` or `window.alert`.
- Colours come from the theme; a status is never colour only.
- A test that needs a width mocks it with `mockViewport(390)` from `src/__tests__/matchMedia.ts`; without it the kit reads jsdom as a desktop.

## Responsive rules

Every page works on a phone, a tablet and a desktop. The breakpoints are MUI's and nothing reads the user agent:

| Width | Navigation | Layout |
|---|---|---|
| below 600 px (`xs`) | The bottom bar: **Chat, Tasks, Runs, Inbox**. Files, Fleet, Settings and Administration are in the user menu (the avatar). | One column. Secondary actions fold into a menu; tap targets are at least 44 px. |
| 600 to 899 px (`sm`) | The rail, collapsed, with every destination. | One column. |
| 900 to 1199 px (`md`) | The rail. | One column; a run's live frame is capped at 60% of the window height. |
| 1200 px and up (`lg`) | The rail, expanded. | A live run is two panes: the browser on the left, status, budget and timeline on the right. |

- **The phone bar is its own table.** The shell's bottom bar draws four tabs and turns the fourth into "More" when more destinations are visible, so `PHONE_NAVIGATION` (`apps/web/src/config/navigation.ts`) gives it exactly four. A new destination goes in `NAVIGATION`; it reaches a phone through the user menu.
- **The Inbox badge** is the pending-question count from `InboxCountProvider` (`apps/web/src/components/InboxCountProvider.tsx`): the rail, the bottom bar, the user menu and the tab title ("(2) Hexactra Console"). Read it with `useInboxCount()`; do not poll `GET /inbox` a second time.
- **Anything pinned to the bottom** (a sticky action bar, a floating button) takes its offset from `aboveBottomBar()` in `apps/web/src/ui/bottomBar.ts`, which knows the bar's height and the safe area. No page carries its own number. What sticks under the top bar uses `APP_BAR_HEIGHT` from the same file.
- **A page that fills the window** (the desktop viewer, the chat) calls `useShellMainVariant('full-bleed')` and lets the shell size it. The shell draws no banner above such a page: one that is a landing page (the chat) draws `ShellBanners` itself. `useKeyboardInset()` (`src/components/useKeyboardInset.ts`) is what an overlaid on-screen keyboard covers; it is not in the UI kit, whose chunk the Knowledge Graph map shares and the bundle check pins. The shell owns the window's height (`100dvh`); a page never sets its own `100vh`.
- **A table** becomes cards (`ResponsiveList`) or scrolls inside its own container. The page itself never scrolls sideways.

### Checking it: `npm run ui:screens`

`scripts/ui-screens.mjs` opens every route at 360, 390, 768, 900, 1024 and 1440 px (a route may set a window `height`, and `fillsWindow` also fails it when the window itself scrolls), in light and dark, saves a PNG of each under `.ui-screens/` (ignored by git) and fails when a page scrolls sideways (`scrollWidth > innerWidth`), naming the route and the width. It is a local, manual check and **not a CI step**: CI has no stack with data.

The browser runs headful, never headless (AGENTS.md, "MANDATORY: Never a headless browser"). On a machine without a desktop, prefix the command with `xvfb-run -a`.

```bash
# Against the dev stack ("Run it"), signed in:
npm run ui:screens -- --login     # once: sign in in the window that opens; saves .ui-screens/state.json
npm run ui:screens                # http://localhost:3535; --base <url> to change

# Without a stack, against a build of the web app with a mocked API:
npm run build --workspace=web
npm run preview --workspace=web -- --port 4173 &
npm run ui:screens -- --mock --base http://localhost:4173
# Pictures for a document, an issue or a pull request: dark theme, sharp
npm run ui:screens -- --mock --base http://localhost:4173 --schemes dark --scale 2 --only <route name>
```

The saved sign-in holds your refresh cookie: never commit it. A route that needs an id (a run, a task, a host) takes the first one your account has, and a route with nothing to open is listed as not checked, never as passed (`--strict` makes that a failure). To add a page, append one line to `ROUTES` in the script (an optional `action` presses something first, such as the lightbox and the Export menu of `run-trace-lightbox` and `run-trace-export`); a route marked `mockOnly` writes when it is opened (`files-uploads` adds a file) and is never run against a real account; the enabled slices' routes are read from `apps/web/src/slices/`.

In `--mock` mode the answers come from `scripts/ui-screens.fixtures.mjs`, which has data for every page of this app (Home, Inbox, the task list, form and page, the runs list and a run, a run's trace with five pictures, Fleet, Run history, the agent policy pages, Files). A fixture is a value, or a function of the request when the answer depends on it (a list that is an array or a page, the schedule preview). A packaged page whose endpoint is not mocked renders its empty or error state, and the run lists those endpoints.

**Known overflows, all in packaged (platform) pages**, which this app does not edit: `/admin/settings/users` (below 600 px), `/admin/settings/jobs` (below 900 px), `/admin/settings/broadcasts` and `/admin/settings/db-backup` (below 1200 px). They are reported upstream ([EnterpriseAppBase#1176](https://github.com/marinoscar/EnterpriseAppBase/issues/1176), [#1177](https://github.com/marinoscar/EnterpriseAppBase/issues/1177)); until a platform release fixes them the script exits non-zero on those four routes. Every page of this app passes at the five widths in both themes.

## Run it

The API imports the agent packages' built output (`packages/hexactra-*`, `dist/` is git-ignored): after `npm ci`, and after a change in a package, run `npm run build:packages` (harness first, then the browser toolset). The root `build`, `typecheck` and `test` scripts run it for you; `npm run test:packages` runs the packages' own tests and `npm run check:package-pack` dry-runs `npm pack` on both.

Needs Node 24 and Docker.

```bash
git clone https://github.com/marinoscar/hexactra.git
cd hexactra
npm install
npm run setup                    # builds the CLI and writes infra/compose/.env
docker network create devnet     # once per host
cd infra/compose && docker compose -f base.compose.yml -f dev.compose.yml -f devdb.compose.yml up
```

Then, with the same `-f` files, migrate and seed (the API never migrates on startup):

```bash
docker compose -f base.compose.yml -f dev.compose.yml -f devdb.compose.yml exec api npm run prisma:migrate
docker compose -f base.compose.yml -f dev.compose.yml -f devdb.compose.yml exec api npm run prisma:seed
```

Three values nothing can generate go in `infra/compose/.env`: `INITIAL_ADMIN_EMAIL` (your Google account; it is always allowed in and becomes the administrator), `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. The application is at http://localhost:3535.

Checks, as CI runs them (`.github/workflows/ci.yml`):

```bash
npm run platform:check     # installed migrations, composed schema and infra fragments equal the packages'
npm run typecheck
npm test                   # API (with runPlatformConformance), web and CLI
npm run build
npm run test:db --workspace=api   # the whole app against a migrated, seeded PostgreSQL
```

## Add your first feature

Skills (`apps/api/src/skills/`: a user-owned model, a permission pair, a settings namespace, a controller and its card) is a Hexactra feature of the usual shape, and the recordings retention (`apps/api/src/recordings/recording-retention.jobs.ts`) is a job with its cron and Doctor check. Copy their shape; each step below names the package documentation it follows. (The EnterpriseAppBase starter's own sample, My notes, was removed in #1494; it lives on in [the starter's repository](https://github.com/marinoscar/EnterpriseAppBase).)

1. **A model.** Write it in `apps/api/prisma/fragments/<feature>.prisma`, with an `extend model User { ... }` block for the back-relation, then:

   ```bash
   cd apps/api
   npm run db:compose                                    # platform fragments + yours -> prisma/schema/
   npm run prisma:generate
   npm run prisma:migrate:dev -- --name add_<feature>    # your migration sorts after the installed ones
   ```

   A model with a foreign key to `User` is registered in the user-owned data registry with its purge and export policy, and classified in the model ownership registry (`skills.ownership.ts`, registered after the platform's own models by `src/platform/registrations.ts`); the conformance suite, which checks the whole composed schema, fails until it is. Catalog: [`platform-db` extension points](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-db/README.md#extension-point-catalog), [scoped data access](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/core/README.md#extension-point-catalog).
2. **A permission.** Declare it as data (`skills.permissions.ts`), add the map to `app.permissions` in `src/platform/permissions.ts` (the registry and the seed both read it, after the platform's), and put `@Auth({ permissions: [...] })` on every route: there is no global guard, so a route without `@Auth()` is public. Validate every body with zod (`skills.schemas.ts`). Catalog: [identity](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/identity/README.md#extension-point-catalog).
3. **A settings namespace and its card.** Register the namespace before `SettingsModule.forRoot()` (`skills.settings.ts`, imported by `src/platform/platform.ts`); append its card to `apps/web/src/config/adminSections.tsx` or `userSettingsSections.tsx` with the exact permission string its route enforces. Never add a settings page as a tab of another. Catalog: [settings (API)](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/settings/README.md#extension-point-catalog), [settings (web)](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-web/src/settings/README.md#extension-point-catalog).
4. **A job.** Anything that outlives a request is a registered job handler (`RecordingsRetentionHandler` in `recording-retention.jobs.ts`); a `@Cron` only decides whether work is due and enqueues it. A job `type` is permanent once jobs of it exist. Catalog: [jobs](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/jobs/README.md#extension-point-catalog).
5. **A Doctor check.** One read-only provider that registers itself (`RecordingsRetentionDoctorCheck`, same file); it appears at `/admin/settings/doctor`. Catalog: [doctor](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/doctor/README.md#extension-point-catalog).

Then add the module to `apps/api/src/app.module.ts`, its page to `apps/web/src/App.tsx`, and tests beside the skills ones (`apps/api/test/skills.db.spec.ts`).

## Optional slices

The core is always mounted: the API host (the event bus, the platform's app metrics, maintenance mode at `/api/admin/maintenance`, the `{ data }` envelope, request ids, the API reference at `/api/docs`: [host](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/host/README.md)), identity, settings, worker-node credentials, jobs, the Doctor and the data resets (the user Danger Zone at `/settings/danger-zone`, the admin factory reset and organization offboarding: [user-data](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/user-data/README.md)). Everything else the platform ships is an **optional slice**, and **which slices this app mounts is one list**: `enabled` in [`packages/shared/slices.json`](packages/shared/slices.json). The API and the web app both read it, so they cannot disagree.

| Slice | What you get | Requires | Notes |
|---|---|---|---|
| `credentials` | The encrypted credential store (deployment, user and organization tiers) | none | No pages. Needs `SECRETS_ENCRYPTION_KEY`. [README](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/credentials/README.md) |
| `storage` | Uploads (`/api/storage`), profile pictures (Profile page), the storage admin page | `credentials` | Bucket, region and key are set at `/admin/settings/storage`, never in `.env`. [README](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/storage/README.md) |
| `email` | SES and SMTP transports, templates, the email settings page | `credentials` | Set at `/admin/settings/email`. [README](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/email/README.md) |
| `notifications` | The bell and live inbox, preferences, email delivery, **Web Push**, admin broadcasts; the identity notices stop being log lines | `email` | Web Push: an administrator generates a VAPID key pair at `/admin/settings/push`; the service worker is `apps/web/src/sw.ts`, served at `/sw.js`. [README](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/notifications/README.md) |
| `sharing` | Groups, members, invites, grants, link shares and the public `/s` page, and a sample shareable record (`/api/documents`) | `notifications` | A shareable record belongs to an organization, so the sample is a `Document`; the README has the other shapes. [README](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/sharing/README.md) |
| `ai` | The provider gateway (keys at three tiers, models, usage) and its admin and key pages | `credentials`, `storage` | Off until an administrator enables it at `/admin/settings/ai`. Server-side only. [README](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/ai/README.md) |
| `db-backup` | Scheduled and on-demand `pg_dump` to object storage, retention, a guarded restore | `storage`, `notifications` | Needs a direct database connection (no transaction-mode pooler); the API image carries the pinned client. [README](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/db-backup/README.md) |
| `exports` | Signed, expiring exports of a user's or an organization's data | `storage`, `notifications` | `app.export-sources.ts` lists the app's sources (the run dataset). [README](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/exports/README.md) |
| `onboarding` | The welcome dialog, Get started, the administrator's Setup guide, activation metrics | none | A step shows only when the page it links to exists in the enabled slices. [README](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/onboarding/README.md) |
| `android-app` | Trusted-app asset links, hosted APK releases, the Android push channel | `storage`, `notifications` | The server half; the Kotlin shell is built by the CLI's `android` command. [README](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/android-app/README.md) |
| `telemetry` | The OpenTelemetry export gate, the GreptimeDB connection, the SQL Explorer (with an AI assistant when `ai` is on), the Telemetry Dashboard and its metric groups, the `telemetry.*` Doctor checks | `credentials` | Off until an administrator saves a connection and turns collection on at `/admin/settings/telemetry`; the SDK starts only with `OTEL_ENABLED=true`. [README](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/telemetry/README.md) |
| `software-update` | Update the deployed console from Administration → Software update or the API, with live progress; an optional database backup first | `notifications` | Needs the host runner: `hexactra deploy update` installs it when it can use sudo without a password, else run `sudo env "PATH=$PATH" hexactra deploy runner install` once ([docs/software-update.md](docs/software-update.md)). [README](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-api/src/software-update/README.md) |

Not in the starter yet: the web conformance call (`runPlatformWebConformance`); `src/__tests__/slices.test.ts` covers the registries.

**Turn a slice off** by deleting its line from `enabled`. Order does not matter, and a slice that requires one you removed fails at startup naming both, with the line to add or remove. Nothing else changes: its routes answer 404, its cards, pages, providers, banners and jobs are not mounted, its permissions are not seeded, and its `forRoot()` never runs. Its tables stay in the schema (the platform's migrations are one history), unused.

**Turn a slice on** by adding its id, then:

```bash
cd apps/api && npm run prisma:seed       # seeds the permissions its routes check (upserts only)
```

and restart. Nothing else is required in code: the slice's runtime configuration (a bucket, an email transport, an AI key, a VAPID key pair) is set in the admin UI, never in `.env`.

**Remove a slice's code for good** (not just switch it off): delete `apps/api/src/platform/<id>/`, `apps/web/src/slices/<id>.tsx`, their lines in `apps/api/src/platform/slices/definitions.ts` and `apps/web/src/slices/definitions.ts`, and the slice's entry in `catalog` and `enabled` of `slices.json`.

**Peer dependencies.** The platform packages mark every peer their always-mounted core does not need as *optional*, and npm never installs an optional peer, so this app declares the peers of the slices it imports itself (`apps/api/package.json`, `apps/web/package.json`). The lists come from [`packages/platform-slice-peers.json`](https://github.com/marinoscar/EnterpriseAppBase/blob/main/packages/platform-slice-peers.json) in the platform repository, and `node scripts/check-slice-peers.mjs --app apps/api` (the platform repository's check, run in CI against this starter) fails when an imported slice's peer is not declared. On the API every optional slice above runs on the peers of the always-mounted core (`@nestjs/*`, `fastify`, `passport`, `@prisma/client-runtime-utils`, `@opentelemetry/api`, `zod` and friends), so removing an API slice removes no dependency. On the web, two slices bring peers of their own, which you may remove together with the slice's code:

| Slice | Web peers only it needs |
|---|---|
| `ai` | `@mui/x-data-grid` (its lists use the packaged data table) |
| `telemetry` | `@mui/x-charts`, `@mui/x-data-grid`, `@uiw/react-codemirror`, `@codemirror/lang-sql` |

The root `package.json` carries `overrides: { "fastify": "^5" }` because `@nestjs/platform-fastify` pins one exact `fastify` and the API declares the peer range: without it npm installs two copies and the Fastify plugin types stop matching.

`@mui/x-data-grid` stays while either slice, or any other page of yours that uses the packaged data table, remains.

**Where a slice lives.** On the API, `src/platform/<id>/` holds `<id>.slice.ts` (what the slice mounts, replaces and contributes: its modules, host-port overrides, registrations, notifications, storage prefixes, settings namespaces), its `forRoot()` configuration (`*.config.ts`), its host-port adapters and its **minimal example**; `src/platform/slices/` is the loader. A slice definition runs nothing on import: everything lazy sits behind a function that is called for an enabled slice only. On the web, `src/slices/<id>.tsx` is the slice's routes, cards, providers and shell parts; `src/slices/manifest.ts` composes the enabled ones into `App.tsx` and the two registries in `src/config/`.

| Slice | Minimal example |
|---|---|
| `credentials` | `credential-purposes.ts`: the app's purposes (the fabric's, the secrets provider's, the connections') |
| `storage` | `storage-prefixes.ts`: the app's key prefixes (run traces, recordings, agent files) |
| `email` | `templates/run-report.email.ts`: an app template, typed through `EmailTemplateDataMap` |
| `notifications` | `hexactra.notifications.ts`: the app's events (a run needs you, a question, a delivery) |
| `sharing` | `documents/`: the `document` resource type (`document.resource-type.ts`), its service deciding every record with `AccessPolicy` and its controller; the `Document` model is an organization's row with row-level security (`prisma/fragments/documents.prisma`) |
| `ai` | `ai.slice.ts`: the app's registered features (`browser_agent`, `run_title`, ...) |
| `db-backup` | `restore-carry-over.ts`: a table whose rows survive a restore |
| `exports` | `app.export-sources.ts`: the app's shaped exports (the run dataset, `run-insights/run-dataset.source.ts`) |
| `onboarding` | `onboarding.manifest.ts`: where the app's own facts and steps go (none today) |
| `android-app` | `device-source.ts`: the device source a native capability replaces |
| `telemetry` | `activity.metric-group.ts`: a Telemetry Dashboard section of the app's own (sign-ins and token refreshes by outcome), one option of `TelemetryModule.forRoot` |

**Tests.** `test/slices.spec.ts` and `src/__tests__/slices.test.ts` check the manifest rules; `test/slices-composition.spec.ts` and the web twin compose the core alone and each slice with only what it requires, and prove it mounts, the others are absent, its permissions are seeded only while it is on and the host ports it replaces are replaced; `test/slices.db.spec.ts` probes one route per slice against a real database, 404 when off. `test/conformance.spec.ts` runs the enabled slices' conformance suites; `test/ai-conformance.spec.ts` runs the five AI suites that boot the app (kill switch, RBAC matrix, secret egress, key policy, jobs server-only) over a mocked database, with the fixture in `test/ai-conformance/` (no PostgreSQL needed). `test/documents.db.spec.ts` proves the sharing slice's sample record end to end under row-level security.

## Rename

```bash
node scripts/rename.mjs --name "Kappa Hub" --repo kappa/kappa-hub --theme "#c62828" [--cli-name kappactl] [--dry-run]
```

It writes `packages/shared/identity.json`, edits the literal targets nothing can derive (the root `package.json` name, this README, `install.sh`, the two SVG fills, the CI test database, the CLI `bin` key), and re-renders `infra/` with `platform-infra sync`. It never commits.

## Upgrading the platform

Renovate (`renovate.json`) opens one pull request that moves every `@marinoscar/platform-*` package to the same version. After merging it:

```bash
npm install
cd apps/api && npm run db:sync && npm run db:compose && npm run prisma:generate   # new platform migrations and fragments
cd ../.. && npm run platform:infra:sync                                           # new infra fragments
npm run platform:check
```

Order matters for migrations: `db:sync` installs the package's new migrations first, then `prisma migrate dev` authors yours after them. Read each package's `CHANGELOG.md` for upgrade notes.

**The `next` channel.** Pre-releases are published under the `next` dist-tag. To try one, install it explicitly (`npm install @marinoscar/platform-api@next ...`, every platform package at the same version), or set `"followTag": "next"` on the platform rule in `renovate.json`.

## Changing the platform

The platform's code is not in this repository, on purpose: an app that edits a copy drifts from every other app. When you need something the packages do not offer (a port, a registry, an option):

1. [File a seam request](https://github.com/marinoscar/EnterpriseAppBase/issues/new?template=seam_request.yml) in the platform repository: what you need, where, and why the existing extension points do not cover it.
2. Work around it in your own code, behind your own interface, until the release that adds the seam.

## License

MIT — see [LICENSE](LICENSE).
