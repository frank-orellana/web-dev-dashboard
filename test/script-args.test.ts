import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkScriptArgs, DashboardManager, MAX_SCRIPT_ARGS_LENGTH } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';

test('script arguments with shell operators, expansions or quotes are refused', () => {
  for (const bad of [
    '--full; rm -rf x',
    '--full && curl evil',
    '--a | sh',
    '--a > out.txt',
    '--a `whoami`',
    '--a $(whoami)',
    '--a ${HOME}',
    '--a %PATH%',
    '--a ^& calc',
    '--name "x y"',
    "--name 'x'",
    '--a\nb',
  ]) {
    assert.throws(() => checkScriptArgs(bad), /may not contain/, JSON.stringify(bad));
  }
});

test('ordinary script arguments pass, trimmed', () => {
  assert.equal(checkScriptArgs('  --full --filter=api  '), '--full --filter=api');
  assert.equal(checkScriptArgs('--outDir C:\\build\\out'), '--outDir C:\\build\\out');
  assert.equal(checkScriptArgs('   '), undefined);
  assert.equal(checkScriptArgs(undefined), undefined);
});

test('script arguments have a length limit', () => {
  assert.throws(() => checkScriptArgs('a'.repeat(MAX_SCRIPT_ARGS_LENGTH + 1)), /at most/);
  assert.equal(checkScriptArgs('a'.repeat(MAX_SCRIPT_ARGS_LENGTH)), 'a'.repeat(MAX_SCRIPT_ARGS_LENGTH));
});

test('a run request with unsafe arguments starts nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-args-'));
  try {
    mkdirSync(join(root, 'app'), { recursive: true });
    writeFileSync(join(root, 'app', 'package.json'), JSON.stringify({ name: 'app', scripts: { hello: 'node -e 1' } }));
    const manager = new DashboardManager(new EnvironmentStore(join(root, 'app'), join(root, 'environments.json')), {
      startHealthPolling: false,
    });
    try {
      await assert.rejects(manager.runScript('primary', 'hello', '--x; echo injected'), /may not contain/);
      const hello = manager.getSnapshot().environments[0].scripts.find((s) => s.name === 'hello');
      assert.equal(hello?.runState?.status ?? 'idle', 'idle');
    } finally {
      await manager.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
