import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EnvironmentStore } from '../server/store.ts';

test('EnvironmentStore lists primary and persists registered environments', () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-store-'));
  const primaryDir = join(root, 'primary');
  const otherDir = join(root, 'other-app');
  const configFile = join(root, 'config', 'environments.json');
  mkdirSync(primaryDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(join(primaryDir, 'package.json'), JSON.stringify({ name: 'primary-app' }));
  writeFileSync(join(otherDir, 'package.json'), JSON.stringify({ name: 'other-app' }));

  try {
    const store = new EnvironmentStore(primaryDir, configFile);
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0].id, 'primary');
    assert.equal(store.list()[0].name, 'primary-app');

    const added = store.add({ path: otherDir, name: 'My Other App' });
    assert.equal(added.name, 'My Other App');
    assert.equal(store.list().length, 2);

    // Reject duplicate path
    assert.throws(() => store.add({ path: otherDir }), /already registered/);
    // Reject non-existent path
    assert.throws(() => store.add({ path: join(root, 'nope') }), /does not exist/);

    // Reload from disk in a fresh store instance
    const reloaded = new EnvironmentStore(primaryDir, configFile);
    assert.equal(reloaded.list().length, 2);
    assert.equal(reloaded.get(added.id)?.name, 'My Other App');

    // Update and remove
    const updated = reloaded.update(added.id, { name: 'Renamed App' });
    assert.equal(updated.name, 'Renamed App');

    reloaded.remove(added.id);
    assert.equal(reloaded.list().length, 1);

    // Cannot remove primary
    assert.throws(() => reloaded.remove('primary'), /primary/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
