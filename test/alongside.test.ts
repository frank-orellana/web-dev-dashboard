import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  return port;
}

// Like a Vite dev server: it takes the next port when its own is busy, and prints where it is.
const SERVER = (port: number) => `const http = require('node:http');
const listen = (p) => {
  const s = http.createServer((q, r) => r.end('ok'));
  s.once('error', () => listen(p + 1));
  s.listen(p, '127.0.0.1', () => console.log('Local: http://localhost:' + p + '/'));
};
listen(${port});
`;

test('a service starts beside another copy on its port, and stopping it leaves that copy running', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-alongside-'));
  const port = await freePort();
  const [mine, theirs] = ['mine', 'theirs'].map((name) => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, 'server.js'), SERVER(port));
    writeFileSync(join(dir, 'dev-dashboard.json'), JSON.stringify({
      services: [{ id: 'web', name: 'Web', description: 'web', command: 'node server.js', port, url: `http://127.0.0.1:${port}` }],
    }));
    return dir;
  });
  const store = new EnvironmentStore(mine, join(root, 'environments.json'));
  store.add({ path: theirs });
  const manager = new DashboardManager(store, { startHealthPolling: false, stopOnExit: true });
  // Named by its full path, so the dashboard can tell which folder it runs from.
  const other = spawn(process.execPath, [join(theirs, 'server.js')], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await once(other.stdout, 'data');
    const started = await manager.startService('primary', 'web');
    assert.ok(started.awaitingUrl || started.detectedUrl !== `http://127.0.0.1:${port}`);

    const ready = await manager.waitForServiceReady('primary', 'web', 20_000);
    assert.equal(ready.ready, true);
    assert.notEqual(new URL(ready.url as string).port, String(port));

    await manager.stopService('primary', 'web');
    assert.equal(other.exitCode, null);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).ok, true);
  } finally {
    other.kill();
    await manager.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
