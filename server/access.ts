import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createSecureContext } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { createCertificateAuthority, createSelfSignedCertificate, isLocalAddress, isUsableDnsName } from './certificate.ts';
import { lanAddresses } from './devices.ts';
import { writePrivateFile } from './security.ts';
import type { AccessSettings, AccessView, CreatedCertificate, EffectiveAccess, TlsSettings } from './types.ts';

/** How long a certificate made from the Devices tab stays valid. Browsers warn about it either way. */
export const CERTIFICATE_DAYS = 365;
/** How long the local certificate authority stays valid: devices install it once. */
export const AUTHORITY_DAYS = 1825;

/**
 * Network access: which address the dashboard listens on, and whether it serves HTTPS.
 *
 * The default is this PC only (127.0.0.1, plain HTTP). Devices on the network are allowed when the
 * host turns on network access in the Devices tab. HTTPS needs a certificate and its private key.
 * Environment variables override the saved settings for a headless run: DASHBOARD_HOST sets the
 * address, and DASHBOARD_TLS_CERT with DASHBOARD_TLS_KEY turn HTTPS on.
 */
export const DEFAULT_ACCESS: AccessSettings = { lan: false, tls: { enabled: false } };

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export function defaultAccessPath(): string {
  if (process.env.DASHBOARD_ACCESS) return resolve(process.env.DASHBOARD_ACCESS);
  return join(homedir(), '.web-dev-dashboard', 'access.json');
}

/** Checks that HTTPS can start: both files are set, exist, and form a matching certificate and key. */
export function validateTls(tls: { certFile?: string; keyFile?: string }): void {
  if (!tls.certFile || !tls.keyFile) {
    throw new Error('HTTPS needs a certificate file and a private key file');
  }
  for (const file of [tls.certFile, tls.keyFile]) {
    if (!existsSync(file)) throw new Error(`File not found: ${file}`);
  }
  try {
    createSecureContext({ cert: readFileSync(tls.certFile), key: readFileSync(tls.keyFile) });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`The certificate and the private key do not match or cannot be read: ${reason}`, { cause: err });
  }
}

/** The address and protocol a dashboard started with these settings and environment would use. */
export function resolveAccess(settings: AccessSettings, env: NodeJS.ProcessEnv): EffectiveAccess {
  const envTlsCert = env.DASHBOARD_TLS_CERT;
  const envTlsKey = env.DASHBOARD_TLS_KEY;
  let tls: EffectiveAccess['tls'];
  let tlsOverridden = false;
  if (envTlsCert || envTlsKey) {
    tlsOverridden = true;
    if (envTlsCert && envTlsKey) tls = { certFile: resolve(envTlsCert), keyFile: resolve(envTlsKey) };
  } else if (settings.tls.enabled && settings.tls.certFile && settings.tls.keyFile) {
    tls = { certFile: settings.tls.certFile, keyFile: settings.tls.keyFile };
  }

  const hostOverridden = Boolean(env.DASHBOARD_HOST);
  const host = env.DASHBOARD_HOST || (settings.lan ? '0.0.0.0' : '127.0.0.1');
  return {
    host,
    lanEnabled: !LOOPBACK_HOSTS.has(host),
    protocol: tls ? 'https' : 'http',
    tls,
    hostOverridden,
    tlsOverridden,
  };
}

/**
 * Why HTTPS is only half set up, if it is. A dashboard must not start then: serving plain HTTP instead would
 * send over the network what HTTPS was meant to protect.
 */
function incompleteTls(settings: AccessSettings, env: NodeJS.ProcessEnv): string | undefined {
  if (env.DASHBOARD_TLS_CERT || env.DASHBOARD_TLS_KEY) {
    return env.DASHBOARD_TLS_CERT && env.DASHBOARD_TLS_KEY
      ? undefined
      : 'Set both DASHBOARD_TLS_CERT and DASHBOARD_TLS_KEY, or neither';
  }
  if (settings.tls.enabled && !(settings.tls.certFile && settings.tls.keyFile)) {
    return 'HTTPS is on in the saved access settings, but a certificate file or private key file is missing';
  }
  return undefined;
}

function readSettings(filePath: string): AccessSettings {
  try {
    if (!existsSync(filePath)) return { ...DEFAULT_ACCESS, tls: { ...DEFAULT_ACCESS.tls } };
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<AccessSettings>;
    const tls: Partial<TlsSettings> = parsed.tls ?? {};
    return {
      lan: parsed.lan === true,
      tls: {
        enabled: tls.enabled === true,
        certFile: typeof tls.certFile === 'string' ? tls.certFile : undefined,
        keyFile: typeof tls.keyFile === 'string' ? tls.keyFile : undefined,
      },
    };
  } catch {
    return { ...DEFAULT_ACCESS, tls: { ...DEFAULT_ACCESS.tls } };
  }
}

/** Reads the protocol a dashboard started now would serve. Used by tools that link to the dashboard. */
export function savedProtocol(filePath = defaultAccessPath(), env: NodeJS.ProcessEnv = process.env): 'http' | 'https' {
  return resolveAccess(readSettings(filePath), env).protocol;
}

/**
 * Keeps the saved access settings and reports what is running. A change takes effect on restart.
 * Settings are checked before they are written, so a bad change leaves the file as it was.
 */
export class AccessController {
  private readonly filePath: string;
  private readonly env: NodeJS.ProcessEnv;
  readonly running: EffectiveAccess;

  constructor(filePath: string = defaultAccessPath(), env: NodeJS.ProcessEnv = process.env) {
    this.filePath = filePath;
    this.env = env;
    this.running = resolveAccess(readSettings(filePath), env);
  }

  settings(): AccessSettings {
    return readSettings(this.filePath);
  }

  /** A reason the dashboard should refuse to start with these settings; undefined when there is none. */
  problem(): string | undefined {
    const reason = incompleteTls(this.settings(), this.env);
    return reason && `${reason} (settings file: ${this.filePath})`;
  }

  /**
   * Makes a certificate for this PC's host names and LAN addresses, saved in a tls folder beside the settings file.
   * It signs itself, or is signed by the local certificate authority, which is made the first time and then reused so
   * devices that trust it accept later certificates too. It does not turn HTTPS on or save the file paths: the
   * Devices tab fills them in, and the host saves them like any other change. Making a new one replaces the old one,
   * which takes effect on restart.
   */
  createCertificate(options: { authority?: boolean; now?: Date } = {}): CreatedCertificate {
    const now = options.now ?? new Date();
    const dnsNames = [...new Set(['localhost', hostname()])].filter(isUsableDnsName);
    const addresses = [...new Set(['127.0.0.1', ...lanAddresses()])];
    // The authority may only vouch for local addresses, so a public one is left out of what it signs.
    const ipAddresses = options.authority ? addresses.filter(isLocalAddress) : addresses;
    const dir = join(dirname(this.filePath), 'tls');
    mkdirSync(dir, { recursive: true });
    const issuer = options.authority ? this.authorityKeys(dir, dnsNames, now) : undefined;
    const made = createSelfSignedCertificate({
      dnsNames,
      ipAddresses,
      commonName: 'Dev Dashboard',
      days: CERTIFICATE_DAYS,
      now,
      issuer,
    });
    const certFile = join(dir, 'cert.pem');
    const keyFile = join(dir, 'key.pem');
    writePrivateFile(certFile, made.certPem);
    writePrivateFile(keyFile, made.keyPem);
    validateTls({ certFile, keyFile });
    return { certFile, keyFile, names: [...dnsNames, ...ipAddresses], expiresAt: made.notAfter.getTime() };
  }

  /** The saved authority, or a new one when there is none, it expires too soon, or this PC was renamed. */
  private authorityKeys(dir: string, dnsNames: string[], now: Date): { certPem: string; keyPem: string } {
    const certFile = join(dir, 'ca.pem');
    const keyFile = join(dir, 'ca-key.pem');
    const commonName = `Dev Dashboard CA (${dnsNames[dnsNames.length - 1]})`;
    try {
      const certPem = readFileSync(certFile, 'utf8');
      const saved = new X509Certificate(certPem);
      const lastsLongEnough = Date.parse(saved.validTo) > now.getTime() + CERTIFICATE_DAYS * 86_400_000;
      if (lastsLongEnough && saved.subject === `CN=${commonName}`) return { certPem, keyPem: readFileSync(keyFile, 'utf8') };
    } catch {
      // none yet, or unreadable
    }
    const made = createCertificateAuthority({ commonName, dnsNames: [...dnsNames, 'local'], days: AUTHORITY_DAYS, now });
    writePrivateFile(certFile, made.certPem);
    writePrivateFile(keyFile, made.keyPem);
    return made;
  }

  /** The authority's certificate, which devices install to trust this PC. Its key is never handed out. */
  authorityCertificate(): string | undefined {
    try {
      return readFileSync(join(dirname(this.filePath), 'tls', 'ca.pem'), 'utf8');
    } catch {
      return undefined;
    }
  }

  private authorityView(): AccessView['authority'] {
    const pem = this.authorityCertificate();
    if (!pem) return undefined;
    try {
      const certificate = new X509Certificate(pem);
      return { fingerprint: certificate.fingerprint256, expiresAt: Date.parse(certificate.validTo) };
    } catch {
      return undefined;
    }
  }

  describe(): AccessView {
    const pending = resolveAccess(this.settings(), this.env);
    return {
      settings: this.settings(),
      running: this.running,
      pending,
      restartRequired: !sameAccess(this.running, pending),
      authority: this.authorityView(),
    };
  }

  /** Applies a change from the request body. Throws with a readable message when it is not valid. */
  update(body: Record<string, unknown>): AccessView {
    const current = this.settings();
    const next: AccessSettings = { lan: current.lan, tls: { ...current.tls } };

    if ('lan' in body) {
      if (typeof body.lan !== 'boolean') throw new Error('lan must be true or false');
      next.lan = body.lan;
    }
    if ('tls' in body) {
      const tls = body.tls;
      if (!tls || typeof tls !== 'object' || Array.isArray(tls)) throw new Error('tls must be an object');
      const t = tls as Record<string, unknown>;
      if ('enabled' in t) {
        if (typeof t.enabled !== 'boolean') throw new Error('tls.enabled must be true or false');
        next.tls.enabled = t.enabled;
      }
      for (const key of ['certFile', 'keyFile'] as const) {
        if (!(key in t)) continue;
        const value = t[key];
        if (value !== null && typeof value !== 'string') throw new Error(`tls.${key} must be a path or null`);
        next.tls[key] = value?.trim() ? resolve(value.trim()) : undefined;
      }
    }

    // Checked even when environment variables set HTTPS for this run: the saved files take over when they are removed.
    if (next.tls.enabled) validateTls(next.tls);
    mkdirSync(dirname(this.filePath), { recursive: true });
    writePrivateFile(this.filePath, `${JSON.stringify(next, null, 2)}\n`);
    return this.describe();
  }
}

function sameAccess(a: EffectiveAccess, b: EffectiveAccess): boolean {
  return a.host === b.host && a.protocol === b.protocol && a.tls?.certFile === b.tls?.certFile && a.tls?.keyFile === b.tls?.keyFile;
}
