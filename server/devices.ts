import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createFileReader } from './fileCache.ts';
import { writePrivateFile } from './security.ts';
import type { DeviceSettings, PairingChallenge, TrustedDeviceInfo } from './types.ts';

/**
 * A paired device has two secrets, so that the one a browser sends by itself is worth little:
 * - the dashboard token controls the dashboard (start servers, run scripts). The page keeps it in its own
 *   storage and sends it as `Authorization: Bearer`, so no other server on this PC's address ever sees it;
 * - the tool token, in this cookie, only lets the device through `allowDevice` in a tool. Cookies ignore ports,
 *   so the browser sends it to every server on the address, and a server that logs it gains no control of the
 *   dashboard.
 */
export const TOOL_COOKIE_NAME = 'web_dev_dashboard_tool';
const PAIRING_TTL_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Lifetime given to new devices until the owner changes it. */
export const DEFAULT_LIFETIME_DAYS = 30;
export const MAX_LIFETIME_DAYS = 3650;
export const MAX_DEVICE_NAME_LENGTH = 60;
/** Cookie lifetime for devices that never expire. The server still checks the token on each request. */
const INDEFINITE_COOKIE_SECONDS = 365 * 24 * 60 * 60;

interface StoredDevice extends Omit<TrustedDeviceInfo, 'expired'> {
  /** Hash of the dashboard token. */
  tokenHash: string;
  /** Hash of the tool token. A device without one cannot pass `allowDevice`. */
  toolTokenHash?: string;
}

interface StoredDevicesFile {
  version: 1;
  settings?: { defaultLifetimeDays?: number | null };
  devices: StoredDevice[];
}

export function defaultDevicesPath(): string {
  if (process.env.DASHBOARD_DEVICES) {
    return resolve(process.env.DASHBOARD_DEVICES);
  }
  return join(homedir(), '.web-dev-dashboard', 'devices.json');
}

/**
 * The tool cookie's name for a device list. Browsers keep one cookie per name for an address, whatever the port,
 * so a second dashboard with its own list (`pnpm dev`, through `DASHBOARD_DEVICES`) needs its own name, or pairing
 * with it would lock the device out of the first one's tools.
 */
function toolCookieName(devicesPath: string): string {
  const normal = (path: string) => resolve(path).replace(/\\/g, '/').toLowerCase();
  const chosen = process.env.DASHBOARD_DEVICES;
  const usual = join(homedir(), '.web-dev-dashboard', 'devices.json');
  if (!chosen || normal(chosen) !== normal(devicesPath) || normal(devicesPath) === normal(usual)) return TOOL_COOKIE_NAME;
  return `${TOOL_COOKIE_NAME}_${hashToken(normal(devicesPath)).slice(0, 8)}`;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function isLocalAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  );
}

const LOCAL_HOST_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * True when a Host header names this machine. A page on another domain that resolves to 127.0.0.1
 * (DNS rebinding) sends its own domain here, so the local socket alone is not enough to trust it.
 */
export function isLocalHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  return LOCAL_HOST_NAMES.has(host.replace(/:\d+$/, '').toLowerCase());
}

/** A socket or Host address as a bare lower-case IP: no brackets, and IPv4 not written as IPv6. */
function bareAddress(address: string): string {
  return address.replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '').toLowerCase();
}

/**
 * True when this PC opened the connection to one of its own network addresses, and the Host header is that
 * address. Only then are the two ends of the connection the same. A name is not accepted in the header, since
 * another site can make its name resolve here (DNS rebinding).
 */
function isOwnAddressRequest(
  remoteAddress: string | undefined,
  host: string | undefined,
  localAddress: string | undefined,
): boolean {
  if (!remoteAddress || !localAddress || !host) return false;
  const own = bareAddress(localAddress);
  return bareAddress(remoteAddress) === own && bareAddress(host.replace(/:\d+$/, '')) === own;
}

/**
 * A request is local only when it comes from this machine and is addressed to it: through loopback by a local
 * name, or through a network address of this machine by that address.
 */
export function isLocalRequest(
  remoteAddress: string | undefined,
  host: string | undefined,
  localAddress: string | undefined,
): boolean {
  return (isLocalAddress(remoteAddress) && isLocalHostHeader(host))
    || isOwnAddressRequest(remoteAddress, host, localAddress);
}

/** The IPv4 addresses of this PC that other devices on the network can reach. */
export function lanAddresses(): string[] {
  const addresses: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    if (!entries) continue;
    for (const net of entries) {
      if (net.family === 'IPv4' && !net.internal) addresses.push(net.address);
    }
  }
  return addresses;
}

export function getLanUrls(port: number, protocol: 'http' | 'https' = 'http'): string[] {
  return lanAddresses().map((address) => `${protocol}://${address}:${port}`);
}

export function parseCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function extractBearerToken(authHeader: string | undefined): string | undefined {
  if (!authHeader) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return m?.[1]?.trim() || undefined;
}

/**
 * Checks a lifetime from a request or a file: null (never expires) or a whole number of days.
 * Throws with the accepted range when it is anything else.
 */
export function validateLifetimeDays(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_LIFETIME_DAYS) {
    return value;
  }
  throw new Error(
    `Lifetime must be null (never expires) or a whole number of days from 1 to ${MAX_LIFETIME_DAYS}`,
  );
}

/** The expiry time for a lifetime that starts now; null when the lifetime is unlimited. */
export function expiryFor(lifetimeDays: number | null, now: number): number | null {
  return lifetimeDays === null ? null : now + lifetimeDays * DAY_MS;
}

export function isExpired(expiresAt: number | null, now: number): boolean {
  return expiresAt !== null && now >= expiresAt;
}

/** Max-Age for the device cookie: until the device's expiry, or a year when it never expires. */
export function cookieMaxAgeSeconds(expiresAt: number | null, now = Date.now()): number {
  if (expiresAt === null) return INDEFINITE_COOKIE_SECONDS;
  return Math.max(60, Math.ceil((expiresAt - now) / 1000));
}

function normalizeName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim().slice(0, MAX_DEVICE_NAME_LENGTH) : '';
  if (!name) throw new Error('Device name is required');
  return name;
}

function normalizeCode(input: string): string {
  return input.replace(/[\s-]+/g, '').trim();
}

interface FileContents {
  devices: StoredDevice[];
  defaultLifetimeDays: number | null;
}

/** A readable name for a browser, such as "Firefox on Android", for a device that did not give one. */
export function describeUserAgent(userAgent: string | undefined): string | undefined {
  if (!userAgent) return undefined;
  // Order matters: most browsers also name the ones they are built on.
  const browsers: [RegExp, string][] = [
    [/\b(Edg|EdgA|EdgiOS|Edge)\//, 'Edge'],
    [/\b(OPR|OPT)\//, 'Opera'],
    [/SamsungBrowser\//, 'Samsung Internet'],
    [/\b(Firefox|FxiOS)\//, 'Firefox'],
    [/\b(Chrome|CriOS)\//, 'Chrome'],
    [/Version\/[\d.]+.*Safari\//, 'Safari'],
  ];
  const systems: [RegExp, string][] = [
    [/Android/, 'Android'],
    [/iPhone/, 'iPhone'],
    [/iPad/, 'iPad'],
    [/Windows/, 'Windows'],
    [/Mac OS X|Macintosh/, 'macOS'],
    [/CrOS/, 'ChromeOS'],
    [/Linux/, 'Linux'],
  ];
  const browser = browsers.find(([pattern]) => pattern.test(userAgent))?.[1];
  const system = systems.find(([pattern]) => pattern.test(userAgent))?.[1];
  return browser && system ? `${browser} on ${system}` : (browser ?? system);
}

export class DeviceStore {
  readonly filePath: string;
  readonly cookieName: string;
  private challenges = new Map<string, PairingChallenge>();

  /** Parsed once per change of the file: a paired device's every request is checked against it. */
  private readonly readStored = createFileReader((content) => JSON.parse(content) as Partial<StoredDevicesFile>);

  constructor(filePath = defaultDevicesPath()) {
    this.filePath = filePath;
    this.cookieName = toolCookieName(filePath);
  }

  private readFile(): FileContents {
    const fallback: FileContents = { devices: [], defaultLifetimeDays: DEFAULT_LIFETIME_DAYS };
    try {
      const parsed = this.readStored(this.filePath);
      if (!parsed) return fallback;
      const devices = Array.isArray(parsed.devices)
        ? parsed.devices
            .filter(
              (d): d is StoredDevice =>
                Boolean(d && typeof d.id === 'string' && typeof d.tokenHash === 'string'),
            )
            // Devices paired before lifetimes existed have no expiry: they stay trusted.
            .map((d) => ({ ...d, expiresAt: typeof d.expiresAt === 'number' ? d.expiresAt : null }))
        : [];
      const stored = parsed.settings?.defaultLifetimeDays;
      let defaultLifetimeDays: number | null = DEFAULT_LIFETIME_DAYS;
      if (stored === null) defaultLifetimeDays = null;
      else if (stored !== undefined) {
        try {
          defaultLifetimeDays = validateLifetimeDays(stored);
        } catch {
          // keep the default for an invalid value
        }
      }
      return { devices, defaultLifetimeDays };
    } catch {
      return fallback;
    }
  }

  private writeFile(contents: FileContents): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const payload: StoredDevicesFile = {
      version: 1,
      settings: { defaultLifetimeDays: contents.defaultLifetimeDays },
      devices: contents.devices,
    };
    writePrivateFile(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  private toInfo(stored: StoredDevice, now: number): TrustedDeviceInfo {
    const { tokenHash: _h, toolTokenHash: _t, ...pub } = stored;
    return { ...pub, expired: isExpired(pub.expiresAt, now) };
  }

  list(now = Date.now()): TrustedDeviceInfo[] {
    return this.readFile().devices.map((d) => this.toInfo(d, now));
  }

  defaultLifetimeDays(): number | null {
    return this.readFile().defaultLifetimeDays;
  }

  /** Lifetime for devices paired from now on. Existing devices keep their own expiry. */
  setDefaultLifetimeDays(lifetimeDays: unknown): DeviceSettings {
    const days = validateLifetimeDays(lifetimeDays);
    const contents = this.readFile();
    this.writeFile({ ...contents, defaultLifetimeDays: days });
    return { defaultLifetimeDays: days };
  }

  /** Changes one device's lifetime, counted from now. Null makes it never expire. */
  setLifetime(deviceId: string, lifetimeDays: unknown, now = Date.now()): TrustedDeviceInfo {
    const days = validateLifetimeDays(lifetimeDays);
    const contents = this.readFile();
    const device = contents.devices.find((d) => d.id === deviceId);
    if (!device) throw new Error(`Device not found: ${deviceId}`);
    device.expiresAt = expiryFor(days, now);
    this.writeFile(contents);
    return this.toInfo(device, now);
  }

  rename(deviceId: string, name: unknown): TrustedDeviceInfo {
    const cleaned = normalizeName(name);
    const contents = this.readFile();
    const device = contents.devices.find((d) => d.id === deviceId);
    if (!device) throw new Error(`Device not found: ${deviceId}`);
    device.name = cleaned;
    this.writeFile(contents);
    return this.toInfo(device, Date.now());
  }

  private pruneChallenges(now = Date.now()): void {
    for (const [key, ch] of this.challenges.entries()) {
      if (ch.expiresAt <= now) this.challenges.delete(key);
    }
  }

  createPairingChallenge(label?: string, now = Date.now()): PairingChallenge {
    this.pruneChallenges(now);
    const code = String(randomInt(100_000, 1_000_000));
    const token = randomBytes(18).toString('base64url');
    const challenge: PairingChallenge = {
      code,
      token,
      label: label?.trim().slice(0, MAX_DEVICE_NAME_LENGTH) || undefined,
      expiresAt: now + PAIRING_TTL_MS,
    };
    this.challenges.set(token, challenge);
    return challenge;
  }

  listActiveChallenges(now = Date.now()): PairingChallenge[] {
    this.pruneChallenges(now);
    return [...this.challenges.values()];
  }

  /**
   * Redeems a one-time pairing code or direct pairing token and registers a trusted device, which
   * expires after the default lifetime. Returns the new device and its two raw secrets (sent once): the dashboard
   * token (`rawToken`) and the tool token.
   */
  redeemPairing(
    input: { code?: string; token?: string; name?: string; userAgent?: string },
    now = Date.now(),
  ): { device: TrustedDeviceInfo; rawToken: string; toolToken: string } {
    this.pruneChallenges(now);

    let matchedKey: string | undefined;
    let matched: PairingChallenge | undefined;

    if (input.token?.trim()) {
      const ch = this.challenges.get(input.token.trim());
      if (ch) {
        matchedKey = ch.token;
        matched = ch;
      }
    } else if (input.code?.trim()) {
      const target = normalizeCode(input.code);
      for (const [key, ch] of this.challenges.entries()) {
        if (ch.code === target) {
          matchedKey = key;
          matched = ch;
          break;
        }
      }
    }

    if (!matched || !matchedKey) {
      throw new Error('Invalid or expired pairing code');
    }

    // One-time use: remove immediately upon redemption.
    this.challenges.delete(matchedKey);

    const contents = this.readFile();
    const rawToken = randomBytes(32).toString('base64url');
    const toolToken = randomBytes(32).toString('base64url');
    const stored: StoredDevice = {
      id: randomBytes(8).toString('hex'),
      // The name comes from the device being paired, so it gets the same limit as a rename.
      name: input.name?.trim().slice(0, MAX_DEVICE_NAME_LENGTH) || matched.label || describeUserAgent(input.userAgent) || 'Trusted Device',
      createdAt: now,
      lastSeenAt: now,
      userAgent: input.userAgent?.slice(0, 160),
      expiresAt: expiryFor(contents.defaultLifetimeDays, now),
      tokenHash: hashToken(rawToken),
      toolTokenHash: hashToken(toolToken),
    };

    contents.devices.push(stored);
    this.writeFile(contents);

    return { device: this.toInfo(stored, now), rawToken, toolToken };
  }

  /** The device that owns this dashboard token, if it is trusted now. Expired and revoked tokens are rejected. */
  verifyToken(rawToken: string, now = Date.now()): TrustedDeviceInfo | undefined {
    return this.verify(rawToken, 'tokenHash', now);
  }

  /** The device that owns this tool token, if it is trusted now. The dashboard token does not match here. */
  verifyToolToken(rawToken: string, now = Date.now()): TrustedDeviceInfo | undefined {
    return this.verify(rawToken, 'toolTokenHash', now);
  }

  private verify(rawToken: string, field: 'tokenHash' | 'toolTokenHash', now: number): TrustedDeviceInfo | undefined {
    if (!rawToken) return undefined;
    const candidateBuf = Buffer.from(hashToken(rawToken), 'hex');
    const contents = this.readFile();

    for (const dev of contents.devices) {
      const hash = dev[field];
      if (!hash) continue;
      const storedBuf = Buffer.from(hash, 'hex');
      if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
        if (isExpired(dev.expiresAt, now)) return undefined;
        // Throttle disk writes for lastSeenAt to at most once per minute.
        if (now - dev.lastSeenAt > 60_000) {
          dev.lastSeenAt = now;
          this.writeFile(contents);
        }
        return this.toInfo(dev, now);
      }
    }
    return undefined;
  }

  /** Replaces a device's tool token, for a browser that lost the cookie that held it. */
  newToolToken(deviceId: string): string {
    const contents = this.readFile();
    const device = contents.devices.find((d) => d.id === deviceId);
    if (!device) throw new Error(`Device not found: ${deviceId}`);
    const toolToken = randomBytes(32).toString('base64url');
    device.toolTokenHash = hashToken(toolToken);
    this.writeFile(contents);
    return toolToken;
  }

  /** True while the device is listed and has not expired. */
  isTrusted(deviceId: string, now = Date.now()): boolean {
    return this.readFile().devices.some((d) => d.id === deviceId && !isExpired(d.expiresAt, now));
  }

  revoke(deviceId: string): void {
    const contents = this.readFile();
    const next = contents.devices.filter((d) => d.id !== deviceId);
    if (next.length === contents.devices.length) {
      throw new Error(`Device not found: ${deviceId}`);
    }
    this.writeFile({ ...contents, devices: next });
  }
}
