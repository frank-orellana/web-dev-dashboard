#!/usr/bin/env node
// Detached standalone server for the dev dashboard.
// Serves the built UI from dist/ and the /dashboard-api/* endpoints without Vite.
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import { dirname, extname, relative, resolve, sep, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccessController, validateTls } from './access.ts';
import { createDashboardApiHandler } from './api.ts';
import { DeviceStore, getLanUrls } from './devices.ts';
import { findRunningDashboard, joinDashboard, parseLaunchArgs, planLaunch } from './launch.ts';
import type { JoinResult, LaunchArgs, RunningDashboard } from './launch.ts';
import { DashboardManager } from './processManager.ts';
import { EnvironmentStore } from './store.ts';
import { createTlsFront } from './tlsFront.ts';
import { setBaseHeaders, uiCacheControl, UI_CONTENT_SECURITY_POLICY } from './security.ts';

/**
 * The folder that holds package.json. It is one level up from server/ in the repository, and two
 * levels up from lib/server/ in the published package, so it is found rather than assumed.
 */
function findPackageRoot(start: string): string {
  let dir = start;
  while (!existsSync(join(dir, 'package.json'))) {
    const parent = dirname(dir);
    if (parent === dir) return resolve(start, '..');
    dir = parent;
  }
  return dir;
}

const dashboardDir = findPackageRoot(dirname(fileURLToPath(import.meta.url)));
// The path this was started through, which a restart runs again. Unlike import.meta.url it keeps the links in it:
// an upgrade points node_modules/web-dev-dashboard at the new version's folder.
const startScript = process.argv[1];
const distDir = resolve(dashboardDir, 'dist');
// The workspace the dashboard manages: DASHBOARD_ROOT, or the folder it was started from.
const defaultRepoRoot = resolve(process.env.DASHBOARD_ROOT || process.cwd());
// The port to start from. The port actually used is chosen below, after the arguments are read.
const startPort = Number(process.env.DASHBOARD_PORT || process.env.PORT) || 5190;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

// Network access: this PC only over HTTP unless the host has turned on LAN access or HTTPS.
const access = new AccessController();
const running = access.running;
const problem = access.problem();
/** Ends a start that cannot go on. A restart that started this process is told why. */
function fail(message: string): never {
  console.error(message);
  process.send?.({ error: message });
  process.exit(1);
}
if (problem) fail(`Cannot start the dashboard: ${problem}`);
if (running.tls) {
  try {
    validateTls(running.tls);
  } catch (err) {
    fail(`Cannot start the dashboard with HTTPS: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// One dashboard per PC by default: join the one already on this port, or start on a free port.
// `--new` starts a separate dashboard; `--port <n>` changes the port to start from.
let launchArgs: LaunchArgs;
try {
  launchArgs = parseLaunchArgs(process.argv.slice(2));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const planned = await planLaunch({
  startPort: launchArgs.port ?? startPort,
  folder: defaultRepoRoot,
  forceNew: launchArgs.forceNew,
}).catch((err: unknown) => {
  console.error(`Cannot start the dashboard: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

/** Prints where the running dashboard is, and that this folder is now in it. */
function reportJoin(dashboard: RunningDashboard, join: JoinResult): void {
  console.log(`A dashboard is already running at ${dashboard.protocol}://localhost:${dashboard.port}.`);
  console.log(
    join.registered
      ? `Added ${defaultRepoRoot} to it as "${join.name}".`
      : `${defaultRepoRoot} is already in it as "${join.name}".`,
  );
  console.log('Open it to see this project. Use --new to run a separate dashboard on another port.');
}

if (planned.kind === 'join') {
  reportJoin(planned.dashboard, planned.join);
  process.exit(0);
}

const PORT = planned.port;
// Child processes started from the dashboard inherit this, and so do tools that read it.
process.env.DASHBOARD_PORT = String(PORT);
if (PORT !== planned.requestedPort) {
  console.log(`Port ${planned.requestedPort} is in use. Starting a separate dashboard on port ${PORT}.`);
}

const store = new EnvironmentStore(defaultRepoRoot);
const devices = new DeviceStore();
const manager = new DashboardManager(store, { self: { root: dashboardDir, port: PORT, protocol: running.protocol } });

/** How long a restart waits for the new process to listen before giving up on it. */
const RESTART_TIMEOUT_MS = 20_000;
/** Why the last restart did not happen, shown to the host. */
let restartError: string | undefined;

/** Starts the replacement process. Resolves once it listens (undefined), or with why it did not. */
function startReplacement(): Promise<string | undefined> {
  // The arguments are passed on, so a `--new` dashboard restarts as a separate one.
  const child = spawn(process.execPath, [startScript, ...process.argv.slice(2)], {
    cwd: process.cwd(),
    env: process.env,
    detached: true,
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  });
  return new Promise((done) => {
    let reason: string | undefined;
    const timer = setTimeout(() => {
      child.kill();
      done(reason ?? 'The new process did not start listening in time.');
    }, RESTART_TIMEOUT_MS);
    const finish = (result: string | undefined) => {
      clearTimeout(timer);
      done(result);
    };
    child.on('message', (message: unknown) => {
      if (message === 'ready') {
        child.unref();
        finish(undefined);
      } else if (typeof message === 'object' && message !== null && 'error' in message) {
        reason = String(message.error);
      }
    });
    child.on('error', (err) => finish(err.message));
    child.on('close', (code) => finish(reason ?? `The new process ended (code ${code}). See the terminal of the dashboard.`));
  });
}

const restartSelf = async () => {
  console.log('Restarting the dev dashboard...');
  restartError = undefined;
  // Open event streams never end by themselves, so close() alone would wait for them forever.
  await new Promise<void>((done) => {
    server.close(() => done());
    closeAllConnections();
  });
  const failure = await startReplacement();
  if (failure === undefined) {
    await manager.dispose();
    process.exit(0);
  }
  // Keep serving with the settings this process started with, so the host can see why and fix them.
  restartError = failure;
  console.error(`Restart failed: ${failure}`);
  server.listen(PORT, running.host);
};

const handleApi = createDashboardApiHandler(manager, {
  devices,
  port: PORT,
  access,
  onRestart: restartSelf,
  restartError: () => restartError,
  onStop: () => shutdown(),
});

const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
  if (await handleApi(req, res)) return;

  setBaseHeaders(res);
  res.setHeader('Content-Security-Policy', UI_CONTENT_SECURITY_POLICY);

  if (!existsSync(distDir)) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Dashboard UI is not built yet. Run the "build:app" script of web-dev-dashboard first, or use its "dev" script.\n');
    return;
  }

  let reqPath: string;
  try {
    reqPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
  } catch {
    res.statusCode = 400;
    res.end('Bad request');
    return;
  }
  const safePath = resolve(distDir, reqPath.replace(/^\/+/, ''));
  const filePath = (safePath === distDir || safePath.startsWith(distDir + sep)) && existsSync(safePath) && statSync(safePath).isFile()
    ? safePath
    : join(distDir, 'index.html');

  if (!existsSync(filePath)) {
    res.statusCode = 404;
    res.end('Not found');
    return;
  }

  const ext = extname(filePath);
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', uiCacheControl(relative(distDir, filePath).split(sep).join('/')));
  createReadStream(filePath)
    .on('error', () => { if (!res.headersSent) res.statusCode = 500; res.end(); })
    .pipe(res);
};

// With HTTPS, the same port sends plain HTTP requests on to HTTPS.
const front = running.tls
  ? createTlsFront(
      https.createServer(
        { cert: readFileSync(running.tls.certFile), key: readFileSync(running.tls.keyFile) },
        handleRequest,
      ),
    )
  : undefined;
const plain = front ? undefined : http.createServer(handleRequest);
const server: net.Server = front?.server ?? plain!;
const closeAllConnections = () => (front ?? plain!).closeAllConnections();

// Another instance can take the port between the check above and this listen (two starts at once).
// Then this one joins that dashboard, or reports the port as used by another program.
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EADDRINUSE') {
    console.error(`Cannot listen on port ${PORT}: ${err.message}`);
    process.exit(1);
  }
  void (async () => {
    const dashboard = launchArgs.forceNew ? undefined : await findRunningDashboard(PORT);
    if (dashboard) {
      const join = await joinDashboard(dashboard, defaultRepoRoot).catch(() => undefined);
      if (join) {
        reportJoin(dashboard, join);
        process.exit(0);
      }
    }
    console.error(`Port ${PORT} was taken by another program while starting. Run again with --port <number>.`);
    process.exit(1);
  })();
});

server.listen(PORT, running.host, () => {
  console.log(`Developer dashboard listening at ${running.protocol}://localhost:${PORT}`);
  if (running.lanEnabled) {
    for (const url of getLanUrls(PORT, running.protocol)) {
      console.log(`LAN (trusted devices): ${url}`);
    }
  } else {
    console.log('Only this PC can reach the dashboard. Turn on network access in the Devices tab to pair other devices.');
  }
  console.log(`Primary workspace: ${defaultRepoRoot}`);
  // Tell the process that restarted into this one that it can end.
  process.send?.('ready', () => process.disconnect());
});

const shutdown = async () => {
  server.close();
  await manager.dispose();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
