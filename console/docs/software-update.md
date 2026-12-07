# Software update: update the console from Administration or the API

Administrators can update the deployed console from **Administration → Software update**. The page offers the same choices `hexactra deploy update` offers in the terminal UI, and shows the update's progress live. An API client holding an administrator's personal access token can do the same through `/api/admin/software-update`. Claude, for example, can start an update and follow it to the end.

The feature is the platform's `software-update` slice. Design, threat model and every error code:
- [spec](https://github.com/marinoscar/EnterpriseAppBase/blob/main/docs/specs/software-update.md)
- [runbook](https://github.com/marinoscar/EnterpriseAppBase/blob/main/docs/runbooks/software-update.md)

This page covers what is specific to the console.

## How it works

The update recreates the `api` container in the middle of the run, so the API cannot run the update itself. It works through a host runner instead:

1. The API writes a signed request into `<deploy root>/update-spool/requests/`.
2. A systemd unit on the host runs `hexactra deploy runner process`.
3. That calls the same update pipeline as `hexactra deploy update`, including the console's own steps:
   - `edge-websockets`: WebSocket forwarding at the host proxy.
   - `fabric-connect`: connecting to the bundled fabric.
4. The runner writes each step's state and the log back into the spool.
5. The API reads them back, and the page and the API report them.

## Set it up once per server

1. Run one update from the terminal: `hexactra deploy update`, from the deployment folder (`/opt/infra/apps/hexactra`).
   - It provisions `UPDATE_RUNNER_SECRET` in `infra/compose/.env` and the spool mount for the `api` container.
   - Its `update-runner` step installs the runner, or refreshes it. This works when you run as root or can use `sudo` without a password.
   - Otherwise the step is skipped, and its line gives the command to run once:

     ```bash
     sudo env "PATH=$PATH" hexactra deploy runner install
     ```

     A plain `sudo hexactra …` fails with `command not found`: sudo drops the folder that holds `hexactra` and its Node.
2. Check it:
   - `hexactra deploy runner status` reports the runner as installed, and `User` names the account that owns the deployment.
   - Administration → Software update shows **Runner installed**, **runs as** that account.
   - **Check for updates** on the page succeeds.

The runner runs as the account that owns the checkout (`<deploy root>/repo`), the same account you deploy with from the terminal. It is never root: as root, git refuses another user's checkout ("dubious ownership"), and an update would leave root-owned files behind. To move a runner installed by console 1.266.0 or 1.266.1 (which ran as root), run `hexactra deploy update`, or the install command above, once.

Every `deploy install`, `deploy update` and `deploy uninstall` on the server takes one host-wide lock, whatever the app. That includes an update the runner starts. Two apps on one server therefore never build or reload the shared proxy at the same time: the second waits and says so in its log. `--lock-timeout <minutes>` (default 60) and `--no-host-lock` change this. `--skip-update-runner` leaves the runner alone.

`hexactra deploy runner uninstall` removes the runner. `hexactra deploy uninstall` removes it too.

## Update from the page

1. **Check for updates** shows how many commits the server is behind, plus the latest tags.
2. **Update…** opens the wizard:
   - **Version:** a ref (empty follows the tracked branch) and the new version, or **Don't bump the version**.
   - **Options:** rebuild, no cache, skip the seed, skip the proxy, maintenance window, and so on.
   - **Back up the database first:** on by default.
   - **Review:** type `UPDATE` to start.
3. The page follows each step and the log. While the API restarts it says it is reconnecting, then continues.
4. A failed run offers **Roll back**: the wizard prefilled with the previous commit and **Rebuild** on.

## Update from the API (an agent)

Use an administrator's personal access token. The routes are under `/api/admin/software-update`:

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | What is deployed, whether the runner is installed, the last check and the active run |
| POST | `/check` | Check for updates; poll `GET /` for the result |
| GET | `/form` | The form's defaults and the option list |
| POST | `/runs` | Start an update; answers `202` with the run |
| GET | `/runs/{id}` | The run's status and each step's state |
| GET | `/runs/{id}/events?after=<n>` | The log after event `n`; pass back `nextAfter` |
| POST | `/runs/{id}/cancel` | Cancel |

The body of `POST /runs` is `{ "confirmation": "UPDATE", "ref"?, "appVersion"?, "noVersionBump"?, "options"?, "backupFirst"? }`.

The loop:
1. Start the run.
2. Poll the run and its events every 5 seconds.
3. Retry connection errors and `502` / `503` / `504` for up to 5 minutes while the `api` container restarts.
4. Stop at `succeeded`, `failed`, `cancelled` or `lost`.

The read routes and cancel answer during maintenance mode too. A copy-paste script is in the platform's [API conventions](https://github.com/marinoscar/EnterpriseAppBase/blob/main/docs/API.md), under "Driving a software update from an agent".

## What stays in the terminal

- **Database role and credential options:** rotating the app password, creating or re-owning a role, allowing a superuser. They never cross the spool.
- **`--lessons`**, which runs the lessons benchmark pack after a deploy. The console's CLI reads it before the platform's command runs, so the runner cannot pass it.

Run `hexactra deploy update` on the server for any of these.

## No MCP tool

Updating the deployment is an administrator's action on the server. Hexactra's MCP server offers no tool for it, and no MCP scope grants it. An agent uses the REST API with an administrator's personal access token ([parity](parity.md#what-in-app-software-update-added-1470)).
