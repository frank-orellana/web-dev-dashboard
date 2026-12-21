import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccessController, resolveAccess, savedProtocol, validateTls } from '../server/access.ts';
import { createDashboardApiHandler } from '../server/api.ts';
import { TOOL_COOKIE_NAME, DeviceStore } from '../server/devices.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';

const hasOpenssl = spawnSync('openssl', ['version']).status === 0;

function makeCert(dir: string, name: string): { certFile: string; keyFile: string } {
  const certFile = join(dir, `${name}.crt`);
  const keyFile = join(dir, `${name}.key`);
  const made = spawnSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=localhost'],
    { stdio: 'ignore' },
  );
  assert.equal(made.status, 0, 'openssl could not create a test certificate');
  return { certFile, keyFile };
}

test('by default the dashboard listens on this PC only, over HTTP', () => {
  const access = resolveAccess({ lan: false, tls: { enabled: false } }, {});
  assert.equal(access.host, '127.0.0.1');
  assert.equal(access.lanEnabled, false);
  assert.equal(access.protocol, 'http');
});

test('network access listens on every interface', () => {
  const access = resolveAccess({ lan: true, tls: { enabled: false } }, {});
  assert.equal(access.host, '0.0.0.0');
  assert.equal(access.lanEnabled, true);
});

test('environment variables override the saved address and HTTPS settings, and say so', () => {
  const host = resolveAccess({ lan: false, tls: { enabled: false } }, { DASHBOARD_HOST: '192.168.1.10' });
  assert.equal(host.host, '192.168.1.10');
  assert.equal(host.lanEnabled, true);
  assert.equal(host.hostOverridden, true);

  const tls = resolveAccess(
    { lan: false, tls: { enabled: false } },
    { DASHBOARD_TLS_CERT: '/certs/a.crt', DASHBOARD_TLS_KEY: '/certs/a.key' },
  );
  assert.equal(tls.protocol, 'https');
  assert.equal(tls.tlsOverridden, true);
});

test('HTTPS needs both files, and they must form a matching pair', { skip: !hasOpenssl }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-tls-'));
  try {
    const pair = makeCert(dir, 'one');
    const other = makeCert(dir, 'two');
    validateTls(pair);
    assert.throws(() => validateTls({ certFile: pair.certFile }), /needs a certificate file and a private key/);
    assert.throws(() => validateTls({ certFile: pair.certFile, keyFile: join(dir, 'missing.key') }), /File not found/);
    assert.throws(() => validateTls({ certFile: pair.certFile, keyFile: other.keyFile }), /do not match/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a bad change to the access settings is refused and the file is left as it was', { skip: !hasOpenssl }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-access-'));
  try {
    const file = join(dir, 'access.json');
    const controller = new AccessController(file, {});
    controller.update({ lan: true });
    const before = readFileSync(file, 'utf8');

    assert.throws(() => controller.update({ lan: 'yes' }), /lan must be true or false/);
    assert.throws(() => controller.update({ tls: { enabled: true } }), /needs a certificate file/);
    assert.throws(() => controller.update({ tls: 'on' }), /tls must be an object/);
    assert.equal(readFileSync(file, 'utf8'), before);

    const pair = makeCert(dir, 'ok');
    controller.update({ tls: { enabled: true, certFile: pair.certFile, keyFile: pair.keyFile } });
    assert.equal(savedProtocol(file, {}), 'https');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a saved HTTPS change is checked even when environment variables set HTTPS for this run', { skip: !hasOpenssl }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-access-env-'));
  try {
    const file = join(dir, 'access.json');
    const pair = makeCert(dir, 'env');
    const env = { DASHBOARD_TLS_CERT: pair.certFile, DASHBOARD_TLS_KEY: pair.keyFile };
    const controller = new AccessController(file, env);
    assert.throws(
      () => controller.update({ tls: { enabled: true, certFile: join(dir, 'missing.pem'), keyFile: join(dir, 'missing.key') } }),
      /File not found/,
    );
    assert.equal(existsSync(file), false, 'a refused change is not written');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a change to the saved access takes effect on restart and is reported as pending', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-access-restart-'));
  try {
    const file = join(dir, 'access.json');
    const controller = new AccessController(file, {});
    assert.equal(controller.running.host, '127.0.0.1');

    const view = controller.update({ lan: true });
    assert.equal(view.restartRequired, true);
    assert.equal(view.running.host, '127.0.0.1');
    assert.equal(view.pending.host, '0.0.0.0');
    assert.equal(new AccessController(file, {}).running.host, '0.0.0.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('over HTTPS the dashboard serves its API, leaves the tool cookie usable by HTTP tools, and keeps host-only routes local', { skip: !hasOpenssl }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-https-'));
  const pair = makeCert(dir, 'serve');
  const manager = new DashboardManager(new EnvironmentStore(dir, join(dir, 'environments.json')), {
    startHealthPolling: false,
  });
  const devices = new DeviceStore(join(dir, 'devices.json'));
  const accessFile = join(dir, 'access.json');
  const access = new AccessController(accessFile, {});
  access.update({ lan: true, tls: { enabled: true, certFile: pair.certFile, keyFile: pair.keyFile } });
  const handler = createDashboardApiHandler(manager, {
    devices,
    access: new AccessController(accessFile, {}),
    getRemoteAddress: (req) => (req.headers['x-test-remote'] as string | undefined) ?? '127.0.0.1',
  });
  const server = https.createServer({ cert: readFileSync(pair.certFile), key: readFileSync(pair.keyFile) }, (req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  const request = (opts: { path: string; method?: string; headers?: Record<string, string>; body?: string }) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }>((resolve, reject) => {
      const req = https.request(
        {
          host: '127.0.0.1',
          port,
          path: `/dashboard-api${opts.path}`,
          method: opts.method ?? 'GET',
          rejectUnauthorized: false,
          headers: { host: `127.0.0.1:${port}`, ...(opts.headers ?? {}) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status: res.statusCode ?? 0, headers: res.headers, json: text ? JSON.parse(text) : {} });
          });
        },
      );
      req.on('error', reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });

  try {
    // The host PC reads the access settings over HTTPS.
    const hostView = await request({ path: '/access' });
    assert.equal(hostView.status, 200);
    assert.equal((hostView.json.running as { protocol: string }).protocol, 'https');

    // A paired phone pairs over HTTPS, and the tool cookie is not marked Secure, so HTTP tools get it too.
    const { code } = devices.createPairingChallenge();
    const paired = await request({
      path: '/devices/pair',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-remote': '192.168.1.60' },
      body: JSON.stringify({ code }),
    });
    assert.equal(paired.status, 200);
    const setCookie = String(paired.headers['set-cookie'] ?? '');
    assert.match(setCookie, new RegExp(`${TOOL_COOKIE_NAME}=`));
    assert.doesNotMatch(setCookie, /; Secure/);

    // The phone cannot read or change the access settings.
    const phoneView = await request({ path: '/access', headers: { 'x-test-remote': '192.168.1.60', authorization: `Bearer ${String(paired.json.token)}` } });
    assert.equal(phoneView.status, 403);
  } finally {
    await manager.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('half-configured HTTPS is reported, so the dashboard does not start over plain HTTP', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-access-half-'));
  try {
    const file = join(dir, 'access.json');
    assert.equal(new AccessController(file, {}).problem(), undefined);
    assert.equal(new AccessController(file, { DASHBOARD_TLS_CERT: 'c', DASHBOARD_TLS_KEY: 'k' }).problem(), undefined);
    assert.match(new AccessController(file, { DASHBOARD_TLS_CERT: 'c' }).problem() ?? '', /both DASHBOARD_TLS_CERT and DASHBOARD_TLS_KEY/);
    assert.match(new AccessController(file, { DASHBOARD_TLS_KEY: 'k' }).problem() ?? '', /both DASHBOARD_TLS_CERT and DASHBOARD_TLS_KEY/);

    writeFileSync(file, JSON.stringify({ lan: true, tls: { enabled: true, certFile: join(dir, 'c.pem') } }));
    assert.match(new AccessController(file, {}).problem() ?? '', /is missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
