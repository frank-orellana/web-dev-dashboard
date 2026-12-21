import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, dashboardApi, onAccessLost } from '../src/api.ts';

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

// A stand-in for the page's localStorage, so the tests do not depend on the Node version's own.
function withStorage(run: (store: Map<string, string>) => Promise<void>): Promise<void> {
  const store = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  });
  return run(store).finally(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  });
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('the dashboard token is kept in storage after pairing and sent as a header, never read from a cookie', async () => {
  await withStorage(async (store) => {
    const seen: Array<Record<string, string>> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      seen.push({ ...((init?.headers as Record<string, string>) ?? {}) });
      return seen.length === 1 ? json({ ok: true, device: { id: 'd1' }, token: 'secret-token', toolToken: 'tool' }) : json({ ok: true });
    }) as typeof fetch;
    try {
      const paired = await dashboardApi.pairDevice({ code: '123456' });
      assert.equal(store.get('web-dev-dashboard-token'), 'secret-token');
      assert.ok(!('token' in paired) && !('toolToken' in paired), 'the page does not pass the tokens on');
      assert.equal(seen[0].Authorization, undefined);
      await dashboardApi.getAuthStatus();
      assert.equal(seen[1].Authorization, 'Bearer secret-token');
    } finally {
      globalThis.fetch = original;
    }
  });
});

test('the stored token is dropped when the server says the device is not trusted, or reports no sign-in', async () => {
  await withStorage(async (store) => {
    store.set('web-dev-dashboard-token', 'old');
    await withFetch(json({ error: 'untrusted_device', message: 'Not trusted' }, 401), async () => {
      await assert.rejects(dashboardApi.getAuthStatus());
    });
    assert.equal(store.has('web-dev-dashboard-token'), false);

    store.set('web-dev-dashboard-token', 'old');
    await withFetch(json({ authenticated: false, local: false }), async () => {
      await dashboardApi.getAuthStatus();
    });
    assert.equal(store.has('web-dev-dashboard-token'), false);

    store.set('web-dev-dashboard-token', 'keep');
    await withFetch(json({ authenticated: true, local: false }), async () => {
      await dashboardApi.getAuthStatus();
    });
    assert.equal(store.get('web-dev-dashboard-token'), 'keep');
  });
});

test('the live stream reads frames split across chunks, skips the heartbeat, and stops when asked', async () => {
  await withStorage(async (store) => {
    store.set('web-dev-dashboard-token', 'tok');
    const enc = new TextEncoder();
    const frame = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    const log = frame({ type: 'logs', key: 'a', entries: [{ text: 'hi' }], reset: true });
    const chunks = [': heartbeat\n\n', log.slice(0, 10), log.slice(10), frame({ type: 'state', state: { n: 1 } })];
    let headers: Record<string, string> = {};
    let calls = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      calls++;
      headers = { ...((init?.headers as Record<string, string>) ?? {}) };
      const body = new ReadableStream({
        start(controller) {
          for (const c of chunks) controller.enqueue(enc.encode(c));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;
    const got: unknown[] = [];
    const connection: boolean[] = [];
    try {
      const stop = dashboardApi.subscribe({
        onState: (s) => got.push(['state', s]),
        onLogs: (k, e, reset) => got.push(['logs', k, e, reset]),
        onConnectionChange: (c) => connection.push(c),
      });
      await new Promise((r) => setTimeout(r, 100));
      stop();
      assert.equal(headers.Authorization, 'Bearer tok');
      assert.deepEqual(got, [['logs', 'a', [{ text: 'hi' }], true], ['state', { n: 1 }]]);
      assert.deepEqual(connection.slice(0, 2), [true, false], 'connected, then noticed the end of the stream');
      const after = calls;
      await new Promise((r) => setTimeout(r, 1300));
      assert.equal(calls, after, 'no reconnect after the page stopped listening');
    } finally {
      globalThis.fetch = original;
    }
  });
});

test('the page hears once that its access ended, from a request or the live stream, and only if it had a token', async () => {
  await withStorage(async (store) => {
    let lost = 0;
    onAccessLost(() => lost++);
    const refused = () => json({ error: 'untrusted_device' }, 401);
    try {
      await withFetch(refused(), async () => {
        await assert.rejects(dashboardApi.getAuthStatus());
      });
      assert.equal(lost, 0, 'a device that never paired has lost nothing');

      store.set('web-dev-dashboard-token', 'revoked');
      const original = globalThis.fetch;
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return refused();
      }) as typeof fetch;
      try {
        const stop = dashboardApi.subscribe({ onState: () => {}, onLogs: () => {} });
        await new Promise((r) => setTimeout(r, 1300));
        stop();
      } finally {
        globalThis.fetch = original;
      }
      assert.equal(lost, 1);
      assert.equal(calls, 1, 'a refused stream is not retried');
      assert.equal(store.size, 0);
    } finally {
      onAccessLost(undefined);
    }
  });
});
