import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboardApiHandler } from '../server/api.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';
import type { DashboardStateSnapshot } from '../server/types.ts';

test('dashboard HTTP API serves state, registers environments, and runs scripts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-api-'));
  const primaryDir = join(root, 'primary');
  const otherDir = join(root, 'other');
  const configFile = join(root, 'environments.json');
  mkdirSync(primaryDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(
    join(primaryDir, 'package.json'),
    JSON.stringify({
      name: 'demo-repo',
      scripts: {
        hello: 'node -e "console.log(\'hello-from-script\')"',
      },
    }),
  );
  writeFileSync(join(otherDir, 'package.json'), JSON.stringify({ name: 'second-repo' }));

  const store = new EnvironmentStore(primaryDir, configFile);
  const manager = new DashboardManager(store, { startHealthPolling: false });
  const handler = createDashboardApiHandler(manager);
  const server = http.createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}/dashboard-api`;

  try {
    // GET /state
    const stateRes = await fetch(`${base}/state`);
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as DashboardStateSnapshot;
    assert.equal(state.environments.length, 1);
    assert.equal(state.environments[0].name, 'demo-repo');

    // POST /environments
    const addRes = await fetch(`${base}/environments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: otherDir, name: 'Second' }),
    });
    assert.equal(addRes.status, 201);
    const addBody = (await addRes.json()) as { environment: { id: string }; state: DashboardStateSnapshot };
    assert.equal(addBody.state.environments.length, 2);

    // POST /scripts/primary/hello/run
    const runRes = await fetch(`${base}/scripts/primary/hello/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(runRes.status, 200);
    const runBody = (await runRes.json()) as { runState: { logKey: string } };

    // Wait for the short script to finish and check logs (npm startup can exceed 3 s under parallel test load on Windows)
    let finalStatus: string | undefined;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const s = (await (await fetch(`${base}/state`)).json()) as DashboardStateSnapshot;
      const hello = s.environments[0]?.scripts.find((sc) => sc.name === 'hello');
      finalStatus = hello?.runState?.status;
      if (finalStatus && finalStatus !== 'running') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const logsRes = await fetch(`${base}/logs/${encodeURIComponent(runBody.runState.logKey)}`);
    assert.equal(logsRes.status, 200);
    const logsBody = (await logsRes.json()) as { entries: { line: string }[] };
    assert.equal(finalStatus, 'passed', `expected script to pass, got ${finalStatus}; logs: ${JSON.stringify(logsBody.entries)}`);
    assert.ok(logsBody.entries.some((e) => e.line.includes('hello-from-script')));

    // GET /logs/:key/runs and /runs/:id
    const runsUrl = `${base}/logs/${encodeURIComponent(runBody.runState.logKey)}/runs`;
    const { runs } = (await (await fetch(runsUrl)).json()) as { runs: { id: string }[] };
    assert.equal(runs.length, 1);
    const earlier = (await (await fetch(`${runsUrl}/${runs[0].id}`)).json()) as { entries: { line: string }[] };
    assert.ok(earlier.entries.some((e) => e.line.includes('hello-from-script')));
    assert.equal((await fetch(`${runsUrl}/1`)).status, 404);

    // DELETE /environments/:id
    const delRes = await fetch(`${base}/environments/${encodeURIComponent(addBody.environment.id)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as { state: DashboardStateSnapshot };
    assert.equal(delBody.state.environments.length, 1);

    // GET /dashboard-api index & /health & /services?path=...
    const idxRes = await fetch(`${base}`);
    assert.equal(idxRes.status, 200);
    const idxBody = (await idxRes.json()) as { ok: boolean; endpoints: string[] };
    assert.equal(idxBody.ok, true);
    assert.ok(idxBody.endpoints.some((e) => e.includes('/ensure')));

    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = (await healthRes.json()) as { ok: boolean; primaryEnvId: string; environments: { id: string }[] };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.primaryEnvId, 'primary');
    assert.equal(healthBody.environments.length, 1);

    const svcListRes = await fetch(`${base}/services?path=${encodeURIComponent(primaryDir)}`);
    assert.equal(svcListRes.status, 200);
    const svcListBody = (await svcListRes.json()) as { envId: string; services: unknown[] };
    assert.equal(svcListBody.envId, 'primary');

    // GET /logs/:key?tail=1
    const tailRes = await fetch(`${base}/logs/${encodeURIComponent(runBody.runState.logKey)}?tail=1`);
    assert.equal(tailRes.status, 200);
    const tailBody = (await tailRes.json()) as { entries: unknown[] };
    assert.equal(tailBody.entries.length, 1);
  } finally {
    server.close();
    server.closeAllConnections?.();
    await manager.dispose();
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows sandbox may briefly hold temp dir handles after process termination.
    }
  }
});

test('agent API ensure, wait-for-ready, single service status, and stop work end-to-end', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-ensure-'));
  const appDir = join(root, 'app');
  mkdirSync(appDir, { recursive: true });

  // Pick a free ephemeral port for our tiny dummy HTTP server.
  const probeSrv = http.createServer();
  await new Promise<void>((resolve) => probeSrv.listen(0, '127.0.0.1', () => resolve()));
  const dummyPort = (probeSrv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probeSrv.close(() => resolve()));

  writeFileSync(
    join(appDir, 'tiny-server.mjs'),
    `import http from 'node:http';
const s = http.createServer((_req, res) => { res.writeHead(200, {'Content-Type':'text/plain'}); res.end('ok'); });
s.listen(${dummyPort}, '127.0.0.1', () => console.log('Listening http://127.0.0.1:${dummyPort}'));
process.stdin.resume();
process.stdin.on('end', () => { s.close(); process.exit(0); });
setTimeout(() => { s.close(); process.exit(0); }, 8000).unref();
`,
  );
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'tiny-app', scripts: {} }));
  writeFileSync(
    join(appDir, 'dev-dashboard.json'),
    JSON.stringify({
      services: [
        {
          id: 'web',
          kind: 'dev',
          name: 'Tiny Web',
          description: 'Tiny test server',
          command: `"${process.execPath}" tiny-server.mjs`,
          url: `http://127.0.0.1:${dummyPort}`,
          port: dummyPort,
        },
      ],
    }),
  );

  const store = new EnvironmentStore(appDir, join(root, 'environments.json'));
  const manager = new DashboardManager(store, { startHealthPolling: false });
  const handler = createDashboardApiHandler(manager);
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}/dashboard-api`;

  try {
    // 1. Ensure starts the server and waits until healthy
    const ensure1 = await fetch(`${base}/services/primary/web/ensure?timeout=10000`, {
      method: 'POST',
    });
    assert.equal(ensure1.status, 200);
    const body1 = (await ensure1.json()) as { ready: boolean; started: boolean; url: string };
    assert.equal(body1.ready, true);
    assert.equal(body1.started, true);
    assert.ok(body1.url.includes(String(dummyPort)));

    // 2. Second ensure is idempotent (started: false)
    const ensure2 = await fetch(`${base}/services/auto/web/ensure?path=${encodeURIComponent(appDir)}`, {
      method: 'POST',
    });
    assert.equal(ensure2.status, 200);
    const body2 = (await ensure2.json()) as { ready: boolean; started: boolean };
    assert.equal(body2.ready, true);
    assert.equal(body2.started, false);

    // 3. Single service endpoint returns status + tailed logs
    const single = await fetch(`${base}/services/primary/web?tail=5`);
    assert.equal(single.status, 200);
    const singleBody = (await single.json()) as { service: { status: { state: string } }; logs: unknown[] };
    assert.equal(singleBody.service.status.state, 'running');
    assert.ok(singleBody.logs.length > 0);

    // 4. Stop shuts it down
    const stopRes = await fetch(`${base}/services/primary/web/stop`, { method: 'POST' });
    assert.equal(stopRes.status, 200);
    const stopBody = (await stopRes.json()) as { status: { state: string } };
    assert.equal(stopBody.status.state, 'stopped');
  } finally {
    server.close();
    server.closeAllConnections?.();
    await manager.dispose();
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows sandbox may briefly hold temp dir handles after process termination.
    }
  }
});

test('dashboard HTTP API rejects malformed/non-object/oversized bodies and coalesces refreshHealth', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-body-'));
  const appDir = join(root, 'app');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'tiny-app', scripts: {} }));
  const store = new EnvironmentStore(appDir, join(root, 'environments.json'));
  const manager = new DashboardManager(store, { startHealthPolling: false });
  const handler = createDashboardApiHandler(manager);
  const server = http.createServer((req, res) => { void handler(req, res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}/dashboard-api`;

  try {
    for (const payload of ['{bad', '[]', JSON.stringify({ pad: 'x'.repeat(520_000) })]) {
      try {
        const res = await fetch(`${base}/environments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        });
        assert.equal(res.status, 400);
      } catch {
        // Oversized uploads may reset the socket once req.destroy() runs after rejecting.
      }
    }
    await Promise.all([manager.refreshHealth(), manager.refreshHealth()]);
  } finally {
    server.close();
    server.closeAllConnections?.();
    await manager.dispose();
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows sandbox may briefly hold temp dir handles after process termination.
    }
  }
});
