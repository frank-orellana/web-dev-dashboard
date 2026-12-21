import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, dashboardApi } from '../src/api.ts';

// The UI's API client, with fetch stubbed: what a refused request looks like to the page.
async function withFetch(response: Response, run: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => response) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

test('a paused pairing keeps its code and the seconds to wait, so the page can explain it', async () => {
  const response = new Response(
    JSON.stringify({ error: 'too_many_attempts', message: 'Too many failed pairing attempts. Try again in 540 seconds.' }),
    { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '540' } },
  );
  await withFetch(response, async () => {
    await assert.rejects(dashboardApi.pairDevice({ code: '000000' }), (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 429);
      assert.equal(err.code, 'too_many_attempts');
      assert.equal(err.retryAfter, 540);
      assert.match(err.message, /Try again in 540 seconds/);
      return true;
    });
  });
});

test('a failure with only an error text, or with no body at all, still gives a readable message', async () => {
  await withFetch(new Response(JSON.stringify({ error: 'Invalid or expired pairing code' }), { status: 400 }), async () => {
    await assert.rejects(dashboardApi.pairDevice({ code: '1' }), (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.message, 'Invalid or expired pairing code');
      assert.equal(err.retryAfter, undefined);
      return true;
    });
  });
  await withFetch(new Response('', { status: 502 }), async () => {
    await assert.rejects(dashboardApi.getAuthStatus(), /HTTP 502/);
  });
});
