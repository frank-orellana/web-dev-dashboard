# TODO

Open items from the December 2026 audit (performance, security, good practices) that were not fixed
in code. Fixed items are in the pull requests of that audit. A paired device is trusted like this PC
(see the threat model in AGENTS.md), so what a paired device can already do is not listed.

## Security

- **The device cookie reaches every server on this PC.** Cookies ignore ports, so a paired phone sends
  its device token to any web server it opens on this PC's address, not only to the dashboard and the
  tools that use `web-dev-dashboard/guard`. A dev server of some other project, or a package's script
  that serves a page, could log the token and then use the dashboard as a paired device (start
  servers, run scripts). Ideas: a separate token per tool, or tools that check the token by asking the
  dashboard instead of receiving the dashboard's own token.
- **Plain HTTP on the network sends pairing codes and device tokens in the clear.** Anyone on the same
  Wi-Fi who can watch traffic can copy a device token. HTTPS is available in the Devices tab; consider
  warning in that tab while network access is on without HTTPS.
- **Pages on any port of this PC count as the same site.** The dashboard API checks the full origin,
  but the guard lets a page on another port of the same host call a tool (that is how a dev server
  calls its API). Any other local web server is trusted the same way. Document it in the README, or
  let a tool list the origins it accepts.
- **One person on the network can lock out pairing for everyone.** After 30 wrong codes in 10 minutes
  from any addresses, all pairing stops for 10 minutes. That limit protects the six-digit codes, so it
  should stay; the Devices tab could say why pairing is refused.
- **A tool behind a proxy looks local.** If a dev server proxies requests to a tool that uses the guard
  and rewrites `Host` to `localhost` (Vite's `changeOrigin`), every proxied request comes from
  127.0.0.1 with a local `Host`, and the guard lets it in without pairing. Say in the README that the
  guard must run in the server that faces the network.
- **Error messages are sent back as they are.** `api.ts` answers any thrown error with its message,
  which can include local paths. Paired devices may see paths anyway, so this is low priority.

## Performance

- **Every log line goes to every open page and phone.** `appendLog` sends one event per line to every
  event stream, whether or not the page shows that log, and the UI copies its 500-line array for each
  line. A chatty dev server or a long build sends a lot of traffic to phones over Wi-Fi. Ideas: send
  log lines only to streams that asked for that log, and batch lines (for example every 100 ms).
- **The guard reads `devices.json` on every request.** `DeviceStore.verifyToken` reads and parses the
  file for each request from a paired device, so a phone loading a dev server with hundreds of modules
  reads it hundreds of times. Cache the parsed file and read it again only when its modified time or
  size changes.
- **Snapshots read package.json and dev-dashboard.json each time.** `getSnapshot()` reads them for
  every environment on each state change. Small files, but they could be cached like the git state.

## Good practices

- **`test/git-info.test.ts` can fail where git skips the clean filter.** Its own first check (that plain
  `git status` runs a repository's clean filter after a file's time stamp changes) did not hold in one
  Linux container with git 2.43, though it passes in CI on Ubuntu and Windows. Make that check skip the
  test instead of failing it when the trap does not fire.
- **The pairing screens are tested only by hand.** The browser tests (`pnpm test:ui`) cover the main pages
  with network access off. The pairing form (it appears only with network access on) and
  `PairingGate.vue` on another device are not covered. Before relying on them, test pairing from a phone
  over HTTP and HTTPS, revoking it, and an expired device.
- **No lint or format check.** Add one to CI once the code style is settled.
