import assert from 'node:assert/strict';
import test from 'node:test';
import { linkParts, resolveClientUrl } from '../src/links.ts';

const urls = (line: string) => linkParts(line).flatMap((p) => p.url ?? []);

test('linkParts finds web addresses and keeps the whole line', () => {
  const line = '  Local:   http://localhost:5173/ (see https://example.com/a_(b)).';
  assert.deepEqual(urls(line), ['http://localhost:5173/', 'https://example.com/a_(b)']);
  assert.equal(linkParts(line).map((p) => p.text).join(''), line);
  assert.deepEqual(urls('at http://[::1]:80/x, [http://127.0.0.1:3000]'), ['http://[::1]:80/x', 'http://127.0.0.1:3000']);
});

test('linkParts leaves other text and other schemes alone', () => {
  assert.deepEqual(linkParts('javascript:alert(1) http:// done'), [{ text: 'javascript:alert(1) http:// done' }]);
});

test('resolveClientUrl points local addresses at the host this page was opened at', () => {
  assert.equal(resolveClientUrl('http://localhost:5173/a', '192.0.2.10'), 'http://192.0.2.10:5173/a');
  assert.equal(resolveClientUrl('http://0.0.0.0:80/', '192.0.2.10'), 'http://192.0.2.10/');
  assert.equal(resolveClientUrl('http://localhost:5173', 'localhost'), 'http://localhost:5173');
  assert.equal(resolveClientUrl('https://example.com/', '192.0.2.10'), 'https://example.com/');
  assert.equal(resolveClientUrl('http://localhost:5173', '192.0.2.10', true), 'http://localhost:5173');
  assert.equal(resolveClientUrl('http://0.0.0.0:5173/', '192.0.2.10', true), 'http://localhost:5173/');
});
