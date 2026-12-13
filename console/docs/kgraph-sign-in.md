# Site sign-in routines

Sign-in is the riskiest step of a run, and the model is bad at it: it reads the page, types the username, looks again, ticks "keep me signed in", misses the dialog that opens, submits under it, waits, retries. Each of those is a model call, and each is a chance to go wrong. A **sign-in routine** (E59.1, #1292) is the sign-in of one site as your own clean run did it. On later runs the harness replays it with no model call per step, and the model takes over only when the page does not match.

Part of the [Knowledge Graph](knowledge-graph.md): **off unless the Knowledge Graph is on for the run** (the deployment's switch and yours, and the task in Learn only or Learn and reuse, or a chat or one-off run with **Use in chats and one-off runs** on). Never in a benchmark trial. With it off, a run is exactly as before.

## What a routine is

One per site (registrable domain, `att.com`), stored in the table `kg_sign_in_routines`:

- the steps, in order: the username field, the password field (or both on one page), and the sign-in controls clicked between and after them (Continue, Sign in, the code method, "send the code", Skip, Verify);
- for each step, where it acts: the selector your run used, then its stable forms (a React id such as `#:r9:-email` changes on every load, so `input[id$="-email"]` is kept too), then the kind of field it is (a password field, a one-time-code field);
- the second step the site asked for: none, a code by **email**, or the saved login's **authenticator** code (a code by text message is never in a routine: it is yours to give);
- the typical wait for a step's element, from the busy waits your run met (8 to 60 s);
- the saved login it used, **by its label**.

It holds no value: no password, code, username, page text or model words. A selector or label that looks like secret material is refused.

## How it is learned

At the end of a run that **succeeded** and signed in with a **saved login**, from the run's own step rows (the same rule as procedures: server-recorded facts only). The sign-in is the steps from the first saved-login typing to the last sign-in step (the password, an emailed or authenticator code) and the sign-in controls clicked right after it. It is learned only when it was **clean**:

- no question to you before the sign-in ended (a run you had to help sign in teaches nothing);
- every step of it worked, and the page did not keep loading;
- nothing but saved-login typing, codes and sign-in clicks: no typed text, no click by position, no navigation, no repeated password, no harness retry. One exception: a click by position (or by mark) right after the password was typed without Enter, that the page answered by finishing a load or with a code step, submitted the sign-in; it is learned as the typing's own Enter, never as a position (#1486). Plan updates in between are ignored;
- every click's selector reads as a sign-in control (continue, sign in, verify, keep me signed in, send the code, skip). A selector with a payment, send, delete, cancel, allow or sign-out word is refused.
- it submits: after the last saved-login typing, either the typing pressed Enter, or a code step or a sign-in click (continue, sign in, verify, choose the code method, send the code) follows. A sign-in that a click by position submitted would end on typing a routine cannot get past, so it is not learned (#1485).

A site keeps its active routine: a later clean run does not replace it. After **three replays in a row that did not match**, the routine retires, and the next clean signed-in run learns it again. **Delete everything learned** (Settings → Knowledge Graph, `DELETE /api/kgraph`) deletes the routines too.

## How it is replayed

1. After a navigation or a click, the browser toolset asks the host whether the page is the sign-in page of a site with an active routine not yet tried in this run (the first step's field, or the password field, is on the page). If so, the model reads "This is the sign-in page of att.com. Hexactra signs in here with the routine…" and its turn ends there.
2. Before the next model call, the harness replays the routine. Every action is a tool of the run, through the one wrapper every tool goes through (`executeTool`: Stop and Pause first, the site and risk gates, intent recording, the step):
   - `saved_logins`, then `sign_in_with_saved_login`: the fabric types the saved login (you never see it, the model never sees it). The tool ticks "keep me signed in", confirms its "Heads up" dialog, never submits under a dialog, checks what landed in the field, waits on a busy page and retries once;
   - `click`: a real, trusted click;
   - `type_email_code`: the code from your mailbox, typed by the fabric;
   - `type_saved_code`: the saved login's authenticator code.
3. A step's element is the first candidate that matches exactly one visible element, looked for while the page draws it. An optional control (Skip, a dialog's button, a "keep me signed in" box, the code method) that is not there is passed over; so is a username the site remembered (its password field is already there). A site that asks no code this time (a trusted device) is signed in when the sign-in field is gone.
4. The run gets one step and the model one line:
   - **"Signed in with the routine for att.com (no model calls)"**, or
   - **"Routine did not match at step N: the password field (#password) is not on the page"** (or the tool's own reason). The model carries on from the page as it is.

One try per site per run. An error in the replay is caught and handed to the model; it never fails the run.

## Why it needs no review

Procedures that send, pay or change a recipient wait for your review; a routine does not, because it cannot do any of those things:

- it types only the saved login you saved for that exact site (the fabric reads the page's origin at the moment of typing, as always) and a code from your own mailbox or authenticator;
- it clicks only controls whose recorded selector reads as a sign-in control, and a payment, send, delete or sign-out word is refused when it is learned and again when it is read back;
- every action passes the same gates as the model's own; the routine grants nothing (no site, no account, no recipient, no secret, no approval).

## What it saved

The replays `apps/api/test/kgraph-sign-in-replay.db.spec.ts` run the owner's two sites through the real runner, a fake site and a scripted model:

| Site | Model calls for the sign-in, without the routine | With the routine |
|---|---|---|
| AT&T (user ID page, password page with "Keep me signed in" and its "Heads up" dialog) | 3 | 0 |
| Marriott (email and password with React ids, Sign in, email method, send code, the emailed code, skip, verify) | 6 | 0 |

A scripted model, not a measurement of a live one. The real-Chrome test `apps/chrome-extension/tests/sign-in-routine-real-chrome.test.ts` replays both routines on AT&T-like and Marriott-like pages with the extension's real click and type.

## Known gaps

- There is no page, API route or CLI command to list or forget one routine; **Delete everything learned** removes them all. The run's step says which routine ran.
- The routine is tried only after a navigation, a click, a key press or a submit lands on the sign-in page. A run that arrives there another way signs in with the model.
- While a saved procedure replays (a `reuse` run), the routine is not bound; it applies once the agent loop runs.
