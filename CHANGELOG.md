# Changelog

## Unreleased

- The browser tab now reads `WDD - <project name>`, followed by the environment's name when there is more than
  one, as in `WDD - shop - shop-copy-2`.

## 0.4.1 - 2026-12-26

- Fixed: restarting the dashboard after upgrading it started the old version again.

## 0.4.0 - 2026-12-25

- Parameters of commands and services can be picked under **Options**: checkboxes, lists and text fields, or
  typed freely. Each browser remembers them and shows the command it will run. Vite apps offer `--host` and
  `--port` without any configuration.
- Server links can be copied. On the PC itself, the addresses for other devices are listed too.

## 0.3.0 - 2026-12-22

- HTTPS certificates can optionally be signed by a local certificate authority: install it once on a device
  and its browser stops warning.
- The log drawer can show earlier runs of a command or service. The last five are kept.
- Fixed: a paired device was sent from a tool back to the dashboard after pairing with a second dashboard on
  the same PC, or with a cookie left by an earlier version. Opening the dashboard now repairs it.
- A server another environment is running can be started alongside it, on the next free port if the server
  moves by itself. **Restart** there is now **Take over**.
- Fixed: stopping a server started beside another environment's also stopped that one.
- Web addresses in logs are links.
- On another device, a browser can be set to open tools at localhost (for `adb reverse`), for all of them or
  one tool at a time under its Advanced options.
- Environments can be renamed, and their folders changed, from the Environments tab.
- The dashboard has its own icon.

## 0.2.0 - 2026-12-21

- Favorite commands are shared by every device and listed in their own section.
- The address follows the tab, environment and open log, so refresh and Back work.
- Servers and commands started from the dashboard keep running when it restarts or stops, and it takes them
  back afterwards. `DASHBOARD_STOP_ON_EXIT=1` restores the old behaviour.
- Paired devices now stay trusted for 30 days by default instead of 7. A default already saved is kept.
- The Devices tab says when network access is saved but needs a restart before devices can pair.
- Command descriptions can be collapsed; each browser remembers that.
- The header has icon buttons beside the title and fits a phone screen.
- Fixed: opening the dashboard on this PC by its network address asked it to pair like another device.
- Fixed: on a phone, a command with arguments squeezed its description into a narrow column.

## 0.1.0 - 2026-12-20

First release.

- A local dashboard for a project's dev, preview, API and tool servers: start, stop and restart them, see
  their health, and read their logs.
- A Commands tab for the project's `package.json` scripts, with descriptions and safe one-shot runs.
- Register other checkouts and worktrees as environments and switch between them.
- Pair phones and tablets on the same network with a one-time code or QR code. Network access is off until
  you turn it on in the Devices tab, and HTTPS is optional (the tab can create a certificate for this PC).
- Paired devices are named after their browser, can log out, and return to the pairing screen when revoked.
- With HTTPS on, `http://` links to the dashboard are sent on to `https://`.
- `dev-dashboard.json` to describe services and scripts, and a JSON schema for it.
- An HTTP API under `/dashboard-api/` for scripts and AI agents, documented in `API.md`.
- `web-dev-dashboard/guard` to protect your own tools with the same pairing.
- A paired device holds two tokens: one for the dashboard (kept in the page, never sent to other servers on
  the same address) and one for guarded tools (a cookie, which opens nothing in the dashboard).
- Starting the dashboard again joins the one already running instead of starting a second one. `--new`
  starts a separate dashboard on the next free port.
- Runs on Windows, Linux and macOS. Tested on Windows and Ubuntu; macOS is covered by CI only.
