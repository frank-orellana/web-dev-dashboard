import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';

async function until(what: string, ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function project(scripts: Record<string, string>): { root: string; store: () => EnvironmentStore } {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-runs-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'runs', scripts }));
  writeFileSync(join(root, 'tick.mjs'), "console.log('pid', process.pid); setInterval(() => console.log('tick'), 200);\n");
  writeFileSync(join(root, 'late.mjs'), "setTimeout(() => console.log('finished late'), 1000);\n");
  return { root, store: () => new EnvironmentStore(root, join(root, 'environments.json')) };
}

const text = (manager: DashboardManager, key: string) => manager.getLogs(key).map((e) => e.line).join('\n');

test('a running script outlives the dashboard, and the next one takes it back and can stop it', async () => {
  const { root, store } = project({ test: 'node tick.mjs' });
  const first = new DashboardManager(store(), { startHealthPolling: false, stopOnExit: false });
  const key = first.scriptKey('primary', 'test');
  await first.runScript('primary', 'test');
  await until('output', () => /^pid \d+/m.test(text(first, key)));
  const pid = Number(/^pid (\d+)/m.exec(text(first, key))![1]);
  await first.dispose();
  assert.ok(alive(pid), 'still running after the dashboard ended');

  const second = new DashboardManager(store(), { startHealthPolling: false, stopOnExit: false });
  try {
    assert.match(text(second, key), /^pid \d+/m, 'earlier output is there');
    const state = await second.runScript('primary', 'test');
    assert.equal(state.status, 'running', 'not started a second time');
    await second.stopScript('primary', 'test');
    await until('the process to end', () => !alive(pid));
    assert.equal(state.status, 'stopped');
  } finally {
    await second.stopScript('primary', 'test');
    await second.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('a script that finishes while no dashboard runs is reported with its result', async () => {
  const { root, store } = project({ test: 'node late.mjs' });
  const first = new DashboardManager(store(), { startHealthPolling: false, stopOnExit: false });
  const state = await first.runScript('primary', 'test');
  const pid = state.pid!;
  await first.dispose();
  await until('the script to end', () => !alive(pid));

  const second = new DashboardManager(store(), { startHealthPolling: false, stopOnExit: false });
  const key = second.scriptKey('primary', 'test');
  assert.match(text(second, key), /finished late/);
  assert.match(text(second, key), /Finished with exit code 0/);
  await second.dispose();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('with stopOnExit, ending the dashboard stops what it started', async () => {
  const { root, store } = project({ test: 'node tick.mjs' });
  const manager = new DashboardManager(store(), { startHealthPolling: false, stopOnExit: true });
  const key = manager.scriptKey('primary', 'test');
  await manager.runScript('primary', 'test');
  await until('output', () => /^pid \d+/m.test(text(manager, key)));
  const pid = Number(/^pid (\d+)/m.exec(text(manager, key))![1]);
  await manager.dispose();
  await until('the process to end', () => !alive(pid));
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('the logs of earlier runs are kept, up to a limit', async () => {
  const { root, store } = project({ test: 'node -e "console.log(process.argv[1])"' });
  const manager = new DashboardManager(store(), { startHealthPolling: false, stopOnExit: true });
  const key = manager.scriptKey('primary', 'test');
  try {
    for (let i = 1; i <= 7; i++) {
      const state = await manager.runScript('primary', 'test', `run${i}`);
      await until(`run ${i}`, () => state.status !== 'running');
    }
    const runs = manager.getRuns(key);
    assert.equal(runs.length, 5, 'the newest and four before it');
    assert.equal(runs[0].exitCode, 0);
    const lines = (id: string) => manager.getRunLog(key, id)!.map((e) => e.line);
    assert.ok(lines(runs[0].id).includes('run7'));
    assert.ok(lines(runs[4].id).includes('run3'));
    assert.equal(manager.getRunLog(key, '1'), undefined);
  } finally {
    await manager.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
