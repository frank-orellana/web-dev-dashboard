import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isIPv4 } from 'node:net';

/**
 * A self-signed certificate for this PC, so the dashboard can serve HTTPS without a separate tool. Node cannot create
 * certificates, so this writes the ASN.1 structure by hand: an ECDSA P-256 key, a certificate valid for the names and
 * IPv4 addresses given, and an ECDSA-SHA256 signature. The tests read the result back with X509Certificate and
 * complete a TLS handshake with it.
 */

export interface SelfSignedCertificate {
  certPem: string;
  keyPem: string;
  notAfter: Date;
}

export interface CertificateOptions {
  /** Host names the certificate is valid for, such as "localhost". ASCII letters, digits and hyphens only. */
  dnsNames: string[];
  /** IPv4 addresses the certificate is valid for, such as "127.0.0.1" or a LAN address. */
  ipAddresses: string[];
  /** Common name shown in browser warnings. */
  commonName: string;
  days: number;
  now?: Date;
}

const OID = {
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  serverAuth: '1.3.6.1.5.5.7.3.1',
} as const;

const DNS_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/** True for a host name a certificate can list: letters, digits and hyphens in dot-separated labels. */
export function isUsableDnsName(name: string): boolean {
  return name.length <= 253 && DNS_NAME.test(name);
}

function encodeLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let n = length; n > 0; n = Math.floor(n / 256)) bytes.unshift(n % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** One DER element: its tag, the length, then the content. */
function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content]);
}

const sequence = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]): Buffer => tlv(0x31, Buffer.concat(parts));
const octetString = (content: Buffer): Buffer => tlv(0x04, content);
const utf8String = (text: string): Buffer => tlv(0x0c, Buffer.from(text, 'utf8'));
const explicit = (number: number, content: Buffer): Buffer => tlv(0xa0 | number, content);

function objectIdentifier(dotted: string): Buffer {
  const arcs = dotted.split('.').map(Number);
  const bytes: number[] = [40 * arcs[0] + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const groups = [arc & 0x7f];
    for (let rest = arc >>> 7; rest > 0; rest >>>= 7) groups.unshift((rest & 0x7f) | 0x80);
    bytes.push(...groups);
  }
  return tlv(0x06, Buffer.from(bytes));
}

/** A validity date: UTCTime before 2050, GeneralizedTime after, as RFC 5280 requires. */
function validityTime(date: Date): Buffer {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  const year = date.getUTCFullYear();
  const text = `${pad(year, 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(
    date.getUTCMinutes(),
  )}${pad(date.getUTCSeconds())}Z`;
  return year < 2050 ? tlv(0x17, Buffer.from(text.slice(2), 'ascii')) : tlv(0x18, Buffer.from(text, 'ascii'));
}

function toPem(label: string, der: Buffer): string {
  const body = der.toString('base64').match(/.{1,64}/g)?.join('\n') ?? '';
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

export function createSelfSignedCertificate(options: CertificateOptions): SelfSignedCertificate {
  const dnsNames = options.dnsNames;
  const ipAddresses = options.ipAddresses;
  if (dnsNames.length === 0 && ipAddresses.length === 0) {
    throw new Error('A certificate needs at least one host name or IP address');
  }
  for (const name of dnsNames) {
    if (!isUsableDnsName(name)) throw new Error(`Not a usable host name: ${name}`);
  }
  for (const ip of ipAddresses) {
    if (!isIPv4(ip)) throw new Error(`Only IPv4 addresses can be listed: ${ip}`);
  }

  const now = options.now ?? new Date();
  // Starts a minute in the past so a clock that is slightly behind does not reject it at once.
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + options.days * 86_400_000);

  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  // SubjectPublicKeyInfo: the DER form of the public key is already the structure a certificate embeds.
  const subjectPublicKeyInfo = publicKey.export({ format: 'der', type: 'spki' });

  // A positive serial number: the top bit is clear and the first byte is not zero.
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;

  const signatureAlgorithm = sequence(objectIdentifier(OID.ecdsaWithSha256));
  const name = sequence(set(sequence(objectIdentifier(OID.commonName), utf8String(options.commonName))));

  const extension = (id: string, value: Buffer, critical = false): Buffer =>
    sequence(objectIdentifier(id), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), octetString(value));

  const names = [
    ...dnsNames.map((dns) => tlv(0x82, Buffer.from(dns, 'ascii'))),
    ...ipAddresses.map((ip) => tlv(0x87, Buffer.from(ip.split('.').map(Number)))),
  ];
  const extensions = sequence(
    // Not a certificate authority.
    extension(OID.basicConstraints, sequence(), true),
    // Only a digital signature: a TLS server key. BIT STRING with bit 0 set and 7 unused bits.
    extension(OID.keyUsage, Buffer.from([0x03, 0x02, 0x07, 0x80]), true),
    extension(OID.extKeyUsage, sequence(objectIdentifier(OID.serverAuth))),
    extension(OID.subjectAltName, sequence(...names)),
  );

  const tbsCertificate = sequence(
    explicit(0, Buffer.from([0x02, 0x01, 0x02])), // version 3
    tlv(0x02, serial),
    signatureAlgorithm,
    name, // issuer: the certificate signs itself
    sequence(validityTime(notBefore), validityTime(notAfter)),
    name,
    subjectPublicKeyInfo,
    explicit(3, extensions),
  );

  const signature = sign('sha256', tbsCertificate, privateKey);
  const certificate = sequence(tbsCertificate, signatureAlgorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));

  return {
    certPem: toPem('CERTIFICATE', certificate),
    keyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    notAfter,
  };
}
