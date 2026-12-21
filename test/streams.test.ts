import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboardApiHandler } from '../server/api.ts';
import { createSelfSignedCertificate } from '../server/certificate.ts';
import { DeviceStore } from '../server/devices.ts';
import { createFileReader } from '../server/fileCache.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';
import { createTlsFront } from '../server/tlsFront.ts';

test('a file is parsed once per change, and each caller gets its own copy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'file-cache-'));
  try {
    const file = join(dir, 'a.json');
    let parsed = 0;
    const read = createFileReader((content) => {
      parsed++;
      return JSON.parse(content) as { list: number[] };
    });
    assert.equal(read(file), undefined);
    const age = (ms: number) => utimesSync(file, new Date(), new Date(Date.now() - ms));
    writeFileSync(file, '{"list":[1]}');
    age(60_000);
    read(file)?.list.push(99);
    assert.deepEqual(read(file), { list: [1] });
    assert.equal(parsed, 1);
    // Same length, so the times are what tell it apart.
    writeFileSync(file, '{"list":[2]}');
    age(30_000);
    assert.deepEqual(read(file), { list: [2] });
    assert.equal(parsed, 2);
    // Just written: rewrites that leave the same times and size must still be seen, so it is read each time.
    const now = new Date();
    writeFileSync(file, '{"list":[3]}');
    utimesSync(file, now, now);
    assert.deepEqual(read(file), { list: [3] });
    writeFileSync(file, '{"list":[4]}');
    utimesSync(file, now, now);
    assert.deepEqual(read(file), { list: [4] });
    rmSync(file);
    assert.equal(read(file), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a change to the devices file by another process is seen at once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'devices-cache-'));
  try {
    const file = join(dir, 'devices.json');
    const mine = new DeviceStore(file);
    const { rawToken, device } = mine.redeemPairing({ code: mine.createPairingChallenge().code });
    assert.ok(mine.verifyToken(rawToken));
    new DeviceStore(file).revoke(device.id);
    assert.equal(mine.verifyToken(rawToken), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Reads a stream's events for a while. */
async function events(url: string, during: () => void): Promise<{ type: string; key?: string; reset?: boolean; entries?: { line: string }[] }[]> {
  const controller = new AbortController();
  const res = await fetch(url, { signal: controller.signal });
  let text = '';
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) text += decoder.decode(chunk, { stream: true });
  })().catch(() => {});
  await new Promise((done) => setTimeout(done, 50));
  during();
  await new Promise((done) => setTimeout(done, 400));
  controller.abort();
  await reading;
  return text.split('\n\n').filter((f) => f.startsWith('data: ')).map((f) => JSON.parse(f.slice(6)));
}

test('a stream carries only the log it asked for, buffered lines first and new ones in a batch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stream-logs-'));
  const manager = new DashboardManager(new EnvironmentStore(dir, join(dir, 'environments.json')), { startHealthPolling: false });
  const handler = createDashboardApiHandler(manager, { devices: new DeviceStore(join(dir, 'devices.json')) });
  const server = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/dashboard-api/events`;
  // The method that process output goes through.
  const log = (key: string, line: string) =>
    (manager as unknown as { appendLog: (k: string, s: string, raw: string) => void }).appendLog(key, 'stdout', line);
  const logsOf = (list: Awaited<ReturnType<typeof events>>) =>
    list.filter((e) => e.type !== 'state').map((e) => [e.type, e.key, e.reset ?? false, e.entries?.map((x) => x.line)]);
  try {
    log('a', 'old');
    const one = await events(`${base}?log=a`, () => {
      log('a', 'one\ntwo');
      log('b', 'other');
    });
    assert.deepEqual(logsOf(one), [
      ['logs', 'a', true, ['old']],
      ['logs', 'a', false, ['one', 'two']],
    ]);
    assert.deepEqual(logsOf(await events(`${base}?log=`, () => log('a', 'x'))), []);
    const all = await events(base, () => log('b', 'y'));
    assert.deepEqual(all.filter((e) => e.type === 'log').map((e) => e.key), ['b']);
  } finally {
    server.closeAllConnections();
    server.close();
    await manager.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the HTTPS port answers plain HTTP with a redirect to the same address', async () => {
  const made = createSelfSignedCertificate({ dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'], commonName: 'test', days: 1, now: new Date() });
  const front = createTlsFront(https.createServer({ cert: made.certPem, key: made.keyPem }, (req, res) => res.end(`secure ${req.url}`)));
  await new Promise<void>((done) => front.server.listen(0, '127.0.0.1', done));
  const { port } = front.server.address() as AddressInfo;
  try {
    const plain = await fetch(`http://127.0.0.1:${port}/a/b?pair=1`, { redirect: 'manual' });
    assert.equal(plain.status, 307);
    assert.equal(plain.headers.get('location'), `https://127.0.0.1:${port}/a/b?pair=1`);

    const body = await new Promise<string>((done, reject) => {
      https.get({ host: '127.0.0.1', port, path: '/x', rejectUnauthorized: false, agent: false }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => done(text));
      }).on('error', reject);
    });
    assert.equal(body, 'secure /x');
  } finally {
    await new Promise<void>((done) => {
      front.server.close(() => done());
      front.closeAllConnections();
    });
  }
});
