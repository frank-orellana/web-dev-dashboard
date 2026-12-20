#!/usr/bin/env node
// Detached standalone server for the developer console.
// Serves the built UI from dist/ and the /console-api/* endpoints without Vite.
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { dirname, extname, resolve, sep, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccessController, validateTls } from './access.ts';
import { createConsoleApiHandler } from './api.ts';
import { DeviceStore, getLanUrls } from './devices.ts';
import { ConsoleManager } from './processManager.ts';
import { EnvironmentStore } from './store.ts';
import { setBaseHeaders, UI_CONTENT_SECURITY_POLICY } from './security.ts';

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

const consoleDir = findPackageRoot(dirname(fileURLToPath(import.meta.url)));
const selfScript = fileURLToPath(import.meta.url);
const distDir = resolve(consoleDir, 'dist');
// The workspace the console manages: CONSOLE_ROOT, or the folder it was started from.
const defaultRepoRoot = resolve(process.env.CONSOLE_ROOT || process.cwd());
const PORT = Number(process.env.CONSOLE_PORT || process.env.PORT) || 5190;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Network access: this PC only over HTTP unless the host has turned on LAN access or HTTPS.
const access = new AccessController();
const running = access.running;
const problem = access.problem();
if (problem) {
  console.error(`Cannot start the console: ${problem}`);
  process.exit(1);
}
if (running.tls) {
  try {
    validateTls(running.tls);
  } catch (err) {
    console.error(`Cannot start the console with HTTPS: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const store = new EnvironmentStore(defaultRepoRoot);
const devices = new DeviceStore();
const manager = new ConsoleManager(store, { self: { root: consoleDir, port: PORT, protocol: running.protocol } });

let server: http.Server | https.Server;

const restartSelf = async () => {
  console.log('Restarting the developer console...');
  await new Promise<void>((done) => server.close(() => done()));
  await manager.dispose();
  const child = spawn(process.execPath, [selfScript], {
    cwd: process.cwd(),
    env: process.env,
    detached: true,
    stdio: 'inherit',
  });
  child.unref();
  process.exit(0);
};

const handleApi = createConsoleApiHandler(manager, {
  devices,
  port: PORT,
  access,
  onRestart: restartSelf,
  onStop: () => shutdown(),
});

const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
  if (await handleApi(req, res)) return;

  setBaseHeaders(res);
  res.setHeader('Content-Security-Policy', UI_CONTENT_SECURITY_POLICY);

  if (!existsSync(distDir)) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Console UI is not built yet. Run the "build:app" script of web-dev-dashboard first, or use its "dev" script.\n');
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
  createReadStream(filePath)
    .on('error', () => { if (!res.headersSent) res.statusCode = 500; res.end(); })
    .pipe(res);
};

server = running.tls
  ? https.createServer(
      { cert: readFileSync(running.tls.certFile), key: readFileSync(running.tls.keyFile) },
      handleRequest,
    )
  : http.createServer(handleRequest);

server.listen(PORT, running.host, () => {
  console.log(`Developer console listening at ${running.protocol}://localhost:${PORT}`);
  if (running.lanEnabled) {
    for (const url of getLanUrls(PORT, running.protocol)) {
      console.log(`LAN (trusted devices): ${url}`);
    }
  } else {
    console.log('Only this PC can reach the console. Turn on network access in the Devices tab to pair phones.');
  }
  console.log(`Primary workspace: ${defaultRepoRoot}`);
});

const shutdown = async () => {
  server.close();
  await manager.dispose();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
