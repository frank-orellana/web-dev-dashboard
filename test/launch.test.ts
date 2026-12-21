import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createDashboardApiHandler } from '../server/api.ts';
import { createSelfSignedCertificate } from '../server/certificate.ts';
import { DeviceStore } from '../server/devices.ts';
import {
  findFreePort,
  findRunningDashboard,
  joinDashboard,
  parseLaunchArgs,
  planLaunch,
} from '../server/launch.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';

/** A real dashboard on a loopback port, with its stores in a temp folder. The primary folder is root/primary. */
async function startDashboard(root: string, port = 0) {
  const primaryDir = join(root, 'primary');
  mkdirSync(primaryDir, { recursive: true });
  const store = new EnvironmentStore(primaryDir, join(root, 'environments.json'));
  const manager = new DashboardManager(store, { startHealthPolling: false });
  const handler = createDashboardApiHandler(manager, {
    port,
    devices: new DeviceStore(join(root, 'devices.json')),
  });
  const server = http.createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  await listenOn(server, port, '127.0.0.1');
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      server.closeAllConnections();
      await closeServer(server);
      await manager.dispose();
    },
  };
}

/** Some other program on a port: answers every request with 404 and is not a dashboard. */
async function startOtherProgram(port = 0, host = '127.0.0.1') {
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end('not a dashboard');
  });
  await listenOn(server, port, host);
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      server.closeAllConnections();
      await closeServer(server);
    },
  };
}

function listenOn(server: net.Server | http.Server | https.Server, port: number, host: string): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
}

function closeServer(server: net.Server | http.Server | https.Server): Promise<void> {
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

/** A port that was free a moment ago. */
async function freePortNumber(): Promise<number> {
  const probe = net.createServer();
  await listenOn(probe, 0, '127.0.0.1');
  const port = (probe.address() as AddressInfo).port;
  await closeServer(probe);
  return port;
}

test('parseLaunchArgs reads --new and --port, and refuses anything else', () => {
  assert.deepEqual(parseLaunchArgs([]), { forceNew: false });
  assert.deepEqual(parseLaunchArgs(['--new']), { forceNew: true });
  assert.deepEqual(parseLaunchArgs(['--port', '6000']), { forceNew: false, port: 6000 });
  assert.deepEqual(parseLaunchArgs(['--port=6001', '--new']), { forceNew: true, port: 6001 });
  assert.throws(() => parseLaunchArgs(['--port', 'abc']), /--port needs a port number/);
  assert.throws(() => parseLaunchArgs(['--port=70000']), /--port needs a port number/);
  assert.throws(() => parseLaunchArgs(['--frobnicate']), /Unknown option/);
});

test('findRunningDashboard finds a dashboard, and does not mistake another program for one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'launch-find-'));
  const dashboard = await startDashboard(root);
  const other = await startOtherProgram();
  try {
    const found = await findRunningDashboard(dashboard.port);
    assert.ok(found, 'the dashboard should be found');
    assert.equal(found.port, dashboard.port);
    assert.equal(found.protocol, 'http');
    assert.equal(found.environments.length, 1);
    assert.equal(await findRunningDashboard(other.port), undefined);
  } finally {
    await dashboard.close();
    await other.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('joinDashboard adds a folder once, and reports a folder that is already listed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'launch-join-'));
  const extra = join(root, 'extra');
  mkdirSync(extra, { recursive: true });
  const dashboard = await startDashboard(root);
  try {
    const found = await findRunningDashboard(dashboard.port);
    assert.ok(found);
    const primaryName = found.environments[0].name;

    const first = await joinDashboard(found, extra);
    assert.equal(first.registered, true);

    const second = await joinDashboard(found, extra);
    assert.equal(second.registered, false);
    assert.equal(second.name, first.name);

    const primary = await joinDashboard(found, join(root, 'primary'));
    assert.equal(primary.registered, false);
    assert.equal(primary.name, primaryName);

    const listed = new EnvironmentStore(join(root, 'primary'), join(root, 'environments.json')).list();
    assert.equal(listed.filter((e) => resolve(e.path) === resolve(extra)).length, 1);
  } finally {
    await dashboard.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('joinDashboard reports a folder the dashboard refuses', async () => {
  const root = mkdtempSync(join(tmpdir(), 'launch-refuse-'));
  const dashboard = await startDashboard(root);
  try {
    const found = await findRunningDashboard(dashboard.port);
    assert.ok(found);
    await assert.rejects(joinDashboard(found, join(root, 'missing')), /did not add the folder/);
  } finally {
    await dashboard.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('findFreePort skips a port held on loopback and a port held on all interfaces', async () => {
  // Tests run in parallel, so the number just picked can be taken before it is checked: pick again then.
  let base = await freePortNumber();
  for (let tries = 1; (await findFreePort(base)) !== base; tries++) {
    assert.ok(tries < 5, 'a free port should be reported as itself');
    base = await freePortNumber();
  }

  const onLoopback = net.createServer();
  await listenOn(onLoopback, base, '127.0.0.1');
  try {
    assert.notEqual(await findFreePort(base), base);
  } finally {
    await closeServer(onLoopback);
  }

  // On Windows a bind on 127.0.0.1 still succeeds while 0.0.0.0 holds the port, so the check must try both.
  const onAllInterfaces = net.createServer();
  await listenOn(onAllInterfaces, base, '0.0.0.0');
  try {
    assert.notEqual(await findFreePort(base), base);
  } finally {
    await closeServer(onAllInterfaces);
  }
});

test('planLaunch joins a dashboard on the start port, and starts elsewhere when forced or when another program holds the port', async () => {
  const root = mkdtempSync(join(tmpdir(), 'launch-plan-'));
  const extra = join(root, 'extra');
  mkdirSync(extra, { recursive: true });
  const base = await freePortNumber();
  const dashboard = await startDashboard(root, base);
  try {
    const joined = await planLaunch({ startPort: base, folder: extra, forceNew: false });
    assert.equal(joined.kind, 'join');

    const forced = await planLaunch({ startPort: base, folder: extra, forceNew: true });
    if (forced.kind !== 'start') assert.fail('--new should start a separate dashboard');
    assert.equal(forced.requestedPort, base);
    assert.notEqual(forced.port, base);
  } finally {
    await dashboard.close();
  }

  const other = await startOtherProgram(base);
  try {
    const plan = await planLaunch({ startPort: base, folder: extra, forceNew: false });
    if (plan.kind !== 'start') assert.fail('a program that is not a dashboard should not be joined');
    assert.notEqual(plan.port, base);
  } finally {
    await other.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a dashboard served over HTTPS with a self-signed certificate is found and joined', async () => {
  const root = mkdtempSync(join(tmpdir(), 'launch-https-'));
  const extra = join(root, 'extra');
  mkdirSync(extra, { recursive: true });
  const primaryDir = join(root, 'primary');
  mkdirSync(primaryDir, { recursive: true });

  const made = createSelfSignedCertificate({
    dnsNames: ['localhost'],
    ipAddresses: ['127.0.0.1'],
    commonName: 'Dev Dashboard',
    days: 1,
  });
  const store = new EnvironmentStore(primaryDir, join(root, 'environments.json'));
  const manager = new DashboardManager(store, { startHealthPolling: false });
  const handler = createDashboardApiHandler(manager, { devices: new DeviceStore(join(root, 'devices.json')) });
  const server = https.createServer({ cert: made.certPem, key: made.keyPem }, (req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  await listenOn(server, 0, '127.0.0.1');
  const port = (server.address() as AddressInfo).port;
  try {
    const found = await findRunningDashboard(port);
    assert.ok(found, 'the HTTPS dashboard should be found');
    assert.equal(found.protocol, 'https');

    const joined = await joinDashboard(found, extra);
    assert.equal(joined.registered, true);
    const listed = store.list();
    assert.equal(listed.filter((e) => resolve(e.path) === resolve(extra)).length, 1);
  } finally {
    server.closeAllConnections();
    await closeServer(server);
    await manager.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
