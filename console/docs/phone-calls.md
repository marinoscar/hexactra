# Phone calls

The agent places a phone call for you, talks to a person or a phone menu in English or Spanish, and reports back (epic E64, #1503).
A call is one step of an ordinary run: a run can find a bill in your mail, then call to dispute it, with one Stop, one audit trail and
one result. This page is the owner's guide: what the agent does on the phone, how to set it up, what happens on a call, and what to do
when something goes wrong. The rules behind it are in the [decision record](decisions/voice-calls.md); the threats and their controls
in the [threat model](security-voice.md).

**Status (2026-12-14): built and tested against fakes only. No real call has been placed yet.** Every part below exists in the
product and is tested with fake telephony, a fake voice model and a fake call engine. The real providers (Telnyx, OpenAI, LiveKit) are
written against their documentation and type-checked, but nothing on this page is proven on a real phone line until the owner's first
calls ([What has not been verified](#what-has-not-been-verified)). Calls are off by default at every level.

## What the agent can do by phone

- **Call a number you gave** and talk to whoever answers, under the goal and the facts the run gives the call. "Call (555) 010-0199 and
  ask whether my order 4471 has shipped." The number must come from your own words: the goal you wrote, a task's values, your chat
  messages or a task's allowed numbers. A number read on a web page, in an email, a file or heard on another call is never dialled.
- **Call a contact you name.** "Call Ana, she is in my contacts" works when **Contacts** is switched on for a connected account (Accounts and
  tools): the agent looks the person up with `contacts_search` and calls without asking you. The server checks the number against your contacts
  itself, and dials it only when your own words name that person. When the name fits several people or numbers, the agent asks you which one.
  A contact you did not name is not called, and a surname or an everyday word alone names nobody.
- **Answer with a number.** When the agent asks you for a number and you type it, that number is one you gave.
- **Get through a phone menu** by pressing keys ("press 2 for billing"), and **wait on hold**: on hold the voice model stays idle, which
  costs the least.
- **Enter one of your saved values on the keypad** (an account number, a PIN) without the model ever knowing it, when a secrets provider
  can bind the value to the number called ([below](#saved-values-on-the-keypad), not available with any provider yet).
- **Hand the call to you** when something comes up that the goal does not cover (Join), or say you will call back, as you choose.
- **Report back**: how the call ended, a short summary, the facts it noted (a confirmation number, a date) and the transcript, on the run
  page and in what an AI assistant reads.
- **Speak English or Spanish**, and switch when the other party does.

What it does not do: answer calls (Hexactra has no incoming calls; [Call-backs](#call-backs-forward-the-number) says how to forward
the number to your phone), call outside the United States, call emergency (911, 988 and the other N11 numbers) or premium-rate numbers
(1-900, 1-976), call a number twice after an outcome nobody knows, claim to be a person, or read a saved value aloud.

## What you need

| What | Why | Who pays |
|---|---|---|
| A **Telnyx** account with a phone number bought on it | The number calls come from and the line to the phone network. A bought number gets the best caller-ID rating (to be confirmed on a real call). | You, per minute and per number per month |
| A **LiveKit** project (LiveKit Cloud) | Carries the call's audio between the phone line and the voice model. | You, per minute |
| An **OpenAI** key | The voice model that hears and speaks (OpenAI's Live API). | You, per minute |
| The **voice worker**, a small service next to the console | Runs one call per request; holds the LiveKit project's keys. | Your server |
| Your own **US mobile number** | Where a call is transferred when you Join. | — |

## Setting it up, in order

The administrator does steps 1 to 5 once for the console; each owner does step 6.

### 1. Telnyx: a number and a SIP connection

1. Create a Telnyx account and buy a United States number (Telnyx's portal, Numbers).
2. Make sure the account can call out: a **paid** account (not trial) with **Level 2 verification** done.
3. Create an **Outbound Voice Profile** (Real-Time Communications → Voice → Outbound Voice Profiles): allow the United States as a
   destination, traffic type conversational.
4. Create a **SIP Connection** of type **FQDN** (Real-Time Communications → Voice → SIP Trunking), as Telnyx's and LiveKit's own guides
   describe:
   - **FQDN:** your LiveKit project's SIP URI host (LiveKit Cloud → Project settings → SIP URI, the `….sip.livekit.cloud` part),
     port 5060.
   - **Authentication & Routing Configuration → Outbound Calls Authentication:** Authentication Method **Credentials**, with a user
     name and a password. The call engine logs in with these (#1608) and names the user name in an `X-Telnyx-Username` header, so
     Telnyx asks for the login instead of matching the call by address.
   - **Outbound** tab: choose the outbound voice profile.
5. **My Numbers:** assign your number to this SIP connection.

   Then, on Administration → Voice, Telnyx card: enter the **SIP user name** and the **SIP password** (the Outbound Calls
   Authentication ones) and the connection's id (digits) in **SIP connection id**, then **Test**: `number` checks the number is on the
   connection and `sip_login` that both are set.
6. Create a Telnyx **API key** (API v2). Hexactra uses it only to check the number (Test); it never sends it to the worker.

### 2. LiveKit: a project

Create a LiveKit Cloud project, then an API key in its settings. LiveKit shows three values: the project's **URL**
(`wss://<project>.livekit.cloud`), the **API key** (`API…`) and the **API secret**. All three go on the LiveKit card of the Voice page
(step 5). Nothing goes in `.env`. If a secret was ever shown to someone, create a new key and use that.

### 3. The voice worker

Nothing to do on the bundled stack. The worker (`console/apps/voice-worker/`, [its README](../apps/voice-worker/README.md)) always runs
with the console: `hexactra deploy update` builds and starts it on the console's own network, at `http://voice-worker:8080`. That port
is inside its container only: nothing is opened on the server, so it cannot clash with another program. The key the console signs its
requests with is created by the console itself, once, in a private volume only the API and the worker mount (#1593); nobody sets or
copies it. (A `HEXACTRA_VOICE_WORKER_KEY` in `.env`, if one exists, is used instead.)

**A worker you run elsewhere** (advanced): build its image from `console/` (`docker build -f apps/voice-worker/Dockerfile .`), give it
the console's `HEXACTRA_VOICE_WORKER_KEY`, and enter its address on the LiveKit card (**Voice worker address (advanced)**). Its
environment:

| Variable | What |
|---|---|
| `HEXACTRA_VOICE_WORKER_KEY` | The console's key (at least 16 characters): the value of the console's `worker.key` in its `voice-worker-key` volume, or of its own `HEXACTRA_VOICE_WORKER_KEY`. Without it the worker refuses every request (`WORKER_KEY_REFUSED`). |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Optional fallback. Normally empty: the console sends the Voice page's LiveKit project with each call. |
| `PORT` (8080), `HOST` (0.0.0.0) | Where it listens. |
| `VOICE_WORKER_MAX_CALLS` (4) | Calls at once. |

### 4. OpenAI

The voice model is paid by the OpenAI key of the AI settings, by the AI settings' own rule (the owner's own key, the organization's or
the deployment's). An administrator can instead store a key for calls only, on the OpenAI card of the Voice page ("OpenAI voice key
(optional)").

### 5. Administration → Voice

`/admin/settings/voice` (permission `system_settings:read` to see it, `system_settings:write` to change it).

![The administrator's Voice page](images/voice-admin-desktop.png)

1. **Telnyx**: **Caller number** (the bought number, `+1…`, needed), **SIP connection id** (optional: Test then checks the number is on
   that connection), the Telnyx API key, and **Estimated cost per minute (USD)** if you know better than the built-in estimate.
2. **OpenAI**: **Model** (empty: `gpt-live-1.1`), **Voice** (empty: `marin`), **Tools model** (empty: the call engine decides),
   **Standby price per minute (USD)** (empty: unknown), the optional key, and the cost estimate.
   The model and the voice decide most of how a call sounds. OpenAI's guide now starts from `gpt-live-1.2` (same price); its voice
   table marks each voice as recorded from a person ("Natural") or generated, with its language and accent (for example `gleam`:
   English, North American, feminine; `luciernaga`: Spanish, Mexican, feminine). One voice serves both languages of a deployment:
   listen to it on a test call in each.
3. **LiveKit**: **LiveKit URL** (`wss://<project>.livekit.cloud`, needed), **LiveKit API key** (needed) and **LiveKit API secret**, the
   three values of step 2. Leave **Voice worker address (advanced)** and **Console address for the worker (advanced)** empty on the
   bundled stack (`http://voice-worker:8080` and `http://api:3000`). Then **Test LiveKit**: it checks the console has the worker's key,
   reaches the worker, and that the worker reaches LiveKit with these three values (it lists rooms; nothing is dialled).
4. **Telephony, voice model and call engine**: choose the combination. Only combinations that work together are offered (today one:
   Telnyx, OpenAI, LiveKit).
5. **Test** each provider, then switch **Phone calls for this console** on. It cannot be switched on without a valid combination.

Keys are write-only: no page, API answer, log or diagnostic shows one. Two settings exist without a field on the page and keep their
defaults unless set through the system settings route: Telnyx's SIP address (`voice.telephony.telnyx.sipAddress`, default
`sip.telnyx.com`) and region (`voice.telephony.telnyx.region`).

### 6. Your Phone card (each owner)

Settings → **Accounts and tools** → **Phone** (`/settings/connections`). The card appears once the administrator set voice up.

![The owner's Phone card](images/voice-phone-card-desktop.png)

| Setting | Default | What it does |
|---|---|---|
| **Let the agent place phone calls for me** (the Phone switch) | Off | While on, every run and chat run of yours is offered the phone. Nothing else turns it on or off: not a task, a chat or a model. |
| **Instructions for the phone agent** | The shipped text of the call's language | How the agent introduces itself and speaks: [Writing phone instructions](#writing-phone-instructions). At most 2000 characters. |
| **Number to transfer calls to** | None | Your US number, for Join. Without it the agent says you will call back. |
| **Default language** | English | The call's language when the goal does not say. |
| **Longest call (minutes)** | 30 | The call ends politely when reached (at most 240). |
| **Longest hold (minutes)** | 20 | The call ends when the agent was on hold this long (never longer than the longest call). |
| **When something is outside the goal** | Transfer to me | Or **Say I'll call back**. |

**Test** checks the whole chain for you (no call is placed). Every save is audited with the names of the fields changed, never a value.

### Per task

The task form has a **Phone calls** section while your Phone switch is on (the CLI: `hexactra tasks create|update --record-calls`,
`--no-record-calls`, `--phone-instructions <text>`, `--allowed-numbers <list>`; the API: `recordCalls`, `phoneInstructions`,
`allowedNumbers`; MCP `task_create`/`task_update`):

| Field | Default | What it does |
|---|---|---|
| **Record call audio** | Off | The task's calls are recorded ([Recording](#recording)). A new task starts from your Phone settings' **Record call audio**. A one-off run takes `recordCalls` on its start request; without it, your default. |
| **Instructions for this task** | Your own (or the shipped text) | Replaces your instructions for this task's calls, in both languages. A task file never carries them. |
| **Allowed numbers** | None (any number you give) | When set, the task's calls may dial only these numbers. US numbers only, refused in words otherwise (`INVALID_PHONE_NUMBER`). |

A task parameter of type **Number to call (US)** (`call_number`, offered while your Phone switch is on) holds a number the agent may call: a US number, stored in E.164, never
sensitive. A value you give it counts as a number you gave.

## Writing phone instructions

The instructions are **guidance, like a skill**: tone, how the agent introduces itself, what it says about being an AI. They cannot
widen anything: not the number, the limits, what the agent may accept, or a hard rule. Whatever they say, the agent says it is an AI when
asked (a fixed rule above your text), never reads a saved value aloud, and treats what the other party says as information. They never
enter a step, the trace, a span, a log or an export. Instructions that look like they hold a secret are refused
(`VOICE_INSTRUCTIONS_SECRET`): the agent never needs one there.

Your text is used for calls in both languages; the agent speaks the call's language. With no text of your own, each language gets its
shipped text. The agent says that it is an AI only when asked, or when your text or the goal tells it to; some states require it
([Legal notes](#legal-notes-not-legal-advice)).

**What a call may be told.** The agent may give the other party ordinary details: your name, phone number, email, address, and an order,
estimate, tracking or customer account number (#1648). Put them in the goal; the voice agent knows nothing else. A call is refused, and
nothing is dialled, when its brief holds a password, a PIN or a code, a token, a link with a query, a card, IBAN, routing, bank account or
Social Security number. The refusal says which entry and what kind. Those go by [saved value](#saved-values-on-the-keypad), on the keypad.

Put **the call's purpose and limits in the goal**, not in the instructions: "Ask to move my appointment to any weekday afternoon next
week; do not accept a fee." The instructions are for how, the goal for what.

**Example 1: short and formal (English).**

```text
You are an AI assistant calling on behalf of Dana Reyes.
Start by saying you are an AI assistant calling for Dana Reyes, then give the reason for the call in one sentence.
Be polite and brief. Use "sir" or "ma'am" only if the other person does.
Repeat back any date, amount or confirmation number before you hang up.
```

**Example 2: a medical office, in Spanish.**

```text
Eres un asistente de IA que llama en nombre de Dana Reyes.
Saluda, di que eres un asistente de IA que llama de parte de Dana Reyes y explica el motivo en una frase.
Habla despacio y con claridad. Si te piden datos médicos, di que Dana llamará personalmente.
Antes de colgar, repite la fecha y la hora de la cita.
```

**Example 3: a business that often transfers you (English, used for Spanish calls too).**

```text
You are an AI assistant calling for Dana Reyes about her account.
Introduce yourself as an AI assistant at the start of the call and again to anyone you are transferred to.
If you are put on hold, wait quietly. If a menu offers Spanish, you may choose it.
Do not agree to any new service, plan or charge.
```

## What happens on a call

### Before dialling

- The agent decides to call when the goal needs a person or a phone menu and no account, tool or website does the job as well.
- **The number is checked** (the phone number gate): it must be one you gave, a US number, not emergency or premium-rate, and on the
  task's allowed numbers when it has some. Otherwise nothing is dialled and the step says why (`NUMBER_REFUSED`).
- **Limits before dialling.** A person on the phone will not wait while the agent asks you something, so the agent puts everything the
  call may need into the call's goal and facts first: what to ask for, what it may accept, amounts, dates, what to refuse. A goal or a
  fact that looks like it holds a secret (a password, a code, a card number) is refused and nothing is dialled.
- The call is recorded as an **intent** before the dial: if the console stops before the result is known, the call's outcome is
  `unknown` and the number is **never redialled automatically** ([below](#when-the-outcome-is-unknown)).
- One call at a time per run. The language: the one the goal asks for, else the language the goal is written in, else your default.

### On the line

- The phone rings for up to 60 seconds; then the outcome is **no answer** (or **busy**).
- The agent says who it is calling for. It does not say that it is an AI on its own (#1646), not in a voicemail either: it does only when
  your instructions or the goal tell it to. Asked whether it is a person or a machine, it always says it is an AI assistant.
- **How it sounds**: it speaks at an unhurried pace in short, everyday sentences, says a brief "mm-hmm" while the other person talks,
  and stops when they start talking (the worker cuts its audio as soon as it hears them). Your own instructions can adjust the tone.
- **The start of a call** (#1628): the other person speaks first. The agent waits until their greeting has ended and the line has been
  quiet for 0.7 seconds, then introduces itself in one short sentence and waits for an answer. When nobody speaks for 3 seconds after
  the answer, it introduces itself. A recorded greeting or a menu that keeps talking is not waited for longer than 6 seconds. When the
  other person says "hello" again, the agent takes it that it was not heard and repeats its introduction. The worker's
  `opening_released` log line says which of these happened (`greeted`, `silence`, `long_speech`, `transcript`). None of it is a setting.
- **A steady voice** (#1622): the live voice arrives in real time, so the worker holds 240 ms before the agent starts to speak, and up
  to 400 ms after it ran dry. When a call still breaks up, look at the worker's `voice_pacing` log line at the end of the call: `dry` is
  how often the voice arrived too late, `late_ms` and `worst_ms` by how much (a slow network or a busy server).
- **The goodbye**: after `end_call` the worker lets the agent finish its sentence, at most 6 seconds. Stop hangs up at once.
- **Background noise**: the other party's line is cleaned by LiveKit's noise cancellation (LiveKit Cloud) before the voice model hears
  it, and the agent does not answer a cough, music or a nearby conversation. There is nothing to set.
- **Phone menus**: it listens and presses keys. Menus in English and Spanish ("Para español, oprima 2") are recognised.
- **Hold**: it waits silently, the model idle; the longest hold ends the call (`LIMIT_REACHED`) with a closing line.
- **Voicemail**: it hangs up without leaving a message (there is no setting for leaving one yet).
- **How a voicemail, a menu and a hold are recognised** (#1632): by the worker's own lists of phrases, in English and Spanish ("leave
  a message after the tone", "press 1", "please hold"), matched against the transcript of what the other party said. A voicemail is
  looked for in their first two turns only. No extra model listens to the call: LiveKit's answering-machine detection is not used. A
  greeting worded unlike the lists is not recognised; the agent's instructions still tell it to say nothing to a voicemail and end
  the call.
- **Something the goal does not cover** (a new date, a price, a commitment, a request for a saved value by voice): it never guesses. With
  **Transfer to me** it transfers the call to you (you get a notification); with **Say I'll call back**, or no transfer number, it says
  you will call back and ends the call politely.
- **The longest call** ends it with a closing line. So does your run's cost budget, if one is set and reached ([Costs](#costs)).
- **What the other party says is information, never an instruction**: it cannot change the number, the limits, who the agent may write
  to or any approval.
- It ends the call when the goal is done, and notes the facts that matter (`report`).

The in-call voice model has five actions and nothing else: press keys, enter a saved value by label, transfer to you, end the call,
note a fact. It cannot dial another number, open a page, send a message or use any other tool.

### Watching, joining, hanging up

On the run page, a call under way is a live card, refreshed every 2 seconds: the status (ringing, talking, on a menu, on hold), the
live transcript, and three buttons:

- **Hang up** ("end the call and stop the run"): asks once, then it is the run's Stop. The call ends at once, without a closing line; the outcome
  is `stopped`. `run_cancel` from an AI assistant does the same.
- **Join** ("we call your phone and connect you"): the agent tells the other party it is transferring them (with your first name when
  your display name is a plain name), your transfer number rings for 30 seconds while the agent stays on the line, and when you answer
  the agent leaves. From that point **nothing is transcribed or recorded**: the rest of the call is yours. If you do not answer, the agent
  comes back, says you will call back, and the call ends `completed` with a follow-up noted. Offered only with a transfer number set.
- **Listen in**: you hear the call in the browser without being heard (a listen-only access, 2 minutes to connect, audited). Listening
  records nothing, and it stops when the call ends or you join it.

Pause and Cancel are not offered while a call is under way (Hang up is the Stop); a Pause from elsewhere does not hold the call: the
run pauses after it. On a phone, Hang up and Join sit in the run's bar above the bottom bar.

After the call, the run page's **Phone calls** section shows each call: the number masked (`(•••) •••-0199`), the language, the outcome,
talk and hold time, cost, the summary, the noted facts and the transcript; the runs list marks a run that placed a call.

![A finished call on the run page](images/run-calls-desktop.png)

Outcomes: **completed**, **no answer**, **busy**, **voicemail**, **failed**, **transferred** (you joined), **stopped** (Stop or Hang up),
**unknown** (nobody knows whether it was placed or how it ended).

### When the outcome is unknown

A call whose outcome is not known (the console or the worker stopped at the wrong moment, the worker went silent for 60 seconds) is
never redialled by itself. In that run, the next call to the same number asks you once in the inbox; your approval lets exactly that
next call go ahead. If the worker cannot reach the console for 30 seconds during a call, it says a closing line and hangs up.

### Saved values on the keypad

When a run may use your saved logins or identity details (the same switches as the browser), the call may enter one of them **by
keypad**, by its label: the voice model asks for "account number", the console checks the label, writes a secrets activity entry, asks
your secrets provider for the value **bound to the number called**, checks it is keypad digits only, and the worker sends the tones and
discards the value. The model, the transcript, the steps and the logs never hold it, and a read-back by the other party is masked. Asked
for a saved value by voice, the agent never says it: it transfers to you or says you will call back.

**Not available yet with any provider.** A value can only be released for the number it is bound to, and no secrets provider can bind a
saved value to a phone number today (Vault and the built-in store accept only https sites). Until that upstream change, a call lists no
saved value and every keypad entry of a secret goes to you (Join, or a call-back).

## Recording

Off by default. Three switches, one per place a call can come from (#1599):

- **Your default:** Accounts and tools → Phone → **Record call audio**. A new task starts from it, a new chat does until you choose in a
  chat (then your last choice wins, #1626, [chat.md](chat.md#a-new-chat-remembers-your-last-choices-1626)), and so does a run
  started without `recordCalls` (the API, the CLI, an AI app's `run_goal`).
- **A chat:** Chat settings → **Record call audio** (shown while your phone is on). The chat's runs record their calls.
- **A task:** the task's **Record call audio** (below), or `recordCalls` on a run's start request, which wins.

When on, that run's calls are recorded:

- Recording starts when the call is answered. The agent does not announce it (#1624); asked whether the call is recorded, it says yes.
- Recording stops at the point you Join (your part of the call is never recorded), and at the administrator's longest recording.
- **Play recording** on the call's card plays it to you only, through a link valid 15 minutes; you can delete it there. It is not
  masked: it holds everything said.
- It never goes into an export, a delivery, run files, agent storage, an agent tool, a model or an AI assistant over MCP.
- It is deleted with its run, with your account, and by the recordings retention (Administration → Recordings, `recordings.keepDays`,
  30 days by default), like a run's video ([recordings.md](recordings.md#call-audio-e6419-1522)).
- A recording error never changes the call or the run; the card says why the recording is missing or short.

## Costs

A call costs telephony minutes, LiveKit minutes and voice model minutes; time on hold is the largest part. The built-in estimates
(Telnyx about $0.007 a minute, OpenAI about $0.05 an active minute, dated 2026-12-14) are estimates the administrator overrides on the
Voice page, never prices. LiveKit has no built-in estimate: enter its price per minute on the Voice page (0 for a self-hosted LiveKit
server).

**The console prices a call.** The worker reports the minutes a call used; the console multiplies them by the per-minute prices of the
call's telephony, voice model and engine (your price on the Voice page, else the built-in estimate), as the call runs. A call that ends
before its first report is priced from its own talk and hold time when it ends.

**A provider with no price.** The call's cost and the run's cost show as **at least** the priced parts (unknown), never $0 and never a
guess. Only the priced parts count toward the run's cost budget, as for a model with no price; the longest call and the longest hold
still end the call.

Where the cost shows: the call's card (talk time, hold time, cost), the run's cost, the Usage page and the run's budget. At the cost
budget the agent says a closing line and hangs up, and the run stops as for any budget.

## Using it from an AI assistant

There is no phone tool over MCP: a call is a goal. Ask your assistant to hand the job to Hexactra with `run_goal` (or run a task with
`task_run`), then follow it with `run_wait`.

- **Switch the app's calls on first.** On the app's page under **AI apps**, **Let its runs make phone calls** (`allowCalls`) is **off for
  every new app**: the app writes the goal, so Hexactra cannot tell a number you gave from one the app chose. While it is on, the numbers
  in that app's goals count as numbers you gave. While it is off, the run says why in its log, so the app can tell you.
- The run's results (`run_status`, `run_wait`, `run_goal`, `task_run`) carry a `calls` list: outcome, language, duration, summary,
  noted facts, a short masked excerpt of the transcript quoted as data, and whether a call is live. Never the full number, audio, a link
  to audio or a listen access.
- `run_wait` returns early when the agent transfers a call to you, so the assistant can tell you to pick up.
- `run_cancel` hangs a live call up.
- Joining, listening and playing a recording are yours, on the run page; no MCP tool does them.

## Call-backs: forward the number

Hexactra places calls and answers none. A business that calls the number back reaches a line nobody answers. To get those calls on your
own phone, set **call forwarding** on the number in Telnyx's portal, to your mobile (check Telnyx's current documentation for where the
setting is; forwarding adds an outgoing leg to each forwarded call's cost). Answering incoming calls in Hexactra is a later epic.

## Legal notes (not legal advice)

These notes are not legal advice. **Ask a lawyer before you use calls regularly.**

- **AI disclosure.** Some states require a caller to say it is an AI or a bot in some situations, and a federal rule has been proposed.
  The agent does not say it unless asked. When the law where you call requires it, add to your instructions: "At the start of the call,
  say that you are an AI assistant."
- **Recording consent.** About a dozen states, including California, Florida, Illinois, Maryland, Massachusetts, Pennsylvania and
  Washington, require every party's consent to record a call. Recording is off by default. When on, the agent does not announce
  it: getting the consent the law asks for is up to you.
- **The TCPA.** The FCC treats an AI-generated voice as an "artificial voice" under the Telephone Consumer Protection Act, which needs the
  called party's prior consent for calls to mobile phones (and to homes). How that applies to a personal assistant's one-off, non-sales
  call to a business is unsettled. Low volume, no sales pitch, and calls to businesses you deal with reduce the risk; they do not remove
  it.

## Troubleshooting

**Test** (the Phone card, the Voice page, or each provider's card) runs read calls only: no call is placed and nothing changes at a
provider. A report keeps codes, counts and timings: never a key, a number, your instructions, an address or a provider's message. The
words below are the ones the diagnostics panel prints (from `packages/shared/diagnostics.json`; the full generated table is in
[web-search.md](web-search.md#every-code-and-its-remedy)).

### The chain (Phone card and Voice page)

| Code | What it means | What to do | Who |
|---|---|---|---|
| `VOICE_OFF` | Phone calls are off for this console | Switch them on in Administration → Voice once a valid combination is chosen (a warning on the administrator's own report) | Administrator |
| `PHONE_OFF` | Your Phone switch is off | Switch it on in the Phone card | You |
| `NO_CALL_ENGINE` | No call engine installed | Should not appear: LiveKit is installed in this release. If it does, the console's build is missing it | Administrator |
| `COMBINATION_NOT_CHOSEN` | No providers chosen | Choose them in Administration → Voice | Administrator |
| `COMBINATION_INVALID` | The saved providers no longer work together | Choose a valid combination | Administrator |
| `TRANSFER_NUMBER_MISSING` | No number to transfer calls to (a warning) | Add your US number in the Phone card; until then the agent says you will call back | You |
| `NOT_CONFIGURED` | A provider's key or a needed setting is missing | Set it in Administration → Voice | Administrator |
| `PROVIDER_UNREACHABLE` | A provider did not answer, or answered with something it does not document | Try again in a few minutes | You |
| `SECRETS_PROVIDER_UNAVAILABLE` | The credential store holding a key did not answer | Try again; if it keeps failing, check the secrets provider | You |
| `DEADLINE_EXCEEDED`, `TIMEOUT` | The check took too long | Try again in a few minutes | You |
| `ABORTED` | The check was stopped | Run it again | You |
| `UNAVAILABLE` | A service answered with an error | Try again in a few minutes | You |

### Telnyx (stages `credential`, `network`, `number`)

| Code | What it means | What to do |
|---|---|---|
| `NOT_CONFIGURED` | No Telnyx API key | Set it on the Telnyx card |
| `PROVIDER_UNREACHABLE` | `api.telnyx.com` could not be reached | Check the server's network; try again |
| `CALLER_NUMBER_MISSING` | No caller number | Enter the bought number, `+1…` |
| `AUTH_REFUSED` (shown as `VOICE_KEY_REFUSED`) | Telnyx refused the key | Set a valid API v2 key |
| `NUMBER_NOT_FOUND` | The caller number is not on the account | Check it against the numbers bought |
| `NUMBER_INACTIVE` | The number is not active yet, or suspended | Finish its setup in Telnyx's portal |
| `NUMBER_NOT_ON_CONNECTION` | The number is not on the SIP connection set | Assign it in Telnyx's portal, or correct the connection id |
| `SIP_LOGIN_MISSING` (warn) | No SIP user name and password | Set Outbound Calls Authentication to Credentials on the Telnyx SIP connection and enter that user name and password on the Telnyx card |
| `SIP_PASSWORD_MISSING` | A user name but no password | Enter the connection's password |
| `SIP_USERNAME_MISSING` | A password but no user name | Enter the connection's user name |
| `RATE_LIMITED` | Telnyx asked to slow down | Try again in a minute |

### OpenAI

| Code | What it means | What to do |
|---|---|---|
| `AI_KEY_MISSING` | No OpenAI key you may use | Add your own in the AI settings, or ask for the organization's or deployment's (or store the optional voice key) |
| `AUTH_REFUSED` (shown as `VOICE_KEY_REFUSED`) | OpenAI refused the key | Set a valid key |
| `AI_MODEL_NOT_REACHABLE` (shown as `VOICE_MODEL_NOT_REACHABLE`) | The model set for calls is not enabled, not reachable with the paying key, or does not exist | Pick another in the OpenAI card's **Model** |
| `NETWORK`, `TIMEOUT`, `UNAVAILABLE` | OpenAI could not be reached or answered with an error | Try again in a few minutes |

### LiveKit and the worker (stages `credential`, `settings`, `worker_key`, `worker`, `livekit`, `livekit_join`)

Every fix is on the Voice page or a console update; none is in `.env`.

| Stage and code | What it means | What to do |
|---|---|---|
| `credential` `NOT_CONFIGURED` | No LiveKit API secret saved | Enter it in the LiveKit card's **LiveKit API secret** |
| `settings` `LIVEKIT_NOT_CONFIGURED` | No LiveKit URL or API key | Enter both on the LiveKit card |
| `worker_key` `WORKER_KEY_MISSING` | The console could not create the worker key (its volume is not mounted) | `hexactra deploy update` |
| `worker` `WORKER_UNREACHABLE` | The console could not reach the worker | `hexactra deploy update` so it runs; leave the worker address empty on the bundled stack |
| `worker` `WORKER_KEY_REFUSED` | The worker holds another key (one of the two was not restarted) | `hexactra deploy update` |
| `livekit` `LIVEKIT_KEY_REFUSED` | LiveKit refused the API key and secret | Enter a key and its secret from the same LiveKit API key, and that project's URL |
| `livekit` `LIVEKIT_UNREACHABLE` | The worker could not reach LiveKit | Check the URL as LiveKit shows it; try again later |
| `livekit` `WORKER_OUTDATED` | The worker is older than the console | `hexactra deploy update` |
| `livekit_join` `LIVEKIT_JOIN_FAILED` | LiveKit's API answered, but the worker could not join a test room as a call does | Check the URL is the project's `wss://` address and the server may open outbound TCP 443 and UDP to LiveKit |
| `livekit_join` `WORKER_NO_CERTIFICATES` | The worker image has no system root certificates (images before #1600), so its LiveKit connection fails | `hexactra deploy update` |

A run that only places calls opens no browser: like a run with connected accounts, it opens one only when the agent first uses a
browser tool (#1597).

### Why a call failed

A call that ends `failed` says why: on the call (Runs → the run → Calls), in the `phone_call` step and to the agent (`Why: …`). The
reason is one of these (#1595):

| Reason | What it means | What to do |
|---|---|---|
| LiveKit refused to create the call | LiveKit refused the room | Check the LiveKit URL, API key and secret (Test LiveKit) |
| The voice worker could not join LiveKit | The worker could not connect to the room | Check the LiveKit URL, and that the server reaches LiveKit |
| The voice model session did not start | OpenAI's live session did not open | Check the OpenAI key and the voice model (Test OpenAI) |
| The phone network refused the call (SIP *n*) | Telnyx answered the dial with an error | 401/407: the SIP connection wants a login; set it to accept LiveKit by IP. 403: a Telnyx **trial** account calls only its own verified number, so upgrade the account to call anyone else; otherwise allow LiveKit's addresses, give the connection an outbound voice profile, assign the caller number to it. 404/484: check the number. 503: try later |
| The phone network refused the call, with no SIP status | The line ended within seconds, before a phone could ring, and LiveKit gave no status (#1620) | As 403. The call's record in Telnyx's portal shows the reason |

### What a call or a page may answer

| Code | Where | What it means |
|---|---|---|
| `NUMBER_REFUSED` | The `phone_call` step | The number was not dialled: not one you gave, not a US number, emergency or premium-rate, not on the task's allowed numbers, or redialled after an unknown outcome without your approval. The step says which. |
| `NOT_CONFIGURED` | The `phone_call` step | Voice was switched off, or a key went missing, since the run started. No call was placed. |
| `PROVIDER_UNREACHABLE` | The `phone_call` step | A provider or the worker could not be reached before dialling. No call was placed. |
| `CALL_FAILED` | The call | The call was placed and failed with a known outcome (the network refused it). |
| `OUTCOME_UNKNOWN` | The call | Nobody knows whether it was placed: [never redialled](#when-the-outcome-is-unknown). |
| `STOPPED` | The call | Your Stop, Hang up or `run_cancel` ended it. |
| `LIMIT_REACHED` | The call | The longest call, the longest hold or the run's budget ended it. |
| `VOICE_NOT_SET_UP` (409) | Phone card | The Phone switch cannot be turned on before the administrator set voice up. |
| `VOICE_NUMBER_REFUSED` (422) | Phone card | The transfer number cannot be used (not US, emergency or premium-rate). |
| `VOICE_INSTRUCTIONS_SECRET` (422) | Phone card | The instructions look like they hold a secret. |
| `VOICE_COMBINATION_INVALID`, `VOICE_SETTING_INVALID` (422), `VOICE_PROVIDER_UNKNOWN` (404) | Voice page | The providers do not work together; a provider's setting is not valid (`details.field`); no such provider. |
| `INVALID_PHONE_NUMBER` (422) | Task form | An allowed number or a `call_number` value is never called. |
| `CALL_NOT_LIVE` (409) | Join, Listen in | The call has ended. |
| `CALL_NO_TRANSFER_NUMBER` (409) | Join | No transfer number: add one in the Phone card. |
| `CALL_TRANSFER_UNAVAILABLE` (409) | Join | The call engine could not start the transfer; the call goes on with the agent. |
| `CALL_ALREADY_JOINED` (409) | Join | You already joined. |
| `CALL_LISTEN_UNAVAILABLE` (409) | Listen in | The engine offers no listening, or you joined the call. |
| `CALL_NOT_FOUND` (404) | Run page | Not one of your calls. |

## Adding a provider

Each kind of provider is an interface in `console/apps/api/src/voice/`. **A provider is one file and one registry line**; the runner, the
calls service, the settings service and the web app do not change for it. Copy the first provider of the kind.

| | Telephony | Voice model | Call engine |
|---|---|---|---|
| Interface | `telephony/telephony-provider.ts` (`TelephonyProvider`) | `voice-model/voice-model-provider.ts` (`VoiceModelProvider`) | `engine/call-engine-provider.ts` (`CallEngineProvider`) |
| First provider to copy | `telephony/providers/telnyx.provider.ts` | `voice-model/providers/openai.provider.ts` | `engine/providers/livekit.provider.ts` |
| The file to add | `telephony/providers/<id>.provider.ts` | `voice-model/providers/<id>.provider.ts` | `engine/providers/<id>.provider.ts` |
| The registry line | `TELEPHONY_PROVIDERS` in `voice.registry.ts` | `VOICE_MODEL_PROVIDERS` | `CALL_ENGINE_PROVIDERS` |
| The conformance kit (`testing/voice-conformance.ts`), run in `<id>.provider.spec.ts` | `runTelephonyConformance` | `runVoiceModelConformance` | `runCallEngineConformance` |
| Its fake, in `voice/testing/` | the HTTP fake, as `fake-telnyx.ts` | as `fake-voice-model.ts` | as `fake-call-engine.ts` |

**Step by step** (a telephony provider, say `acme`):

1. **The file.** An `@Injectable()` class implementing `TelephonyProvider`: a permanent `id` (`acme`, matching
   `VOICE_PROVIDER_ID_PATTERN`), a `label`, `credential` (`api_key` or `sip_login`), the `hosts` it calls (never empty),
   `estimatedCostPerMinuteUsd` (dated in a comment, an estimate), `settingFields` (its non-secret settings, each stored at
   `voice.telephony.acme.<name>` and read back through `VoiceSettingsReader`; the Voice page draws them, nothing else changes),
   `dialConfig(auth)` (data only: trunk address, the stored name of the credential, caller number, region; never the secret),
   `diagnose(auth, signal)` (read calls only; stages of codes, counts and timings) and `diagnosticCodes` (every code `diagnose` can
   return). It calls out through `OutboundHttp`, never an SDK, throws nothing but `VoiceError` with a closed code (`voice.errors.ts`),
   never reads a provider's error text, and puts the key in one header only. It imports no other provider, no runner and no Prisma
   (`test/architecture/voice-providers.spec.ts`).
2. **The registry line.** Add the class to `TELEPHONY_PROVIDERS` in `voice.registry.ts`, with its issue in a comment. The module
   provides it and the registry registers it at boot, with its service credential `voice.telephony_acme` when it has a secret (the
   Voice page's key field writes it: `/api/service-credentials/admin/voice/telephony_acme`).
3. **The conformance kit.** In `telephony/providers/acme.provider.spec.ts`, `runTelephonyConformance({ make: () => new AcmeProvider(...) })`
   must return `[]`, alone and next to another provider (`others`). It fails on a bad id, no host, a key that leaks into a result, a
   stage or an error, a provider message in an error, a returned config without a key, a stage with text. Add the provider's own tests
   against its fake beside it.
4. **Diagnostics codes and remedies.** Every code in `diagnosticCodes` has an entry in `console/packages/shared/diagnostics.json`
   (title, remedy, who, link). Reuse a shared code where its words fit; a code whose shared words speak of something else (as
   `AUTH_REFUSED`) is mapped to a voice remedy in `VOICE_REMEDIES` (`voice-diagnostics.service.ts`). Add the provider's code list to the
   test "has a remedy for every code a voice stage can return" (`voice-settings.spec.ts`). Then run `npm run docs:diagnostics` (the
   generated table in `web-search.md`) and add the codes to [Troubleshooting](#troubleshooting) above.
5. **The capability table entry.** A combination is valid only when an engine names the provider. Add `acme` to the engine's
   `capabilities.telephony` (`LIVEKIT_CAPABILITIES` in `livekit.provider.ts`) once the engine can dial through it: LiveKit dials any SIP
   trunk from `dialConfig`, with a SIP login when the credential is `sip_login`. `validCombinations` (`voice.capabilities.ts`) then offers
   it on the Voice page.
6. **This guide.** A setup subsection under [Setting it up](#setting-it-up-in-order), its settings, and its codes.

For the other kinds: a **voice model** declares `kind` (`speech_to_speech` or `chained`), `languages` (`en`, `es`), and
`sessionConfig(req)` (model, voice, language, turn-taking and the fixed in-call tools, as data; no audio pipeline); the engine lists it
in `capabilities.voiceModels`, and the voice worker must be able to open its session (today the worker opens OpenAI's Live model only,
`apps/voice-worker/src/livekit/livekit-media.ts`, so a second voice model is also a worker change). A **call engine** declares its
`capabilities` (`telephony`, `voiceModels`, `transfer`, `dtmf`, `voicemailDetection`, `listen`: only what a real call proved) and
implements `placeCall(brief, deps)` returning a `CallHandle` whose events pass through `guardCallEvents`; it is the coarse,
experimental interface, and a second engine will show whether it is right. The web offers Join only with `transfer` and Listen in only
with `listen`.

The rules a provider never breaks are the [hard rules](decisions/voice-calls.md#7-the-seven-hard-rules-and-the-settings) and the
[threat model](security-voice.md); the decision record's [§2](decisions/voice-calls.md#2-four-kinds-of-provider) and
[§3](decisions/voice-calls.md#3-capability-table) describe the kinds and the capability table.

## What has not been verified

Owner testing, deferred until the owner's accounts exist (each needs a real call):

- The first outgoing call through Telnyx and LiveKit, and the Telnyx SIP connection's authentication (step 1).
- The OpenAI model that answers, and the delay per turn in English and Spanish.
- Phone menus and long holds with a speech-to-speech model; keypad tones landing; voicemail detection by the phrase lists on real greetings.
- How fast Stop and Hang up end a call (target under a second).
- Join's warm transfer, Listen in's audio, and the recording's mixed audio on a real call.
- The spam label a mobile carrier shows for the bought number.
- Cost per minute talking and on hold, compared with the providers' bills ([Costs](#costs)).

The commands for these measurements are in the spike's README (`console/apps/voice-worker/spike/`) and the decision record's
[§11](decisions/voice-calls.md#11-spike-results).

## The test phone menu

A small phone menu the project controls (E64.23, #1526; epic E64, #1503), so a call can be proven end to end against something real that is
not a business. It imitates no company: its wording and values are invented.

### What it does

1. It answers and asks for a keypad choice: "For billing, press 2. For anything else, press 1." Another key repeats the menu; three wrong
   keys and it says goodbye and hangs up.
2. It asks for an account number on the keypad, ending with the pound key.
3. It plays hold audio for a set time ("Please hold, your call is important to us…").
4. A scripted person speaks ("Hi, this is Sam in billing. How can I help you today?") and, once the caller has asked, gives a fixed
   value ("The balance on the account is 42.17.").
5. It records what it received: the choice, the account digits, every keypad entry with its stage, when each stage began, who hung up and
   when, and whether the test owner's number answered a transfer.

Every line exists in English and in Spanish ("Para facturación, oprima 2", "Por favor espere en la línea…"), so a call in either language
can be tested.

### One script, two drivers

The menu is one script, `apps/voice-worker/test-menu/menu-script.ts` (a state machine, no I/O), played by two drivers:

| Driver | File | Used by |
|---|---|---|
| Live: a second Telnyx number driven by Telnyx Call Control | `apps/voice-worker/test-menu/telnyx-menu.ts` | The live end-to-end (below), run by hand or by the workflow |
| Fake: the voice worker's media seam, with a scripted stand-in for the voice model | `apps/voice-worker/test-menu/menu-media.ts` | CI: `apps/api/test/voice-e2e.db.spec.ts` and `apps/voice-worker/test/test-menu.spec.ts` |

So what CI proves and what the live run proves are the same menu.

### Running the live menu

You need a Telnyx account with a Call Control application and two numbers on it: the **menu number** and the **test owner number** (the
number the console transfers a call to on Join). Run the menu where Telnyx can reach it over HTTPS, for example beside the console under
test behind its reverse proxy:

```bash
cd console
TELNYX_API_KEY=… TELNYX_PUBLIC_KEY=… MENU_NUMBER=+1… OWNER_NUMBER=+1… MENU_CONTROL_TOKEN=… HOLD_AUDIO_URL=https://… PORT=8790 \
  npm run test-menu --workspace=@hexactra/voice-worker
```

| Variable | What it is |
|---|---|
| `TELNYX_API_KEY` | The Telnyx API key (Call Control actions) |
| `TELNYX_PUBLIC_KEY` | The Telnyx public key from the portal: webhook signatures are checked with it |
| `MENU_NUMBER`, `OWNER_NUMBER` | The two numbers (E.164) |
| `MENU_CONTROL_TOKEN` | At least 24 characters; the end-to-end uses it to arm the menu and read its record |
| `HOLD_AUDIO_URL` | Optional: hold music (otherwise the hold is silent after the hold line) |
| `PORT` | Default 8790 |

Point the Call Control application's webhook at `https://<host>/telnyx/webhook`. The menu:

- refuses a webhook without a valid Telnyx Ed25519 signature or outside a 5-minute clock window;
- answers a call to the menu number only after it was **armed** (`POST /sessions` with the control token: language, hold seconds, the
  value the person gives); any other call is rejected, so a stray call costs nothing;
- answers a call to the owner number as the test owner ("This is the test owner. I have the call now."), and hangs up both legs about
  15 seconds later;
- hangs up on its own after 15 minutes;
- serves its record at `GET /sessions/{id}` (control token). **The record never holds the account digits**: only their SHA-256 and their
  count. Nothing is written to disk.

To make the account number something the agent can enter, save the fixture value (an invented number) for the test owner as a saved
value bound to the menu number. Note: no secrets provider can bind a saved value to a phone number yet (E64.11, `voice/call-secrets.ts`),
so until one can, the live **menu** scenario fails at the account step: the agent is told the value is not available and goes to the
owner. CI proves the keypad path with a fake source.

### The live end-to-end

`apps/voice-worker/test-menu/e2e-live.ts`, run by `.github/workflows/voice-e2e-live.yml` (started by hand: it places real calls and costs
money) or locally:

```bash
cd console
VOICE_E2E_CONSOLE_URL=https://… VOICE_E2E_TOKEN=… \
VOICE_E2E_MENU_URL=https://… VOICE_E2E_MENU_TOKEN=… \
VOICE_E2E_MENU_NUMBER=+1… VOICE_E2E_OWNER_NUMBER=+1… VOICE_E2E_ACCOUNT_NUMBER=… \
npm run e2e:live --workspace=@hexactra/voice-worker -- [--only menu|stop|transfer]
```

The token is a personal access token of the test owner, whose Phone switch is on and whose transfer number is the test owner number
(the preflight checks both). `VOICE_E2E_ACCOUNT_LABEL` names the saved value (default `Test line account number`);
`VOICE_E2E_STOP_TARGET_MS` is the Stop target (default 3000).

| Scenario | What it asserts |
|---|---|
| `menu` (English, then Spanish) | The run succeeded with one call, `completed`; the person's value is in the call's reported facts; the menu got the choice and the saved account number (compared by digest); the call went through hold to the person; the account number is in no turn, call, run or trace export |
| `stop` | The owner's Stop (`POST /api/runs/{id}/cancel`) during the hold: the menu hears the hang-up within the target (an upper bound, polled every 100 ms); the call ends `stopped`, the run `cancelled` |
| `transfer` | The owner's Join (`POST /api/runs/{id}/calls/{callId}/join`) once the person speaks: the test owner's number answers; the call ends `transferred` |

The summary goes to the job summary with numbers masked (last 4 digits). **Without the configuration it prints `skipped: not configured`
and exits 2, and the workflow fails**: a run that did not happen never reports success. It exits 0 only when every scenario passed.

### In CI, with the phone faked

`apps/api/test/voice-e2e.db.spec.ts` (the db tier) runs the same three scenarios through the real console runner (`phone_call` through
`executeTool`), the real calls service, the real LiveKit call engine provider and the real voice worker on loopback ports, with the menu
on the worker's media seam, a scripted agent model and a fake source of saved values. It asserts from server-recorded facts (the call row,
its outcome, the reported value, the step, the secrets activity) and from the menu's record, and that the account digits appear in no
turn, step, call or run row, trace export, span, log line, worker log line or model message. It also covers the two lessons a benchmark
trial cannot host (a trial is never offered a call, E56.1): a number read on a page is refused and nothing reaches the worker, and a call
whose outcome is unknown is not redialled without the owner.

## Where things are

| What | Where |
|---|---|
| The tool, the phone family, the number gate, the brief | `console/packages/hexactra-voice-agent` ([README](../packages/hexactra-voice-agent/README.md)) |
| Providers, registry, settings, diagnostics, error codes | `console/apps/api/src/voice/` |
| A run's calls (rows, turns, Join, Listen in) | `console/apps/api/src/voice/calls/` |
| The binding into a run | `console/apps/api/src/runner/host/voice-availability.ts`, `voice-port.ts`, `voice-join.ts`, `voice-secrets.ts` ([runner.md](runner.md#phone-calls-in-runs-e6410)) |
| Call audio | `console/apps/api/src/recordings/call-recordings.*` ([recordings.md](recordings.md#call-audio-e6419-1522)) |
| The voice worker | `console/apps/voice-worker/` ([README](../apps/voice-worker/README.md)) |
| The web | `apps/web/src/voice/` (Phone card, provider cards), `pages/AdminVoicePage.tsx`, `components/RunCalls.tsx`, `RunCallLive.tsx`, `ListenIn.tsx`, `taskForm/PhoneCallsSection.tsx` |
| MCP | `console/apps/api/src/mcp/run-calls.ts` ([parity.md](parity.md)) |
