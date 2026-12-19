import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { PairingChallenge, TrustedDeviceInfo } from './types.ts';

export const DEVICE_COOKIE_NAME = 'f_light_console_device';
const PAIRING_TTL_MS = 5 * 60 * 1000;

interface StoredDevice extends TrustedDeviceInfo {
  tokenHash: string;
}

interface StoredDevicesFile {
  version: 1;
  devices: StoredDevice[];
}

export function defaultDevicesPath(): string {
  if (process.env.F_LIGHT_CONSOLE_DEVICES) {
    return resolve(process.env.F_LIGHT_CONSOLE_DEVICES);
  }
  return join(homedir(), '.f-light-console', 'devices.json');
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

export function getLanUrls(port: number): string[] {
  const nets = networkInterfaces();
  const urls: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const net of entries) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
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

function normalizeCode(input: string): string {
  return input.replace(/[\s-]+/g, '').trim();
}

export class DeviceStore {
  readonly filePath: string;
  private challenges = new Map<string, PairingChallenge>();

  constructor(filePath = defaultDevicesPath()) {
    this.filePath = filePath;
  }

  private readAll(): StoredDevice[] {
    try {
      if (!existsSync(this.filePath)) return [];
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<StoredDevicesFile>;
      if (!Array.isArray(parsed.devices)) return [];
      return parsed.devices.filter(
        (d): d is StoredDevice =>
          Boolean(d && typeof d.id === 'string' && typeof d.tokenHash === 'string'),
      );
    } catch {
      return [];
    }
  }

  private writeAll(devices: StoredDevice[]): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const payload: StoredDevicesFile = { version: 1, devices };
    writeFileSync(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }

  list(): TrustedDeviceInfo[] {
    return this.readAll().map(({ tokenHash: _h, ...pub }) => pub);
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
      label: label?.trim() || undefined,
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
   * Redeems a one-time pairing code or direct pairing token and registers a trusted device.
   * Returns the newly created device info and the raw secret token (set as HttpOnly cookie).
   */
  redeemPairing(
    input: { code?: string; token?: string; name?: string; userAgent?: string },
    now = Date.now(),
  ): { device: TrustedDeviceInfo; rawToken: string } {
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

    const rawToken = randomBytes(32).toString('base64url');
    const device: StoredDevice = {
      id: randomBytes(8).toString('hex'),
      name: input.name?.trim() || matched.label || 'Trusted Device',
      createdAt: now,
      lastSeenAt: now,
      userAgent: input.userAgent?.slice(0, 160),
      tokenHash: hashToken(rawToken),
    };

    const all = this.readAll();
    all.push(device);
    this.writeAll(all);

    const { tokenHash: _h, ...pub } = device;
    return { device: pub, rawToken };
  }

  verifyToken(rawToken: string, now = Date.now()): TrustedDeviceInfo | undefined {
    if (!rawToken) return undefined;
    const candidateBuf = Buffer.from(hashToken(rawToken), 'hex');
    const all = this.readAll();

    for (const dev of all) {
      const storedBuf = Buffer.from(dev.tokenHash, 'hex');
      if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
        // Throttle disk writes for lastSeenAt to at most once per minute.
        if (now - dev.lastSeenAt > 60_000) {
          dev.lastSeenAt = now;
          this.writeAll(all);
        }
        const { tokenHash: _h, ...pub } = dev;
        return pub;
      }
    }
    return undefined;
  }

  revoke(deviceId: string): void {
    const all = this.readAll();
    const next = all.filter((d) => d.id !== deviceId);
    if (next.length === all.length) {
      throw new Error(`Device not found: ${deviceId}`);
    }
    this.writeAll(next);
  }
}
