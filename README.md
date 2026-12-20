# web-dev-dashboard

A local developer dashboard. It starts and watches a project's dev, preview and tool servers, shows
their health and logs, runs the project's documented `package.json` scripts, pairs LAN devices, and
lists other local checkouts of the same project.

It is configured per project by a `dev-console.json` file in the project's root. Nothing about a
particular project is built in.

## Use it on a project

```sh
pnpm add -D web-dev-dashboard      # or link it while developing it
pnpm exec web-dev-dashboard        # from the project's root; open http://localhost:5190
```

The workspace is the folder you start it from, or `CONSOLE_ROOT` when set. The UI is served from
the package's `dist/`, so run `pnpm build:app` in the package after changing the UI.

## Configure it: dev-console.json

`dev-console.json` (checked against `dev-console.schema.json`, exported by the package):

| Key | Meaning |
|---|---|
| `services` | Long-running servers to start, stop and health-check. Without this, a `dev` or `start` script and a `preview` script are found automatically. |
| `toolsDirs` | Folders (relative to the project) whose sub-folders with a `dev` script are listed as tool apps. Nothing is scanned unless named here. |
| `commandDocs` | A markdown file whose tables pair a purpose with a run command, used to describe scripts the `scripts` key does not cover. |
| `scripts` | Documentation for each `package.json` script: `summary`, `details`, `category`, `runnable`, `reason`, `params`, `examples`. |

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `CONSOLE_PORT` | `5190` | Port of the dashboard. |
| `CONSOLE_HOST` | `0.0.0.0` | Address the standalone server listens on. |
| `CONSOLE_ROOT` | the working folder | The project the dashboard manages. |
| `CONSOLE_ENVIRONMENTS` | `~/.web-dev-dashboard/environments.json` | Registered checkouts. |
| `CONSOLE_DEVICES` | `~/.web-dev-dashboard/devices.json` | Paired LAN devices. |

## Let your own tools use the pairing

A tool that other devices on the LAN may open can allow only this PC and paired devices:

```ts
import { allowDevice } from 'web-dev-dashboard/guard';

const server = http.createServer((req, res) => {
  if (!allowDevice(req, res)) return;   // answers 302 to the pairing page, or 401
  // ...
});
```

## Develop it

```sh
pnpm install
pnpm dev                                  # the UI with hot reload; set CONSOLE_ROOT to manage a project
pnpm test                                 # unit tests (no project needed)
pnpm build                                # type check
pnpm build:app                            # build the UI served by the standalone server
```

The HTTP API is documented in [API.md](API.md).
