import assert from 'node:assert/strict';
import test from 'node:test';
import { formatRoute, parseRoute, type Route } from '../src/route.ts';

const parse = (address: string) => parseRoute(new URL(address, 'http://localhost'));

test('a route survives being written to the address and read back', () => {
  const routes: Route[] = [
    { tab: 'apps', env: 'primary', log: null },
    { tab: 'commands', env: 'other-copy', log: 'cmd:other-copy:test:unit' },
    { tab: 'devices', env: 'primary', log: 'svc:primary:dev' },
  ];
  for (const route of routes) assert.deepEqual(parse(formatRoute(route)), route);
  assert.equal(formatRoute(routes[0]), '/');
});

test('an address that names no tab shows the first one', () => {
  assert.equal(parse('/').tab, 'apps');
  assert.equal(parse('/nothing-here').tab, 'apps');
  assert.equal(parse('/?pair=abc').tab, 'apps');
});
