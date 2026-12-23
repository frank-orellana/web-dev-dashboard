import assert from 'node:assert/strict';
import test from 'node:test';
import { createNameSet, moveLocalPins, createLinkChoice } from '../src/preferences.ts';

test('pinned and collapsed names are saved, reread, and survive unusable storage', async () => {
  const store = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const use = (value: unknown) => Object.defineProperty(globalThis, 'localStorage', { configurable: true, value });
  use({ getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
  try {
    const pins = createNameSet('pins');
    pins.toggle('dev');
    pins.setAll(['test', 'lint'], true);
    pins.setAll(['lint'], false);
    assert.deepEqual(JSON.parse(store.get('pins') ?? ''), ['dev', 'test']);
    assert.equal(createNameSet('pins').has('test'), true);
    pins.toggle('dev');
    assert.equal(createNameSet('pins').has('dev'), false);

    store.set('web-dev-dashboard-pinned-commands', '["dev","test"]');
    const moved: string[] = [];
    await moveLocalPins(async (name) => void moved.push(name));
    await moveLocalPins(async (name) => void moved.push(name));
    assert.deepEqual(moved, ['dev', 'test'], 'handed over once');

    store.set('bad', '{not json');
    assert.equal(createNameSet('bad').has('dev'), false);
    use({ getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    const blocked = createNameSet('pins');
    blocked.toggle('dev');
    assert.equal(blocked.has('dev'), true);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test('a tool follows the browser setting for localhost links until it has its own', () => {
  const links = createLinkChoice('test-links');
  assert.equal(links.localhost('dev'), false);
  links.setAll(true);
  assert.equal(links.localhost('dev'), true);
  links.setTool('dev', 'address');
  assert.equal(links.localhost('dev'), false);
  assert.equal(links.localhost('other'), true);
  links.setTool('dev', '');
  assert.equal(links.localhost('dev'), true);
  assert.equal(links.localhost('constructor'), true);
});
