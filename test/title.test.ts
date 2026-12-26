import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_TITLE, tabTitle } from '../src/title.ts';

test('tabTitle: one environment shows only the project', () => {
  assert.equal(tabTitle('WDD - shop', 1, 'shop'), 'WDD - shop');
});

test('tabTitle: several environments add the one on screen', () => {
  assert.equal(tabTitle('WDD - shop', 3, 'shop-copy-2'), 'WDD - shop - shop-copy-2');
});

test('tabTitle: no title or environment yet falls back to WDD', () => {
  assert.equal(tabTitle(undefined, 0), DEFAULT_TITLE);
  assert.equal(tabTitle('', 2, '  '), DEFAULT_TITLE);
});
