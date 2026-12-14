# Hosted clients acceptance: ChatGPT, Claude and Claude Code

This is the manual check of E33.10 ([#468](https://github.com/marinoscar/hexactra/issues/468), epic [#458](https://github.com/marinoscar/hexactra/issues/458)). The console's owner runs it with real accounts; CI cannot sign in to ChatGPT or Claude. What CI does check on every change is the console's side of the same journey, with a scripted client in five profiles (`apps/api/test/mcp-hosted-client.db.spec.ts`) and the real Claude Code and MCP Inspector CLIs with a token (`apps/api/test/agent-clients.db.spec.ts`).

**This checklist has not been executed yet.** A run is recorded as a comment on #468 with the date, each client's version or build, and the result of every line. It runs twice: **pass 1** (connect, delegate, step-up, limits) and **pass 2** (the in-chat cards of E33.9). The recipes it checks are [hosted-clients.md](hosted-clients.md).

**You need:**
- the console on a public HTTPS URL (the VPS stack or a tunnel: [runbooks/public-exposure.md](runbooks/public-exposure.md)), for example `https://hex.example.test`, with **default settings** except: Administration → **OAuth clients** on, hosts `claude.ai` and `chatgpt.com` allowed;
- one home or VPS node online, with a signed-in **demo** browser profile (no personal accounts);
- a **contributor** user for the run (not an administrator), and an administrator account to read the logs;
- accounts on ChatGPT and Claude on a plan that can add a custom connector, the Claude app on a phone (iOS or Android), and Claude Code;
- a demo site with a login that sends a one-time code (a test account on a site you control);
- a stopwatch.

**What to record verbatim** (Administration → **AI app limits** → activity, Administration → **OAuth clients**, and the API log; never a token):

| Fact | Where it shows |
|---|---|
| Registration path (CIMD or DCR) and `client_id` | OAuth clients: the client's kind and id |
| Redirect URI it sent | the consent page's redirect host; the API log line of `/api/oauth/authorize` |
| Scopes it requested, and whether it sent `resource` | the consent page; the `/authorize` log line |
| Protocol version and `clientInfo` | AI app limits → activity (client name), span `mcp.protocol.version` |

Use only placeholder data in anything you paste into #468: a demo console, a demo profile, the `@example.test` contributor. Screenshots for [hosted-clients.md](hosted-clients.md) go under `docs/images/hosted/`, taken from a demo console and a placeholder account.

Tick each line per client, and note anything unexpected.

## Pass 1, for each of ChatGPT, Claude web, Claude mobile, Claude Code

Copy this block four times (one per client) into the #468 comment.

```text
Client: ____________   Version / build: ____________   Date: ____________   Tester: ____________
```

### Connect

- [ ] Connect from scratch by following [hosted-clients.md](hosted-clients.md) in **under two minutes**, with no token typed. Time: ______.
- [ ] The consent page names the client's host (`claude.ai`, `chatgpt.com`, or for Claude Code the loopback address it was sent back to).
- [ ] Recorded verbatim: registration path ______; redirect URI ______; scopes requested ______; `resource` sent (yes/no) ______; protocol version ______; `clientInfo` ______.
- [ ] Where these differ from the epic's client table (#458) or the platform spec's compatibility table (EnterpriseAppBase `docs/specs/oauth-server.md`), the correction is filed: a comment on #458, and an issue or PR on EnterpriseAppBase.
- [ ] Every menu label in the recipe matched the screen; where it did not, `apps/web/src/content/connect-ai-apps.ts` is corrected and `npm run docs:hosted-clients` run.

### Delegate

- [ ] "What can you do with Hexactra?" lists delegate capabilities (goals, runs, tasks, questions) and **no drive tools** (no clicking or typing in a browser itself).
- [ ] "Use Hexactra to find &lt;public information on a public site>": the run starts, the assistant reports progress, shows or describes the screenshot and returns the result; the run appears in the console with **Started by** &lt;the app>.
- [ ] A run that needs a **choice**: the question is answered from the chat; the run continues.
- [ ] A run that needs a **code** (the demo login): the assistant sends you to the console; the code is typed there; the assistant never sees it. Checked in the chat transcript **and** in the activity (no value recorded).
- [ ] "Stop it" stops the run (the console shows it cancelled).

### Step-up and sensitive actions

- [ ] "Open example.test and click …": the step-up consent appears with only the new box; after approval the browser is driven.
- [ ] A sensitive action asks for confirmation **in the console** (E33.7), not in the chat.
- [ ] Which step-up form the client got and acted on is recorded (#531): ChatGPT gets a tool error with `_meta["mcp/www_authenticate"]` (Administration → AI app limits → **How an app asks for more permission** at **Automatic**), every other client the HTTP `403`. Check it in the AI app limits **Activity** (a `step_up` refusal, then the tool call succeeding after consent).
- [ ] If a client did not start the consent: switch **How an app asks for more permission** to the other form (**HTTP 403 for every app** or **Tool error for every app**), Save, wait a few seconds and ask again. Record which form worked; if it is not the default for that client, file a follow-up issue to change the detection or default (`stepUpTransport`, `apps/api/src/mcp/mcp.protocol.ts`) and set the setting back to **Automatic** once it ships.

### Tokens, pause, disconnect

- [ ] Token refresh: leave the chat for **more than an hour**, come back: it still works with no prompt.
- [ ] Pause the app (Settings → AI apps → the app → **Paused**): the assistant gets a clear refusal; switching it back resumes.
- [ ] Disconnect in the console: the next request fails and the client offers to reconnect.

### Limits

- [ ] The largest tool result the client accepted: ______ characters (`browser_text` on a long page, paging with `offset`).
- [ ] The longest tool call the client waited for: ______ s (`run_wait` with `wait_s` 200 on a quiet run).
- [ ] Both recorded in [mcp.md, Client differences we handle](mcp.md#client-differences-we-handle). If a client is stricter than the constants in `apps/api/src/mcp/mcp.results.ts` (100,000 characters, 200 s waits, a 220 s deadline), the constants are changed in a PR with this evidence.

### Mobile only (Claude mobile)

- [ ] The consent page is usable one-handed on the phone; screenshots at the device's width.

## Pass 2: the cards (after E33.9), for each of ChatGPT, Claude web, Claude mobile, Claude Code

- [ ] The **run card** renders, updates while the run works, and **Stop** stops the run.
- [ ] The **question card** answers a choice in place.
- [ ] A **secret** shows the "enter it in Hexactra" state with a link to the Inbox; no field for the value.
- [ ] On a client without MCP Apps (Claude Code), the same run gives the **text** flow.
- [ ] Mobile: the cards are usable one-handed; screenshots at the device's width.

## Phone calls (E64.21)

The manual check of [#1524](https://github.com/marinoscar/hexactra/issues/1524) (epic [#1503](https://github.com/marinoscar/hexactra/issues/1503)): a phone call delegated from a hosted assistant, end to end. A call adds no MCP tool: the assistant uses `run_goal`, `run_wait` and the inbox tools ([mcp.md, Phone calls](mcp.md#phone-calls-e6421)). CI checks the console's side with fakes (`apps/api/test/mcp-run-calls.spec.ts`, `apps/api/test/voice-host.spec.ts`, `apps/api/test/mcp-capabilities.spec.ts`); only this run proves it with a real phone line and real clients.

**This section has not been executed yet** (owner-deferred, 2026-12-14). Record a run as a comment on #1524 with the date, each client's version or build and the result of every line. Never paste a full phone number: write only the last 4 digits.

**You need, on top of the list above:**
- the phone set up: Administration → **Voice** on with a valid combination (telephony, voice model, call engine) and the voice worker running; your own **Phone** switch on; your transfer number set (Settings → Phone);
- your own mobile number to call (the target of every call here), and a second phone or a person to answer it;
- ChatGPT (a Dot if your plan has one), Muse Code, and the consumer Muse app, each connected to the console ([hosted-clients.md](hosted-clients.md)).

Copy this block once per client into the #1524 comment.

```text
Client: ____________   Version / build: ____________   Date: ____________   Tester: ____________
```

### The app's switch

- [ ] Before anything else, with **Let its runs make phone calls** off on the app's page (Settings → AI apps → the app; off for a new app): "Use Hexactra to call my phone at &lt;your number> and ask what time it is". The run ends without a call, and the assistant relays why (the run's answer says phone calls are off for this app and where to switch them on). What the assistant said: ______.
- [ ] `run_goal`'s description for this app (the client's tool list, where it shows one) says "Phone calls are off for this app …" while the switch is off, and "phone calls" among what Hexactra can use once it is on.
- [ ] Switch it on, and save. The consent page of a new connection says that phone calls stay off until you switch them on (the "Give goals to your Hexactra agent" box).

### A call by goal, followed with waits

- [ ] "Use Hexactra to call my phone at &lt;your number>, ask whoever answers for a word of their choice and report it." The run starts; answer the call and say a word.
- [ ] The assistant follows the run with `run_wait` across several waits (each at most 200 s), and while the call is live its answers carry `calls` with `live: true` and a `status`. Did the client come back on its own between waits (yes/no) ______; did it show the run card (yes/no) ______.
- [ ] After the call, `calls[0]` has `outcome: completed`, the language, a duration, a summary and `reported` with the word, and `transcriptExcerpt` between the two fixed lines. The assistant relays the word. Pasted (last 4 digits only): ______.
- [ ] Nothing in what the assistant shows holds audio, a link to audio, the full number or a code.

### A question after the call

- [ ] A goal that asks you something after the call ("… then ask me whether to call back tomorrow"): the question comes to the chat (`needs_human`, `answerable_here`), you answer in the chat, the assistant passes it on with `inbox_answer`, and the run finishes.

### Stop mid-call

- [ ] Start a second call the same way; while it is live, tell the assistant "stop it". It calls `run_cancel`; the call is hung up at once (your phone hangs up), the run ends cancelled and its call `outcome: stopped`. Time from "stop it" to the hang-up: ______.

### A transfer (when the owner's transfer number is set)

- [ ] A goal the person on the line cannot settle without you ("… and if they ask for anything else, put me on"): when the agent transfers, `run_wait` returns early with `needs_human: true` and `needs_human_reason` saying your phone is ringing; the assistant tells you to answer. Did it (yes/no) ______.

### The consumer Muse app (last)

- [ ] Whether a custom MCP server can be added at all in the consumer Muse app: ______ (where you looked, the date and the app version). If it can, repeat "A call by goal" there.

## Result

Post the ticked checklists, per client and pass, with the client versions, the dates and the recorded facts, as a comment on #468. The epic is not done while a line of the delegate flow fails on ChatGPT or Claude web. Each failed line becomes a fix in the same PR (docs, constants, a small compatibility shim with a row in [mcp.md](mcp.md#client-differences-we-handle) and a test), a linked console issue, or a seam request on EnterpriseAppBase.
