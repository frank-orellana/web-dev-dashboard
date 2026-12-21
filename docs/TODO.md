# TODO

Open items from the December 2026 audit (performance, security, good practices) that are not fixed in code.
A paired device is trusted like this PC (see the threat model in AGENTS.md), so what a paired device can
already do is not listed. Items that now have a warning in the UI or the README say so.

## Security

- **The device cookie reaches every server on this PC.** Cookies ignore ports, so a paired phone sends
  its device token to any web server it opens on this PC's address, not only to the dashboard and the
  tools that use `web-dev-dashboard/guard`. A dev server of some other project, or a package's script
  that serves a page, could log the token and then use the dashboard as a paired device (start
  servers, run scripts). *Warned in the README ("What the guard does not cover").* Ideas for a fix: a
  separate token per tool, or tools that check the token by asking the dashboard instead of receiving
  the dashboard's own token.
- **Pages on any port of this PC count as the same site.** The dashboard API checks the full origin,
  but the guard lets a page on another port of the same host call a tool (that is how a dev server
  calls its API). *Documented in the README.* A fix would let a tool list the origins it accepts.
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

- **The pairing screens are tested only by hand.** The browser tests (`pnpm test:ui`) cover the main pages
  with network access off. The pairing form (it appears only with network access on) and
  `PairingGate.vue` on another device are not covered. Before relying on them, test pairing from a phone
  over HTTP and HTTPS, revoking it, and an expired device.
- **No formatter.** ESLint runs in CI (`pnpm lint`) and finds errors, but nothing fixes layout. Add a
  formatter if the code style starts to drift.
