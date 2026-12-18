import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DEVICE_COOKIE_NAME,
  DeviceStore,
  extractBearerToken,
  getLanUrls,
  isLocalAddress,
  parseCookie,
} from './devices.ts';
import type { ConsoleManager } from './processManager.ts';
import type { CustomServiceDef, NetworkInfo, TrustedDeviceInfo } from './types.ts';

export interface ConsoleApiOptions {
  devices?: DeviceStore;
  port?: number;
  onRestart?: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
  /** For testing: override client address detection. */
  getRemoteAddress?: (req: IncomingMessage) => string | undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
      if (raw.length > 512_000) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function resolvePort(req: IncomingMessage, configuredPort?: number): number {
  if (configuredPort) return configuredPort;
  const hostHeader = req.headers.host;
  if (hostHeader) {
    const m = /:(\d+)$/.exec(hostHeader);
    if (m) return Number(m[1]);
  }
  return Number(process.env.CONSOLE_PORT || process.env.PORT) || 5190;
}

/**
 * Pure Node HTTP handler for `/console-api/*`.
 * Shared between Vite dev middleware and the detached standalone server.
 */
export function createConsoleApiHandler(manager: ConsoleManager, options: ConsoleApiOptions = {}) {
  const devices = options.devices ?? new DeviceStore();

  function authenticate(req: IncomingMessage): {
    ok: boolean;
    isLocal: boolean;
    device?: TrustedDeviceInfo;
  } {
    const remoteAddr = options.getRemoteAddress
      ? options.getRemoteAddress(req)
      : req.socket.remoteAddress;
    if (isLocalAddress(remoteAddr)) {
      return { ok: true, isLocal: true };
    }
    const token =
      parseCookie(req.headers.cookie, DEVICE_COOKIE_NAME) ||
      extractBearerToken(req.headers.authorization);
    if (!token) return { ok: false, isLocal: false };
    const device = devices.verifyToken(token);
    if (!device) return { ok: false, isLocal: false };
    return { ok: true, isLocal: false, device };
  }

  function buildNetworkInfo(
    req: IncomingMessage,
    auth: { isLocal: boolean; device?: TrustedDeviceInfo },
  ): NetworkInfo {
    const port = resolvePort(req, options.port);
    return {
      port,
      lanUrls: getLanUrls(port),
      isLocalClient: auth.isLocal,
      currentDeviceId: auth.device?.id,
    };
  }

  return async function handleConsoleApi(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const rawUrl = req.url ?? '/';
    if (!rawUrl.startsWith('/console-api')) return false;

    const url = new URL(rawUrl, 'http://127.0.0.1');
    const path = url.pathname.replace(/^\/console-api/, '') || '/';
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      const auth = authenticate(req);

      // GET /console-api/auth/status (always accessible so untrusted phones can show pairing UI)
      if (method === 'GET' && path === '/auth/status') {
        sendJson(res, 200, {
          authenticated: auth.ok,
          isLocal: auth.isLocal,
          device: auth.device,
        });
        return true;
      }

      // POST /console-api/devices/pair (redeem one-time pairing code or direct token)
      if (method === 'POST' && path === '/devices/pair') {
        const body = await readBody(req);
        const { device, rawToken } = devices.redeemPairing({
          code: typeof body.code === 'string' ? body.code : undefined,
          token: typeof body.token === 'string' ? body.token : undefined,
          name: typeof body.name === 'string' ? body.name : undefined,
          userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
        });
        const maxAge = 365 * 24 * 60 * 60;
        res.setHeader(
          'Set-Cookie',
          `${DEVICE_COOKIE_NAME}=${encodeURIComponent(rawToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`,
        );
        sendJson(res, 200, { ok: true, device });
        return true;
      }

      // Gate all remaining endpoints for non-localhost clients.
      if (!auth.ok) {
        sendJson(res, 401, { error: 'untrusted_device', pairingRequired: true });
        return true;
      }

      const snapshotWithNet = () => ({
        ...manager.getSnapshot(),
        network: buildNetworkInfo(req, auth),
      });

      // GET /console-api/state
      if (method === 'GET' && path === '/state') {
        sendJson(res, 200, snapshotWithNet());
        return true;
      }

      // GET /console-api/events (SSE live stream)
      if (method === 'GET' && path === '/events') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();

        const writeEvent = (payload: unknown) => {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        writeEvent({ type: 'state', state: snapshotWithNet() });

        const unsubscribe = manager.subscribe((ev) => {
          if (ev.type === 'state') {
            writeEvent({
              type: 'state',
              state: { ...ev.state, network: buildNetworkInfo(req, auth) },
            });
          } else {
            writeEvent(ev);
          }
        });
        const heartbeat = setInterval(() => {
          res.write(': ping\n\n');
        }, 20_000);
        heartbeat.unref();

        req.on('close', () => {
          clearInterval(heartbeat);
          unsubscribe();
        });
        return true;
      }

      // POST /console-api/console/restart
      if (method === 'POST' && path === '/console/restart') {
        if (!options.onRestart) {
          sendJson(res, 501, { error: 'Restart is not supported in this server mode' });
          return true;
        }
        sendJson(res, 200, { restarting: true });
        setTimeout(() => {
          void Promise.resolve(options.onRestart?.()).catch(() => {
            // ignore restart errors after response has flushed
          });
        }, 150).unref();
        return true;
      }

      // POST /console-api/console/stop
      if (method === 'POST' && path === '/console/stop') {
        if (!options.onStop) {
          sendJson(res, 501, { error: 'Stop is not supported in this server mode' });
          return true;
        }
        sendJson(res, 200, { stopping: true });
        setTimeout(() => {
          void Promise.resolve(options.onStop?.()).catch(() => {
            // ignore stop errors after response has flushed
          });
        }, 150).unref();
        return true;
      }

      // GET /console-api/devices
      if (method === 'GET' && path === '/devices') {
        sendJson(res, 200, {
          devices: devices.list(),
          challenges: devices.listActiveChallenges(),
          network: buildNetworkInfo(req, auth),
        });
        return true;
      }

      // POST /console-api/devices/challenge
      if (method === 'POST' && path === '/devices/challenge') {
        const body = await readBody(req);
        const label = typeof body.label === 'string' ? body.label : undefined;
        const challenge = devices.createPairingChallenge(label);
        sendJson(res, 201, {
          challenge,
          network: buildNetworkInfo(req, auth),
        });
        return true;
      }

      // DELETE /console-api/devices/:id
      const devMatch = /^\/devices\/([^/]+)$/.exec(path);
      if (method === 'DELETE' && devMatch) {
        const deviceId = decodeURIComponent(devMatch[1]);
        devices.revoke(deviceId);
        sendJson(res, 200, { devices: devices.list() });
        return true;
      }

      // POST /console-api/health/refresh
      if (method === 'POST' && path === '/health/refresh') {
        await manager.refreshHealth();
        sendJson(res, 200, snapshotWithNet());
        return true;
      }

      // POST /console-api/environments
      if (method === 'POST' && path === '/environments') {
        const body = await readBody(req);
        if (typeof body.path !== 'string' || !body.path.trim()) {
          sendJson(res, 400, { error: 'path is required' });
          return true;
        }
        const record = manager.store.add({
          name: typeof body.name === 'string' ? body.name : undefined,
          path: body.path,
          customServices: Array.isArray(body.customServices)
            ? (body.customServices as CustomServiceDef[])
            : undefined,
        });
        await manager.refreshHealth();
        sendJson(res, 201, { environment: record, state: snapshotWithNet() });
        return true;
      }

      // PATCH / DELETE /console-api/environments/:id
      const envMatch = /^\/environments\/([^/]+)$/.exec(path);
      if (envMatch) {
        const envId = decodeURIComponent(envMatch[1]);
        if (method === 'PATCH') {
          const body = await readBody(req);
          const record = manager.store.update(envId, {
            name: typeof body.name === 'string' ? body.name : undefined,
            path: typeof body.path === 'string' ? body.path : undefined,
            customServices: Array.isArray(body.customServices)
              ? (body.customServices as CustomServiceDef[])
              : undefined,
          });
          await manager.refreshHealth();
          sendJson(res, 200, { environment: record, state: snapshotWithNet() });
          return true;
        }
        if (method === 'DELETE') {
          manager.store.remove(envId);
          sendJson(res, 200, { state: snapshotWithNet() });
          return true;
        }
      }

      // POST /console-api/services/:envId/:serviceId/(start|stop|restart)
      const svcMatch = /^\/services\/([^/]+)\/([^/]+)\/(start|stop|restart)$/.exec(path);
      if (method === 'POST' && svcMatch) {
        const envId = decodeURIComponent(svcMatch[1]);
        const serviceId = decodeURIComponent(svcMatch[2]);
        const action = svcMatch[3];
        const status =
          action === 'start'
            ? await manager.startService(envId, serviceId)
            : action === 'stop'
              ? await manager.stopService(envId, serviceId)
              : await manager.restartService(envId, serviceId);
        sendJson(res, 200, { status, state: snapshotWithNet() });
        return true;
      }

      // POST /console-api/scripts/:envId/:scriptName/(run|stop)
      const scriptMatch = /^\/scripts\/([^/]+)\/([^/]+)\/(run|stop)$/.exec(path);
      if (method === 'POST' && scriptMatch) {
        const envId = decodeURIComponent(scriptMatch[1]);
        const scriptName = decodeURIComponent(scriptMatch[2]);
        const action = scriptMatch[3];
        if (action === 'run') {
          const body = await readBody(req);
          const args = typeof body.args === 'string' ? body.args : undefined;
          const runState = await manager.runScript(envId, scriptName, args);
          sendJson(res, 200, { runState, state: snapshotWithNet() });
          return true;
        }
        const runState = await manager.stopScript(envId, scriptName);
        sendJson(res, 200, { runState, state: snapshotWithNet() });
        return true;
      }

      // GET / DELETE /console-api/logs/:key
      const logMatch = /^\/logs\/(.+)$/.exec(path);
      if (logMatch) {
        const key = decodeURIComponent(logMatch[1]);
        if (method === 'GET') {
          sendJson(res, 200, { key, entries: manager.getLogs(key) });
          return true;
        }
        if (method === 'DELETE') {
          manager.clearLogs(key);
          sendJson(res, 200, { key, entries: [] });
          return true;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${path}` });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: message });
      return true;
    }
  };
}
