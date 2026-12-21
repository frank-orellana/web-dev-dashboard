// Checks the published package, not the source tree: packs it, installs the tarball in an empty folder, runs
// the installed bin, and checks that the UI is served, that a second start joins, and that the guard export loads.
// Usage: pnpm smoke:package
import { execFileSync, execSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'wdd-smoke-'));
const children = [];

function fail(message) {
  console.error(`smoke:package failed: ${message}`);
  throw new Error(message);
}

async function freePort() {
  const probe = net.createServer();
  await new Promise((done) => probe.listen(0, '127.0.0.1', done));
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

function startBin(binFile, folder, port, env) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: 'smoke-project' }));
  const child = spawn(process.execPath, [binFile], {
    env: { ...env, DASHBOARD_ROOT: folder, DASHBOARD_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk));
  children.push(child);
  return { child, output: () => output, exited: new Promise((done) => child.once('close', done)) };
}

async function waitForHealth(port, instance) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/dashboard-api/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (instance.child.exitCode !== null) fail(`the bin exited early:\n${instance.output()}`);
    await new Promise((done) => setTimeout(done, 250));
  }
  fail(`the bin did not answer on port ${port}:\n${instance.output()}`);
}

try {
  const packDir = join(work, 'pack');
  const consumer = join(work, 'consumer');
  mkdirSync(packDir);
  mkdirSync(consumer);

  // `npm pack` runs prepack, which builds lib/ and dist/ first.
  execSync(`npm pack --pack-destination "${packDir}"`, { cwd: repo, stdio: 'inherit' });
  const tarball = readdirSync(packDir).find((name) => name.endsWith('.tgz'));
  if (!tarball) fail('npm pack made no tarball');

  execSync('npm init -y', { cwd: consumer, stdio: 'ignore' });
  execSync(`npm install "${join(packDir, tarball)}"`, { cwd: consumer, stdio: 'inherit' });

  const installed = join(consumer, 'node_modules', 'web-dev-dashboard');
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  const binFile = join(installed, manifest.bin['web-dev-dashboard']);

  // The guard export is what other tools import.
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "const g = await import('web-dev-dashboard/guard'); if (typeof g.allowDevice !== 'function') throw new Error('allowDevice is missing');",
    ],
    { cwd: consumer, stdio: 'inherit' },
  );

  // Stores in the work folder: the real ~/.web-dev-dashboard is never touched.
  const env = { ...process.env };
  for (const key of ['DASHBOARD_HOST', 'DASHBOARD_TLS_CERT', 'DASHBOARD_TLS_KEY', 'PORT']) delete env[key];
  Object.assign(env, {
    DASHBOARD_ENVIRONMENTS: join(work, 'environments.json'),
    DASHBOARD_DEVICES: join(work, 'devices.json'),
    DASHBOARD_ACCESS: join(work, 'access.json'),
  });

  const port = await freePort();
  const first = startBin(binFile, join(work, 'first'), port, env);
  await waitForHealth(port, first);

  const page = await fetch(`http://127.0.0.1:${port}/`);
  const html = await page.text();
  if (!page.ok || !html.includes('<div id="app">')) fail(`the built UI was not served (status ${page.status})`);

  const second = startBin(binFile, join(work, 'second'), port, env);
  const code = await second.exited;
  if (code !== 0 || !/already running/.test(second.output())) {
    fail(`a second start should join and exit 0, got ${code}:\n${second.output()}`);
  }
  const health = await (await fetch(`http://127.0.0.1:${port}/dashboard-api/health`)).json();
  if (health.environments.length !== 2) fail(`expected 2 environments after joining, got ${health.environments.length}`);

  await fetch(`http://127.0.0.1:${port}/dashboard-api/dashboard/stop`, { method: 'POST' });
  await Promise.race([first.exited, new Promise((done) => setTimeout(done, 5000))]);
  console.log('smoke:package passed');
} finally {
  for (const child of children) if (child.exitCode === null) child.kill();
  rmSync(work, { recursive: true, force: true });
}
