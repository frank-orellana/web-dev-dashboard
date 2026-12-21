import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from 'node:crypto';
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
  /** Signs the certificate with this authority. Without it, the certificate signs itself. */
  issuer?: { certPem: string; keyPem: string };
}

/**
 * The IPv4 ranges an authority made here may vouch for: loopback, private, link-local and the shared range that
 * overlay networks such as Tailscale use. Each is [first address, prefix length].
 */
const LOCAL_RANGES: [string, number][] = [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16],
  ['100.64.0.0', 10],
];

const ipv4Number = (ip: string) => ip.split('.').reduce((value, part) => value * 256 + Number(part), 0);

/** True for an address inside LOCAL_RANGES. */
export function isLocalAddress(ip: string): boolean {
  return LOCAL_RANGES.some(([base, prefix]) => {
    const size = 2 ** (32 - prefix);
    return Math.floor(ipv4Number(ip) / size) === Math.floor(ipv4Number(base) / size);
  });
}

const OID = {
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  nameConstraints: '2.5.29.30',
  subjectKeyId: '2.5.29.14',
  authorityKeyId: '2.5.29.35',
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

const signatureAlgorithm = sequence(objectIdentifier(OID.ecdsaWithSha256));
const distinguishedName = (commonName: string) =>
  sequence(set(sequence(objectIdentifier(OID.commonName), utf8String(commonName))));
const extension = (id: string, value: Buffer, critical = false): Buffer =>
  sequence(objectIdentifier(id), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), octetString(value));

/** Identifies a public key, so a client can tell which authority signed a certificate. */
function keyId(key: KeyObject): Buffer {
  return createHash('sha1').update(key.export({ format: 'der', type: 'spki' })).digest();
}

interface Unsigned {
  subject: string;
  issuer: string;
  publicKey: KeyObject;
  signingKey: KeyObject;
  days: number;
  now?: Date;
  extensions: Buffer[];
}

function signCertificate(spec: Unsigned): { certPem: string; notAfter: Date } {
  const now = spec.now ?? new Date();
  // Starts a minute in the past so a clock that is slightly behind does not reject it at once.
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + spec.days * 86_400_000);

  // A positive serial number: the top bit is clear and the first byte is not zero.
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;

  const tbsCertificate = sequence(
    explicit(0, Buffer.from([0x02, 0x01, 0x02])), // version 3
    tlv(0x02, serial),
    signatureAlgorithm,
    distinguishedName(spec.issuer),
    sequence(validityTime(notBefore), validityTime(notAfter)),
    distinguishedName(spec.subject),
    // SubjectPublicKeyInfo: the DER form of the public key is already the structure a certificate embeds.
    spec.publicKey.export({ format: 'der', type: 'spki' }),
    explicit(3, sequence(...spec.extensions)),
  );

  const signature = sign('sha256', tbsCertificate, spec.signingKey);
  const certificate = sequence(tbsCertificate, signatureAlgorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  return { certPem: toPem('CERTIFICATE', certificate), notAfter };
}

const newKeyPair = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const exportKey = (key: KeyObject) => key.export({ format: 'pem', type: 'pkcs8' }).toString();

/**
 * A certificate authority for this PC. A device that installs it trusts every certificate it signs, so it is
 * limited by name constraints to the host names given (and their subdomains) and to local IPv4 addresses: its key
 * cannot be used to impersonate a public website.
 */
export function createCertificateAuthority(options: {
  commonName: string;
  dnsNames: string[];
  days: number;
  now?: Date;
}): SelfSignedCertificate {
  const { publicKey, privateKey } = newKeyPair();
  const mask = (prefix: number) => Array.from({ length: 4 }, (_, i) => (0xff00 >> Math.max(0, Math.min(8, prefix - i * 8))) & 0xff);
  const subtree = (name: Buffer) => sequence(name);
  const permitted = [
    ...options.dnsNames.map((dns) => subtree(tlv(0x82, Buffer.from(dns, 'ascii')))),
    ...LOCAL_RANGES.map(([base, prefix]) => subtree(tlv(0x87, Buffer.from([...base.split('.').map(Number), ...mask(prefix)])))),
  ];
  const made = signCertificate({
    subject: options.commonName,
    issuer: options.commonName,
    publicKey,
    signingKey: privateKey,
    days: options.days,
    now: options.now,
    extensions: [
      // A certificate authority that signs server certificates only, not other authorities.
      extension(OID.basicConstraints, sequence(tlv(0x01, Buffer.from([0xff])), tlv(0x02, Buffer.from([0]))), true),
      // keyCertSign and cRLSign: bits 5 and 6, one unused bit.
      extension(OID.keyUsage, Buffer.from([0x03, 0x02, 0x01, 0x06]), true),
      extension(OID.nameConstraints, sequence(tlv(0xa0, Buffer.concat(permitted))), true),
      extension(OID.subjectKeyId, octetString(keyId(publicKey))),
    ],
  });
  return { ...made, keyPem: exportKey(privateKey) };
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

  const { publicKey, privateKey } = newKeyPair();
  let issuer = options.commonName;
  let signingKey = privateKey;
  const authorityExtensions: Buffer[] = [];
  if (options.issuer) {
    const authority = new X509Certificate(options.issuer.certPem);
    issuer = /^CN=(.*)$/m.exec(authority.subject)?.[1] ?? '';
    signingKey = createPrivateKey(options.issuer.keyPem);
    authorityExtensions.push(extension(OID.authorityKeyId, sequence(tlv(0x80, keyId(authority.publicKey)))));
  }

  const names = [
    ...dnsNames.map((dns) => tlv(0x82, Buffer.from(dns, 'ascii'))),
    ...ipAddresses.map((ip) => tlv(0x87, Buffer.from(ip.split('.').map(Number)))),
  ];
  const made = signCertificate({
    subject: options.commonName,
    issuer,
    publicKey,
    signingKey,
    days: options.days,
    now: options.now,
    extensions: [
      // Not a certificate authority.
      extension(OID.basicConstraints, sequence(), true),
      // Only a digital signature: a TLS server key. BIT STRING with bit 0 set and 7 unused bits.
      extension(OID.keyUsage, Buffer.from([0x03, 0x02, 0x07, 0x80]), true),
      extension(OID.extKeyUsage, sequence(objectIdentifier(OID.serverAuth))),
      extension(OID.subjectAltName, sequence(...names)),
      ...authorityExtensions,
    ],
  });
  return { ...made, keyPem: exportKey(privateKey) };
}
