import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createConsoleApiHandler } from '../server/api.ts';
import { ConsoleManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';
import type { ConsoleStateSnapshot } from '../server/types.ts';

test('console HTTP API serves state, registers environments, and runs scripts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'console-api-'));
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
  const manager = new ConsoleManager(store, { startHealthPolling: false });
  const handler = createConsoleApiHandler(manager);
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
  const base = `http://127.0.0.1:${port}/console-api`;

  try {
    // GET /state
    const stateRes = await fetch(`${base}/state`);
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as ConsoleStateSnapshot;
    assert.equal(state.environments.length, 1);
    assert.equal(state.environments[0].name, 'demo-repo');

    // POST /environments
    const addRes = await fetch(`${base}/environments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: otherDir, name: 'Second' }),
    });
    assert.equal(addRes.status, 201);
    const addBody = (await addRes.json()) as { environment: { id: string }; state: ConsoleStateSnapshot };
    assert.equal(addBody.state.environments.length, 2);

    // POST /scripts/primary/hello/run
    const runRes = await fetch(`${base}/scripts/primary/hello/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(runRes.status, 200);
    const runBody = (await runRes.json()) as { runState: { logKey: string } };

    // Wait for the short script to finish and check logs
    for (let i = 0; i < 20; i++) {
      const s = (await (await fetch(`${base}/state`)).json()) as ConsoleStateSnapshot;
      const hello = s.environments[0]?.scripts.find((sc) => sc.name === 'hello');
      if (hello?.runState?.status && hello.runState.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const logsRes = await fetch(`${base}/logs/${encodeURIComponent(runBody.runState.logKey)}`);
    assert.equal(logsRes.status, 200);
    const logsBody = (await logsRes.json()) as { entries: { line: string }[] };
    assert.ok(logsBody.entries.some((e) => e.line.includes('hello-from-script')));

    // DELETE /environments/:id
    const delRes = await fetch(`${base}/environments/${encodeURIComponent(addBody.environment.id)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as { state: ConsoleStateSnapshot };
    assert.equal(delBody.state.environments.length, 1);
  } finally {
    server.close();
    await manager.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
