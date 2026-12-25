import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computed, reactive } from 'vue';
import { typedParam } from '../server/params.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';
import { composeArgs, exampleValue } from '../src/params.ts';
import { removeFolder } from './removeFolder.ts';

const typeOf = (name: string, more = {}) => typedParam({ name, description: '', ...more }).type;

test('the control for a parameter follows how its name is written', () => {
  assert.equal(typeOf('--headed'), 'flag');
  assert.equal(typeOf('--browser', { default: 'chromium' }), 'text');
  assert.equal(typeOf('--map <id>'), 'text');
  assert.equal(typeOf('--reach=<km>'), 'text');
  assert.equal(typeOf('<port>'), 'text');
  assert.equal(typeOf('[words ...]'), 'text');
  assert.deepEqual(typedParam({ name: '--target <web | android>', description: '' }).options, ['web', 'android']);
  // Placeholders are not choices.
  assert.equal(typeOf('<SERIAL | status | lock SERIAL>'), 'text');
  assert.equal(typeOf('--headed', { type: 'text' }), 'text');
  assert.equal(typeOf('--preset <list>', { options: ['low'] }), 'select');
});

test('picked values become arguments in the declared order', () => {
  const params = ['--full', '--map <id>', '--reach=<km>', '<port>', '--preset <list>'].map((name) =>
    typedParam({ name, description: '', ...(name.startsWith('--preset') && { type: 'multiselect' as const }) }),
  );
  const values = { '--preset <list>': ['low', 'high'], '<port>': '4174', '--reach=<km>': '5', '--map <id>': ' kbos ', '--full': true };
  assert.equal(composeArgs(params, values, ' --x '), '--full --map kbos --reach=5 4174 --preset low,high --x');
  assert.equal(composeArgs(params, { '--full': false }), '');
  assert.equal(exampleValue({ name: '--map <id>', description: '', example: '--map kbos' }), 'kbos');
  assert.equal(exampleValue({ name: '<port>', description: '', example: '4174' }), '4174');
});

test('a preview notices a value picked for the first time', () => {
  const values = reactive<Record<string, string>>({});
  const params = [typedParam({ name: '--port <n>', description: '' })];
  const preview = computed(() => composeArgs(params, values));
  assert.equal(preview.value, '');
  values['--port <n>'] = '5300';
  assert.equal(preview.value, '--port 5300');
});

test('a service takes arguments, keeps them over a restart, and drops them when given none', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-params-'));
  writeFileSync(join(root, 'server.js'), 'console.log("args", process.argv.slice(2).join(" ")); setInterval(() => {}, 1000);');
  writeFileSync(join(root, 'dev-dashboard.json'), JSON.stringify({
    services: [
      { id: 'with', name: 'With', description: '', command: 'node server.js', params: [{ name: '--x', description: '' }] },
      { id: 'without', name: 'Without', description: '', command: 'node server.js' },
    ],
  }));
  const manager = new DashboardManager(new EnvironmentStore(root, join(root, 'environments.json')), {
    startHealthPolling: false,
    stopOnExit: true,
  });
  try {
    await assert.rejects(manager.startService('primary', 'with', '--x; echo no'), /may not contain/);
    assert.equal((await manager.startService('primary', 'with', '--x')).args, '--x');
    assert.equal((await manager.restartService('primary', 'with')).args, '--x');
    assert.equal((await manager.restartService('primary', 'with', '')).args, undefined);
    await manager.stopService('primary', 'with');
  } finally {
    await manager.dispose();
    await removeFolder(root);
  }
});
