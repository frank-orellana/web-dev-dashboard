import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DashboardManager } from '../server/processManager.ts';
import { discoverServices, isSameFolder } from '../server/discovery.ts';
import { EnvironmentStore } from '../server/store.ts';

/** A throwaway project whose package.json has the scripts of a dev server and a dashboard. */
function makeProject(): { dir: string; storeFile: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-self-'));
  const dir = join(root, 'project');
  mkdirSync(dir);
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'self-app',
      scripts: { dev: 'vite', serve: 'node server/standalone.ts', build: 'vite build' },
    }),
  );
  return {
    dir,
    storeFile: join(root, 'environments.json'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('isSameFolder ignores slashes, case and a trailing separator', () => {
  assert.equal(isSameFolder('C:\\dev\\web-dev-dashboard\\', 'c:/dev/web-dev-dashboard'), true);
  assert.equal(isSameFolder('C:\\dev\\web-dev-dashboard', 'C:\\dev\\web-dev-dashboard-2'), false);
});

test('when the dashboard manages its own folder, it is one service that is already running', async () => {
  const project = makeProject();
  try {
    const store = new EnvironmentStore(project.dir, project.storeFile);
    const manager = new DashboardManager(store, {
      startHealthPolling: false,
      self: { root: project.dir, port: 5190 },
    });

    const primary = manager.getSnapshot().environments[0];
    assert.deepEqual(primary.services.map((s) => s.id), ['dashboard'], 'no generic dev server on a guessed port');
    const svc = primary.services[0];
    assert.equal(svc.kind, 'dashboard');
    assert.equal(svc.status.state, 'self');
    assert.equal(svc.status.managed, false);
    assert.equal(svc.url, 'http://localhost:5190');
    assert.equal(svc.command, 'npm run serve');

    // It cannot be started, stopped or restarted from the dashboard, but ensure is satisfied at once.
    await assert.rejects(manager.startService('primary', 'dashboard'), /dev dashboard itself/);
    await assert.rejects(manager.stopService('primary', 'dashboard'), /dev dashboard itself/);
    await assert.rejects(manager.restartService('primary', 'dashboard'), /dev dashboard itself/);
    const ensured = await manager.ensureService('primary', 'dashboard', 1000);
    assert.equal(ensured.ready, true);
    assert.equal(ensured.started, false);
  } finally {
    project.cleanup();
  }
});

test('the dashboard is listed for its own folder only', () => {
  const project = makeProject();
  try {
    const env = { id: 'primary', name: 'self-app', path: project.dir };
    const elsewhere = { root: join(project.dir, '..', 'some-other-folder'), port: 5190 };
    const ids = discoverServices(env, elsewhere).map((s) => s.id);
    assert.ok(ids.includes('dev'), 'another folder keeps its generic dev service');
    assert.ok(!ids.includes('dashboard'));
  } finally {
    project.cleanup();
  }
});
