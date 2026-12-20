import assert from 'node:assert/strict';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccessController, validateTls } from '../server/access.ts';
import { createSelfSignedCertificate, isUsableDnsName } from '../server/certificate.ts';

const made = createSelfSignedCertificate({
  dnsNames: ['localhost', 'my-pc'],
  ipAddresses: ['127.0.0.1', '192.168.1.20'],
  commonName: 'Dev Dashboard',
  days: 365,
});
const cert = new X509Certificate(made.certPem);

test('a generated certificate is self-signed, for the names and addresses it was given', () => {
  assert.ok(cert.checkHost('localhost'));
  assert.ok(cert.checkHost('my-pc'));
  assert.equal(cert.checkHost('other.example'), undefined);
  assert.ok(cert.checkIP('127.0.0.1'));
  assert.ok(cert.checkIP('192.168.1.20'));
  assert.equal(cert.checkIP('10.0.0.1'), undefined);
  assert.equal(cert.ca, false, 'a server certificate, not a certificate authority');
  assert.equal(cert.issuer, cert.subject, 'self-signed: issuer and subject are the same');
  assert.match(cert.subject, /CN=Dev Dashboard/);
  assert.equal(cert.verify(cert.publicKey), true, 'the signature checks out with its own key');
  assert.equal(cert.checkPrivateKey(createPrivateKey(made.keyPem)), true, 'the key pairs with the certificate');
});

test('the validity period ends the number of days asked for', () => {
  const dayMs = 86_400_000;
  const start = Date.parse(cert.validFrom);
  const end = Date.parse(cert.validTo);
  assert.ok(Math.abs(end - start - (365 * dayMs + 60_000)) < 2 * dayMs, 'about 365 days, starting a minute before now');
  assert.ok(Math.abs(end - made.notAfter.getTime()) < 2000, 'the expiry date matches the one returned');
});

test('a TLS client that trusts the certificate completes a handshake with a server using it', async () => {
  const server = https.createServer({ cert: made.certPem, key: made.keyPem }, (_req, res) => res.end('ok'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    const body = await new Promise<string>((resolve, reject) => {
      https
        .get({ host: '127.0.0.1', port, servername: 'localhost', ca: made.certPem, path: '/' }, (res) => {
          let text = '';
          res.on('data', (chunk: Buffer) => (text += chunk.toString()));
          res.on('end', () => resolve(text));
        })
        .on('error', reject);
    });
    assert.equal(body, 'ok');
  } finally {
    server.close();
  }
});

test('a client that does not trust the certificate is refused, as a browser warning would have it', async () => {
  const server = https.createServer({ cert: made.certPem, key: made.keyPem }, (_req, res) => res.end('ok'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    const code = await new Promise<string | undefined>((resolve) => {
      https
        .get({ host: '127.0.0.1', port, servername: 'localhost', path: '/' }, (res) => {
          res.resume();
          resolve(undefined);
        })
        .on('error', (err: NodeJS.ErrnoException) => resolve(err.code));
    });
    assert.equal(code, 'DEPTH_ZERO_SELF_SIGNED_CERT');
  } finally {
    server.close();
  }
});

test('names that are not plain host names, or addresses that are not IPv4, are refused', () => {
  assert.equal(isUsableDnsName('my-pc'), true);
  assert.equal(isUsableDnsName('bad name'), false);
  assert.equal(isUsableDnsName('-leading'), false);
  assert.throws(
    () => createSelfSignedCertificate({ dnsNames: ['bad name'], ipAddresses: [], commonName: 'x', days: 1 }),
    /Not a usable host name/,
  );
  assert.throws(
    () => createSelfSignedCertificate({ dnsNames: [], ipAddresses: ['::1'], commonName: 'x', days: 1 }),
    /Only IPv4/,
  );
  assert.throws(
    () => createSelfSignedCertificate({ dnsNames: [], ipAddresses: [], commonName: 'x', days: 1 }),
    /at least one/,
  );
});

test('AccessController.createCertificate writes a usable certificate and leaves the saved settings alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-cert-'));
  try {
    const accessFile = join(root, 'access.json');
    const access = new AccessController(accessFile, {});
    const created = access.createCertificate();

    assert.equal(created.certFile, join(root, 'tls', 'cert.pem'));
    assert.equal(created.keyFile, join(root, 'tls', 'key.pem'));
    assert.ok(created.names.includes('localhost'));
    assert.ok(created.names.includes('127.0.0.1'));
    assert.ok(created.expiresAt > Date.now() + 300 * 86_400_000);
    assert.doesNotThrow(() => validateTls({ certFile: created.certFile, keyFile: created.keyFile }));
    assert.ok(new X509Certificate(readFileSync(created.certFile)).checkHost('localhost'));

    // Making a certificate does not turn HTTPS on or write the settings file.
    assert.equal(existsSync(accessFile), false);
    assert.equal(access.settings().tls.enabled, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
