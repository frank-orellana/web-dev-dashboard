# TODO

Open items from the December 2026 audit (performance, security, good practices) that are not fixed in code.
A paired device is trusted like this PC (see the threat model in AGENTS.md), so what a paired device can
already do is not listed. Items that now have a warning in the UI or the README say so.

## Security

- **The tool cookie reaches every server on this PC.** Cookies ignore ports, so a paired phone sends
  its tool token to any web server it opens on this PC's address. It opens only tools that use
  `web-dev-dashboard/guard`, not the dashboard (that token stays in the page's local storage).
  *Documented in the README ("What the guard does not cover").* A fix would be a token per tool.
- **Pages on any port of this PC count as the same site.** The dashboard API checks the full origin,
  but the guard lets a page on another port of the same host call a tool (that is how a dev server
  calls its API). *Documented in the README.* A fix would let a tool list the origins it accepts.
