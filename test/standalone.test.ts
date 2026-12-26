import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { removeFolder } from './removeFolder.ts';

// These tests run the real server (server/standalone.ts) as a separate process, the way `serve` and the
// `web-dev-dashboard` command do. Every instance gets stores in a temp folder, never ~/.web-dev-dashboard.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface Instance {
  child: ChildProcess;
  output: () => string;
  /** Resolves with the exit code once the process has ended. */
  exited: Promise<number | null>;
  waitFor: (pattern: RegExp, timeoutMs?: number) => Promise<string>;
}

function startStandalone(
  root: string,
  name: string,
  port: number,
  args: string[] = [],
  script = join(repoRoot, 'server', 'standalone.ts'),
): Instance {
  const folder = join(root, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name }));
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['DASHBOARD_HOST', 'DASHBOARD_TLS_CERT', 'DASHBOARD_TLS_KEY', 'PORT']) delete env[key];
  Object.assign(env, {
    DASHBOARD_ROOT: folder,
    DASHBOARD_PORT: String(port),
    DASHBOARD_ENVIRONMENTS: join(root, 'environments.json'),
    DASHBOARD_DEVICES: join(root, 'devices.json'),
    DASHBOARD_ACCESS: join(root, 'access.json'),
  });
  const child = spawn(process.execPath, [script, ...args], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let text = '';
  const listeners = new Set<() => void>();
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding('utf8');
    stream?.on('data', (chunk: string) => {
      text += chunk;
      for (const listener of listeners) listener();
    });
  }
  const exited = new Promise<number | null>((done) => child.once('close', (code) => done(code)));
  return {
    child,
    output: () => text,
    exited,
    waitFor: (pattern, timeoutMs = 15_000) =>
      new Promise((resolveWait, rejectWait) => {
        const check = () => {
          const match = pattern.exec(text);
          if (!match) return false;
          listeners.delete(check);
          clearTimeout(timer);
          resolveWait(match[0]);
          return true;
        };
        const timer = setTimeout(() => {
          listeners.delete(check);
          rejectWait(new Error(`Timed out waiting for ${pattern}. Output so far:\n${text}`));
        }, timeoutMs);
        if (!check()) listeners.add(check);
      }),
  };
}

async function freePortNumber(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', () => done()));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}

async function health(port: number): Promise<{ pid: number; environments: { name: string; path: string }[] } | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/dashboard-api/health`);
    return res.ok ? ((await res.json()) as { pid: number; environments: { name: string; path: string }[] }) : undefined;
  } catch {
    return undefined;
  }
}

/** Stops the dashboards through their own API, then makes sure nothing this test started is left behind. */
async function cleanUp(root: string, ports: number[], instances: Instance[]): Promise<void> {
  for (const port of ports) {
    await fetch(`http://127.0.0.1:${port}/dashboard-api/dashboard/stop`, { method: 'POST' }).catch(() => undefined);
  }
  await Promise.race([
    Promise.all(instances.map((i) => i.exited)),
    new Promise((done) => setTimeout(done, 5000)),
  ]);
  for (const { child } of instances) if (child.exitCode === null) child.kill();
  rmSync(root, { recursive: true, force: true });
}

test('a second start in another folder joins the running dashboard and exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'standalone-join-'));
  const port = await freePortNumber();
  const first = startStandalone(root, 'first', port);
  try {
    await first.waitFor(/listening at/);
    const second = startStandalone(root, 'second', port);
    assert.equal(await second.exited, 0);
    assert.match(second.output(), /already running at http:\/\/localhost:\d+/);
    assert.match(second.output(), /Added .*second.* to it as "second"/);

    const seen = await health(port);
    assert.ok(seen);
    assert.deepEqual(seen.environments.map((e) => e.name).sort(), ['first', 'second']);

    // Starting it again from the same folder says so and changes nothing.
    const again = startStandalone(root, 'second', port);
    assert.equal(await again.exited, 0);
    assert.match(again.output(), /already in it as "second"/);
  } finally {
    await cleanUp(root, [port], [first]);
  }
});

test('--new starts a separate dashboard on the next free port', async () => {
  const root = mkdtempSync(join(tmpdir(), 'standalone-new-'));
  const port = await freePortNumber();
  const first = startStandalone(root, 'first', port);
  let separate: Instance | undefined;
  let separatePort = 0;
  try {
    await first.waitFor(/listening at/);
    separate = startStandalone(root, 'separate', port, ['--new']);
    const line = await separate.waitFor(/listening at http:\/\/localhost:(\d+)/);
    separatePort = Number(/(\d+)$/.exec(line)?.[1]);
    assert.notEqual(separatePort, port);
    assert.match(separate.output(), new RegExp(`Port ${port} is in use. Starting a separate dashboard on port ${separatePort}`));
    assert.equal((await health(separatePort))?.environments[0].name, 'separate');
    assert.equal((await health(port))?.environments[0].name, 'first');
  } finally {
    await cleanUp(root, [port, separatePort].filter(Boolean), [first, ...(separate ? [separate] : [])]);
  }
});

test('a program that is not a dashboard on the port is not joined: the dashboard moves to a free port', async () => {
  const root = mkdtempSync(join(tmpdir(), 'standalone-busy-'));
  const port = await freePortNumber();
  const other = http.createServer((_req, res) => res.end('not a dashboard'));
  await new Promise<void>((done) => other.listen(port, '127.0.0.1', () => done()));
  let instance: Instance | undefined;
  let movedTo = 0;
  try {
    instance = startStandalone(root, 'moved', port);
    const line = await instance.waitFor(/listening at http:\/\/localhost:(\d+)/);
    movedTo = Number(/(\d+)$/.exec(line)?.[1]);
    assert.notEqual(movedTo, port);
    assert.equal((await health(movedTo))?.environments[0].name, 'moved');
  } finally {
    other.closeAllConnections();
    await new Promise<void>((done) => other.close(() => done()));
    await cleanUp(root, [movedTo].filter(Boolean), instance ? [instance] : []);
  }
});

test('an option it does not know stops the start with a message', async () => {
  const root = mkdtempSync(join(tmpdir(), 'standalone-flag-'));
  try {
    const bad = startStandalone(root, 'bad', await freePortNumber(), ['--port', 'abc']);
    assert.equal(await bad.exited, 1);
    assert.match(bad.output(), /--port needs a port number/);
    const unknown = startStandalone(root, 'bad', await freePortNumber(), ['--frobnicate']);
    assert.equal(await unknown.exited, 1);
    assert.match(unknown.output(), /Unknown option/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('restarting a dashboard brings it back on the same port, as a new process', async () => {
  const root = mkdtempSync(join(tmpdir(), 'standalone-restart-'));
  const port = await freePortNumber();
  const instance = startStandalone(root, 'restarting', port);
  let newPid: number | undefined;
  try {
    await instance.waitFor(/listening at/);
    const before = await health(port);
    assert.ok(before);

    const res = await fetch(`http://127.0.0.1:${port}/dashboard-api/dashboard/restart`, { method: 'POST' });
    assert.equal(res.status, 200);

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const now = await health(port);
      if (now && now.pid !== before.pid) {
        newPid = now.pid;
        break;
      }
      await new Promise((done) => setTimeout(done, 300));
    }
    assert.ok(newPid, 'a new process should answer on the same port');
    assert.notEqual(newPid, before.pid);
    assert.equal((await health(port))?.environments[0].name, 'restarting');
  } finally {
    await cleanUp(root, [port], [instance]);
    // The restarted process is detached from this test, so stop it by the pid it reported.
    if (newPid) {
      try {
        process.kill(newPid);
      } catch {
        // already gone
      }
    }
  }
});

test('a restart is not held up by an open event stream, and one that fails leaves the old server serving', async () => {
  const root = mkdtempSync(join(tmpdir(), 'standalone-restart-stream-'));
  const port = await freePortNumber();
  const instance = startStandalone(root, 'streaming', port);
  const base = `http://127.0.0.1:${port}/dashboard-api`;
  const restart = () => fetch(`${base}/dashboard/restart`, { method: 'POST' });
  const access = async () => (await (await fetch(`${base}/access`)).json()) as { instance: number; restartError?: string };
  const until = async <T>(read: () => Promise<T | undefined>): Promise<T | undefined> => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const value = await read().catch(() => undefined);
      if (value !== undefined) return value;
      await new Promise((done) => setTimeout(done, 300));
    }
    return undefined;
  };
  let newPid: number | undefined;
  try {
    await instance.waitFor(/listening at/);
    const before = await health(port);
    assert.ok(before);

    // Settings that stop a new process from starting: HTTPS with files that are not there.
    writeFileSync(
      join(root, 'access.json'),
      JSON.stringify({ lan: false, tls: { enabled: true, certFile: join(root, 'no.pem'), keyFile: join(root, 'no.key') } }),
    );
    const stream = await fetch(`${base}/events`);
    await restart();
    const failed = await until(async () => (await access()).restartError);
    assert.ok(failed, `the old server should say why the restart failed. Output:\n${instance.output()}`);
    assert.equal((await health(port))?.pid, before.pid);
    await stream.body?.cancel().catch(() => {});

    rmSync(join(root, 'access.json'));
    const open = await fetch(`${base}/events`);
    await restart();
    newPid = await until(async () => {
      const now = await health(port);
      return now && now.pid !== before.pid ? now.pid : undefined;
    });
    assert.ok(newPid, `a new process should answer. Output:\n${instance.output()}`);
    await open.body?.cancel().catch(() => {});
    // The old process ends once the new one listens. Its pipes stay open: the new one inherited them.
    assert.ok(await until(async () => (instance.child.exitCode === 0 ? true : undefined)), 'the old process should end');
  } finally {
    await cleanUp(root, [port], [instance]);
    if (newPid) {
      try {
        process.kill(newPid);
      } catch {
        // already gone
      }
    }
  }
});

// A package manager upgrades by pointing node_modules/web-dev-dashboard at another version's folder.
test('a restart after an upgrade runs the new version, not the folder the old one came from', async () => {
  const root = mkdtempSync(join(tmpdir(), 'standalone-upgrade-'));
  const version = (name: string): string => {
    const dir = join(root, name);
    cpSync(join(repoRoot, 'server'), join(dir, 'server'), { recursive: true });
    cpSync(join(repoRoot, 'package.json'), join(dir, 'package.json'));
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', 'index.html'), name);
    return dir;
  };
  const link = join(root, 'installed');
  const pointAt = (dir: string) => {
    rmSync(link, { recursive: true, force: true });
    symlinkSync(dir, link, 'junction');
  };
  const port = await freePortNumber();
  const page = async () => (await fetch(`http://127.0.0.1:${port}/`)).text();
  const first = version('v1');
  const second = version('v2');
  pointAt(first);
  const instance = startStandalone(root, 'upgraded', port, [], join(link, 'server', 'standalone.ts'));
  let newPid: number | undefined;
  try {
    await instance.waitFor(/listening at/);
    const before = await health(port);
    assert.ok(before);
    assert.equal(await page(), 'v1');

    pointAt(second);
    await fetch(`http://127.0.0.1:${port}/dashboard-api/dashboard/restart`, { method: 'POST' });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !newPid) {
      const now = await health(port);
      if (now && now.pid !== before.pid) newPid = now.pid;
      else await new Promise((done) => setTimeout(done, 300));
    }
    assert.ok(newPid, `a new process should answer. Output:\n${instance.output()}`);
    assert.equal(await page(), 'v2');
  } finally {
    await cleanUp(join(root, 'upgraded'), [port], [instance]);
    // The restarted process is detached from this test, so stop it by the pid it reported.
    if (newPid) {
      try {
        process.kill(newPid);
      } catch {
        // already gone
      }
    }
    await removeFolder(root);
  }
});
