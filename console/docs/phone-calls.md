# Phone calls

<!-- The owner guide for phone calls (E64.22, #1525) goes above this section. -->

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
