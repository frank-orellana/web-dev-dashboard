# Set up web-dev-dashboard for a project (for AI agents)

Written for: an AI coding agent that has been asked to set up web-dev-dashboard for the user's
project. Read this whole file before you start.

Goal: the user can see and start the project's servers and scripts in the dashboard, and the
dashboard describes each script correctly. Keep the project's own files changed as little as
possible.

## 1. Check the basics

- Node.js 22.18 or newer: `node --version`.
- The project folder is the one with `package.json`. Call it `<project>` below.

## 2. Get the dashboard outside the project

Do not add the dashboard to the project's dependencies. Clone it into a sibling folder, or wherever
the user keeps tools:

```sh
git clone <dashboard-repo-url> <tools>/web-dev-dashboard
cd <tools>/web-dev-dashboard
npm install
```

If the folder already exists, reuse it and run `git pull` only if the user agrees.

## 3. Start the dashboard for the project

Starting the dashboard is safe to repeat. If one is already running on the port (the default is 5190;
`DASHBOARD_PORT` may differ), the start adds the project's folder to it and exits. Check first whether one
is running, to know its address:

```sh
curl -s http://127.0.0.1:5190/dashboard-api/health
```

- A `200 { "ok": true, ... }` response means a dashboard is running. Use it: `environments[]` lists the
  folders it manages, and the start below adds the project to it.
- A connection refusal means none is running. Start one, managing the project:

```sh
cd <tools>/web-dev-dashboard
DASHBOARD_ROOT=<project> npm run serve            # macOS, Linux
```

```powershell
cd <tools>\web-dev-dashboard
$env:DASHBOARD_ROOT = "<project>"; npm run serve  # Windows PowerShell
```

Run the server in the background or in its own terminal. Do not leave it attached to your own shell.
If the port is taken by another program, the server starts on the next free port and prints it. Use that
address for every later request. Add `-- --new` to start a separate dashboard even when one is running.

## 4. Read what the dashboard already sees

Before you change anything, see what it recognizes:

- `GET /dashboard-api/services?env=primary`: the project's servers, with `state`, `url` and `managed`.
- `GET /dashboard-api/state`: all services and scripts. For each script, `runnable` says whether the
  dashboard runs it here, `reason` says why not (for example `longRunningServer`, `gitPush`,
  `publish`, `interactive`), and `tool` names the program it recognized.

Most projects need no configuration beyond this. Recognition already covers the common dev servers,
bundlers, type checkers, linters, test runners and deploy tools.

When you call the API with a body (a `POST` or `PATCH`), send `Content-Type: application/json`. The
dashboard refuses a body sent with any other type (`415`), and it refuses requests from other websites
(`403`).

## 5. Add dev-dashboard.json only where recognition is wrong or missing

Create `<project>/dev-dashboard.json` only if step 4 shows a problem, such as:

- a server the dashboard does not list (add it under `services`);
- a sub-folder with its own `dev` script that should appear as a tool (add its folder under
  `toolsDirs`);
- a script whose description is misleading or missing (document it under `scripts`).

Rules:

- The file is checked against `dev-dashboard.schema.json`, in the dashboard's folder. Read it before
  you write the file, and use only the keys it defines.
- An entry in `dev-dashboard.json` always overrides recognition. Keep entries to what is needed.
- Scripts' `category` must be one of: `app`, `quality`, `perf`, `assets`, `data`, `release`, `other`.
- Do not document a script that recognition already describes correctly.

Minimal example:

```json
{
  "scripts": {
    "build:models": {
      "summary": "Regenerates the model files from the schema.",
      "category": "data"
    }
  }
}
```

## 6. Verify

1. Re-query `GET /dashboard-api/services?env=primary` and `GET /dashboard-api/state`. The changed
   script or service should now show the intended `reason`, `runnable` or `state`.
2. If you added a service, start it from the dashboard's API (`POST .../ensure`) and check that it
   reaches `running`. Stop it afterwards unless the user wants it running.

## 7. Ask the user first

Do not do these yourself. They change security or shared state:

- **Pairing devices.** Generating pairing codes, pairing a phone, renaming or revoking devices, and
  changing lifetimes or the default lifetime all decide who can control the dashboard. Ask the user.
  These calls work only from the PC that runs the dashboard; from anywhere else they return `403`.
- **Network exposure.** The dashboard listens on `127.0.0.1` by default, so no other device can reach
  it. Turning on network access (the **Network access** card on the Devices tab, or `DASHBOARD_HOST`)
  lets devices on the LAN reach it once they are paired. Turning on HTTPS (`DASHBOARD_TLS_CERT` and
  `DASHBOARD_TLS_KEY`, or the same card) needs a certificate. Ask the user before you change either.
- **Folders and commands.** Adding a folder or a custom service command also runs that folder's code
  when it starts. Ask before you register one that the user did not name.
- **Stopping the dashboard.** Stop only a dashboard you started, with
  `POST /dashboard-api/dashboard/stop`. Never stop processes by name or by port.
- **Committing.** Do not commit `dev-dashboard.json` unless the user asks. Never touch files under
  `~/.web-dev-dashboard/` (the devices and environments stores).

## 8. Report back

Tell the user, briefly:

- where the dashboard is installed and which command starts it;
- the URL (`http://localhost:5190`, or the port in use);
- which servers and scripts it found, and anything you added to `dev-dashboard.json`;
- anything you did not verify.

## Reference

- HTTP API, including the agent rules for starting and reusing services: [API.md](../API.md)
- Config keys and their meaning: [README.md](../README.md#configure-a-project-devdashboardjson)
- Config schema: [dev-dashboard.schema.json](../dev-dashboard.schema.json)
- Working on the dashboard's own code: [AGENTS.md](../AGENTS.md)
