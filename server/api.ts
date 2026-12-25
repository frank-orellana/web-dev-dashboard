import type { IncomingMessage, ServerResponse } from 'node:http';
import { type AccessController, resolveAccess } from './access.ts';
import { PairingLimiter } from './pairingLimit.ts';
import { refuseCrossSite, refuseForeignHost } from './requestGuard.ts';
import { setBaseHeaders } from './security.ts';
import {
  cookieMaxAgeSeconds,
  parseCookie,
  DeviceStore,
  extractBearerToken,
  getLanUrls,
  isLocalRequest,
  validateLifetimeDays,
} from './devices.ts';
import type { LogEntry } from './types.ts';
import type { DashboardManager } from './processManager.ts';
import type { CustomServiceDef, EffectiveAccess, NetworkInfo, TrustedDeviceInfo } from './types.ts';

export interface DashboardApiOptions {
  devices?: DeviceStore;
  port?: number;
  onRestart?: () => Promise<void> | void;
  /** Why the last restart did not happen, if it did not. */
  restartError?: () => string | undefined;
  onStop?: () => Promise<void> | void;
  /** For testing: override client address detection. */
  getRemoteAddress?: (req: IncomingMessage) => string | undefined;
  /** Network access settings. Without it, the dashboard behaves as if LAN access were on and plain HTTP. */
  access?: AccessController;
}

/** The access a dashboard without settings runs with: every interface, plain HTTP. */
const UNSET_ACCESS: EffectiveAccess = resolveAccess({ lan: true, tls: { enabled: false } }, {});

/**
 * Actions that decide what the dashboard trusts or runs: pairing and device management, registered
 * folders and their custom commands, and the dashboard process itself. A paired device can use the
 * dashboard (services, scripts, logs) but cannot grant access, change it, or add commands.
 */
function isHostOnlyRoute(method: string, path: string): boolean {
  if (method === 'POST' && path === '/devices/challenge') return true;
  if (method === 'PATCH' && path === '/devices/settings') return true;
  if ((method === 'PATCH' || method === 'DELETE') && /^\/devices\/[^/]+$/.test(path)) return true;
  if (method === 'POST' && path === '/environments') return true;
  if ((method === 'PATCH' || method === 'DELETE') && /^\/environments\/[^/]+$/.test(path)) return true;
  if (method === 'POST' && (path === '/dashboard/restart' || path === '/dashboard/stop')) return true;
  if (path === '/access' || path === '/access/certificate') return true;
  return false;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

const MAX_BODY_BYTES = 512_000;
/** New log lines are sent to a stream that asked for one log at most this often. */
const LOG_BATCH_MS = 100;
/** How often a busy event stream checks that its device is still trusted (revoked elsewhere, or expired). */
const STREAM_RECHECK_MS = 1000;

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let done = false;
    const fail = (err: Error) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        fail(new Error('Body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (done) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        done = true;
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail(new Error('JSON body must be an object'));
          return;
        }
        done = true;
        resolve(parsed as Record<string, unknown>);
      } catch {
        fail(new Error('Invalid JSON body'));
      }
    });
    req.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}

function resolvePort(req: IncomingMessage, configuredPort?: number): number {
  if (configuredPort) return configuredPort;
  const hostHeader = req.headers.host;
  if (hostHeader) {
    const m = /:(\d+)$/.exec(hostHeader);
    if (m) return Number(m[1]);
  }
  return Number(process.env.DASHBOARD_PORT || process.env.PORT) || 5190;
}

/**
 * Pure Node HTTP handler for `/dashboard-api/*`.
 * Shared between Vite dev middleware and the detached standalone server.
 */
export function createDashboardApiHandler(manager: DashboardManager, options: DashboardApiOptions = {}) {
  const devices = options.devices ?? new DeviceStore();
  const pairingLimit = new PairingLimiter();
  const startedAt = Date.now();
  /** Open event streams of paired devices, so revoking a device can end them at once. */
  const deviceStreams = new Set<{ deviceId: string | undefined; close: () => void }>();

  function revokeDevice(deviceId: string): void {
    devices.revoke(deviceId);
    for (const stream of [...deviceStreams]) {
      if (stream.deviceId === deviceId) stream.close();
    }
  }

  function remoteAddressOf(req: IncomingMessage): string {
    const address = options.getRemoteAddress ? options.getRemoteAddress(req) : req.socket.remoteAddress;
    return address ?? 'unknown';
  }

  function authenticate(req: IncomingMessage): {
    ok: boolean;
    isLocal: boolean;
    device?: TrustedDeviceInfo;
  } {
    const remoteAddr = remoteAddressOf(req);
    if (isLocalRequest(remoteAddr, req.headers.host, req.socket.localAddress)) {
      return { ok: true, isLocal: true };
    }
    // Only the Authorization header: a cookie would reach every server on this address, and so would a token in it.
    const token = extractBearerToken(req.headers.authorization);
    if (!token) return { ok: false, isLocal: false };
    const device = devices.verifyToken(token);
    if (!device) return { ok: false, isLocal: false };
    return { ok: true, isLocal: false, device };
  }

  // The cookie holds the tool token, not the dashboard token. It lasts as long as the device is trusted; the
  // server checks expiry on every request too. Never Secure, also with HTTPS on: the tools that use the guard are
  // often served over plain HTTP, and a browser would keep a Secure cookie from them. It opens those tools only,
  // not the dashboard.
  function setToolCookie(res: ServerResponse, toolToken: string, expiresAt: number | null): void {
    res.setHeader(
      'Set-Cookie',
      `${devices.cookieName}=${encodeURIComponent(toolToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${cookieMaxAgeSeconds(expiresAt)}`,
    );
  }

  function buildNetworkInfo(
    req: IncomingMessage,
    auth: { isLocal: boolean; device?: TrustedDeviceInfo },
  ): NetworkInfo {
    const port = resolvePort(req, options.port);
    const running = options.access?.running ?? UNSET_ACCESS;
    return {
      port,
      lanUrls: running.lanEnabled ? getLanUrls(port, running.protocol) : [],
      lanEnabled: running.lanEnabled,
      protocol: running.protocol,
      isLocalClient: auth.isLocal,
      currentDeviceId: auth.device?.id,
    };
  }

  return async function handleDashboardApi(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const rawUrl = req.url ?? '/';
    if (!rawUrl.startsWith('/dashboard-api')) return false;
    setBaseHeaders(res);

    const refusal = refuseForeignHost(req, remoteAddressOf(req)) ?? refuseCrossSite(req);
    if (refusal) {
      sendJson(res, refusal.status, { error: refusal.error, message: refusal.message });
      return true;
    }

    const url = new URL(rawUrl, 'http://127.0.0.1');
    const path = url.pathname.replace(/^\/dashboard-api/, '') || '/';
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      const auth = authenticate(req);

      // GET /dashboard-api/ca.crt: the local authority's certificate. Open to untrusted devices, which need it before
      // they can trust the connection. It is public; the key is never served.
      if (method === 'GET' && path === '/ca.crt') {
        const pem = options.access?.authorityCertificate();
        if (!pem) {
          sendJson(res, 404, { error: 'No local certificate authority has been made' });
          return true;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/x-x509-ca-cert');
        res.setHeader('Content-Disposition', 'attachment; filename="dev-dashboard-ca.crt"');
        res.end(pem);
        return true;
      }

      // GET /dashboard-api/auth/status (always accessible so untrusted phones can show pairing UI)
      if (method === 'GET' && path === '/auth/status') {
        sendJson(res, 200, {
          authenticated: auth.ok,
          isLocal: auth.isLocal,
          device: auth.device,
        });
        return true;
      }

      // POST /dashboard-api/devices/pair (redeem one-time pairing code or direct token)
      if (method === 'POST' && path === '/devices/pair') {
        const source = remoteAddressOf(req);
        const refuseIfBlocked = () => {
          const wait = pairingLimit.retryAfterSeconds(source);
          if (wait === 0) return false;
          res.setHeader('Retry-After', String(wait));
          sendJson(res, 429, {
            error: 'too_many_attempts',
            message: `Too many failed pairing attempts. Try again in ${wait} seconds.`,
          });
          return true;
        };
        if (refuseIfBlocked()) return true;
        const body = await readBody(req);
        // Checked again with nothing awaited before the guess is counted: requests whose bodies are held back
        // would otherwise all pass the first check while no failure has been recorded yet.
        if (refuseIfBlocked()) return true;
        let redeemed: ReturnType<DeviceStore['redeemPairing']>;
        try {
          redeemed = devices.redeemPairing({
            code: typeof body.code === 'string' ? body.code : undefined,
            token: typeof body.token === 'string' ? body.token : undefined,
            name: typeof body.name === 'string' ? body.name : undefined,
            userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
          });
        } catch (err) {
          pairingLimit.recordFailure(source);
          throw err;
        }
        pairingLimit.recordSuccess(source);
        const { device, rawToken, toolToken } = redeemed;
        setToolCookie(res, toolToken, device.expiresAt);
        // Both secrets are returned once. The page keeps `token` and sends it as Authorization: Bearer <token>, as do
        // scripts and agents. `toolToken` is for tools that use the guard, when the client is not a browser.
        sendJson(res, 200, { ok: true, device, token: rawToken, toolToken });
        return true;
      }

      // Gate all remaining endpoints for non-localhost clients.
      if (!auth.ok) {
        sendJson(res, 401, { error: 'untrusted_device', pairingRequired: true });
        return true;
      }

      if (!auth.isLocal && isHostOnlyRoute(method, path)) {
        sendJson(res, 403, {
          error: 'host_only',
          message: 'This action is available only on the computer that runs the dashboard.',
        });
        return true;
      }

      const snapshotWithNet = () => ({
        ...manager.getSnapshot(),
        network: buildNetworkInfo(req, auth),
      });

      // GET /dashboard-api or /dashboard-api/ (compact endpoint index for agents)
      if (method === 'GET' && path === '/') {
        sendJson(res, 200, {
          ok: true,
          auth: { isLocal: auth.isLocal, deviceId: auth.device?.id },
          endpoints: [
            'GET /dashboard-api/health',
            'GET /dashboard-api/services?env=<id>&path=<dir>',
            'GET /dashboard-api/services/:envId/:serviceId?tail=30',
            'POST /dashboard-api/services/:envId/:serviceId/ensure',
            'POST /dashboard-api/services/:envId/:serviceId/start?wait=true',
            'POST /dashboard-api/services/:envId/:serviceId/stop',
            'POST /dashboard-api/services/:envId/:serviceId/restart?wait=true',
            'GET /dashboard-api/state',
            'PUT /dashboard-api/pins',
            'GET /dashboard-api/logs/:key?tail=50',
            'GET /dashboard-api/logs/:key/runs',
            'GET /dashboard-api/logs/:key/runs/:id',
            'POST /dashboard-api/scripts/:envId/:scriptName/run',
            'POST /dashboard-api/scripts/:envId/:scriptName/stop',
            'POST /dashboard-api/dashboard/restart',
            'POST /dashboard-api/dashboard/stop',
          ],
        });
        return true;
      }

      // GET /dashboard-api/health (or /ping) — lightweight check for agents & apps
      if (method === 'GET' && (path === '/health' || path === '/ping')) {
        const snap = manager.getSnapshot();
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          port: resolvePort(req, options.port),
          uptimeMs: Date.now() - startedAt,
          primaryEnvId: snap.primaryEnvId,
          environments: snap.environments.map((e) => ({
            id: e.id,
            name: e.name,
            path: e.path,
            exists: e.exists,
          })),
        });
        return true;
      }

      // GET /dashboard-api/services — compact status list for one environment (by ?env or ?path)
      if (method === 'GET' && path === '/services') {
        if (url.searchParams.get('refresh') === 'true') {
          await manager.refreshHealth();
        }
        const envId = manager.resolveEnvId(
          url.searchParams.get('env') ?? undefined,
          url.searchParams.get('path') ?? undefined,
        );
        const snap = manager.getSnapshot();
        const env = snap.environments.find((e) => e.id === envId);
        if (!env) {
          sendJson(res, 404, { error: `Environment not found: ${envId}` });
          return true;
        }
        sendJson(res, 200, {
          envId: env.id,
          name: env.name,
          path: env.path,
          services: env.services.map((s) => ({
            id: s.id,
            kind: s.kind,
            name: s.name,
            state: s.status.state,
            managed: s.status.managed,
            url: s.status.detectedUrl || s.url,
            pid: s.status.pid,
            health: s.status.health,
            externalEnvName: s.status.externalEnvName,
            externalPath: s.status.externalPath,
            logKey: s.status.logKey,
          })),
        });
        return true;
      }

      // GET /dashboard-api/services/:envId/:serviceId — single service status + optional tail logs
      const singleSvcMatch = /^\/services\/([^/]+)\/([^/]+)$/.exec(path);
      if (method === 'GET' && singleSvcMatch) {
        const envId = manager.resolveEnvId(
          decodeURIComponent(singleSvcMatch[1]),
          url.searchParams.get('path') ?? undefined,
        );
        const serviceId = decodeURIComponent(singleSvcMatch[2]);
        if (url.searchParams.get('refresh') === 'true') {
          await manager.refreshHealth();
        }
        const service = manager.getServiceSnapshot(envId, serviceId);
        const tail = Number(url.searchParams.get('tail') ?? 0);
        const allLogs = manager.getLogs(service.status.logKey);
        sendJson(res, 200, {
          envId,
          service,
          url: service.status.detectedUrl || service.url,
          logs: tail > 0 ? allLogs.slice(-tail) : undefined,
        });
        return true;
      }

      // GET /dashboard-api/state
      if (method === 'GET' && path === '/state') {
        sendJson(res, 200, snapshotWithNet());
        return true;
      }

      // PUT /dashboard-api/pins  { "name": "test", "pinned": true }: favorite commands, shared by every device
      if (method === 'PUT' && path === '/pins') {
        const body = await readBody(req);
        if (typeof body.name !== 'string' || !body.name || body.name.length > 200 || typeof body.pinned !== 'boolean') {
          sendJson(res, 400, { error: 'name (a script name) and pinned (true or false) are required' });
          return true;
        }
        manager.setPinned(body.name, body.pinned);
        sendJson(res, 200, { state: snapshotWithNet() });
        return true;
      }

      // GET /dashboard-api/events (SSE live stream)
      if (method === 'GET' && path === '/events') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();

        // A stream outlives the check made when it was opened, so a paired device is checked again as it goes.
        const deviceId = auth.device?.id;
        let checkedAt = Date.now();
        let open = true;
        let unsubscribe = () => {};
        let flush: ReturnType<typeof setTimeout> | undefined;
        // Keeps the connection open through proxies. `send` is defined below and first runs after 20 seconds.
        const heartbeat = setInterval(() => send(': ping\n\n'), 20_000);
        heartbeat.unref();

        const close = () => {
          if (!open) return;
          open = false;
          clearInterval(heartbeat);
          clearTimeout(flush);
          unsubscribe();
          if (deviceId) deviceStreams.delete(stream);
          res.end();
        };
        const stillTrusted = () => {
          if (!deviceId || Date.now() - checkedAt < STREAM_RECHECK_MS) return true;
          checkedAt = Date.now();
          return devices.isTrusted(deviceId);
        };
        const send = (frame: string) => {
          if (!open) return;
          if (stillTrusted()) res.write(frame);
          else close();
        };
        const stream = { deviceId, close };
        if (deviceId) deviceStreams.add(stream);

        const writeEvent = (payload: unknown) => send(`data: ${JSON.stringify(payload)}\n\n`);
        writeEvent({ type: 'state', state: snapshotWithNet() });

        // `?log=<key>` asks for that log only (none when empty): first what is buffered, then new lines in batches.
        // Without it the stream carries every line of every log, one event each.
        const logKey = url.searchParams.get('log');
        let batch: LogEntry[] = [];
        const queueLine = (entry: LogEntry) => {
          batch.push(entry);
          flush ??= setTimeout(() => {
            writeEvent({ type: 'logs', key: logKey, entries: batch });
            batch = [];
            flush = undefined;
          }, LOG_BATCH_MS);
        };
        if (logKey) writeEvent({ type: 'logs', key: logKey, entries: manager.getLogs(logKey), reset: true });

        unsubscribe = manager.subscribe((ev) => {
          if (ev.type === 'state') {
            writeEvent({
              type: 'state',
              state: { ...ev.state, network: buildNetworkInfo(req, auth) },
            });
          } else if (logKey === null) {
            writeEvent(ev);
          } else if (ev.key === logKey) {
            queueLine(ev.entry);
          }
        });

        req.on('close', close);
        return true;
      }

      // POST /dashboard-api/dashboard/restart
      if (method === 'POST' && path === '/dashboard/restart') {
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

      // POST /dashboard-api/dashboard/stop
      if (method === 'POST' && path === '/dashboard/stop') {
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

      // GET /dashboard-api/access — network access settings, what is running, and what a restart would use
      if (method === 'GET' && path === '/access') {
        if (!options.access) {
          sendJson(res, 501, { error: 'Network access settings are not available in this server mode' });
          return true;
        }
        sendJson(res, 200, {
          ...options.access.describe(),
          instance: startedAt,
          restartError: options.restartError?.(),
        });
        return true;
      }

      // PATCH /dashboard-api/access  { "lan": true, "tls": { "enabled": true, "certFile": "...", "keyFile": "..." } }
      if (method === 'PATCH' && path === '/access') {
        if (!options.access) {
          sendJson(res, 501, { error: 'Network access settings are not available in this server mode' });
          return true;
        }
        const body = await readBody(req);
        sendJson(res, 200, options.access.update(body));
        return true;
      }

      // POST /dashboard-api/access/certificate { "authority": true }: makes a certificate for this PC (see AccessController.createCertificate)
      if (method === 'POST' && path === '/access/certificate') {
        if (!options.access) {
          sendJson(res, 501, { error: 'Network access settings are not available in this server mode' });
          return true;
        }
        const body = await readBody(req);
        sendJson(res, 200, options.access.createCertificate({ authority: body.authority === true }));
        return true;
      }

      // GET /dashboard-api/devices
      if (method === 'GET' && path === '/devices') {
        sendJson(res, 200, {
          devices: devices.list(),
          // Codes and one-time tokens are shown to the host only. A paired device sees that a code is pending.
          challenges: auth.isLocal
            ? devices.listActiveChallenges()
            : devices.listActiveChallenges().map(({ label, expiresAt }) => ({ label, expiresAt })),
          network: buildNetworkInfo(req, auth),
          settings: { defaultLifetimeDays: devices.defaultLifetimeDays() },
        });
        return true;
      }

      // POST /dashboard-api/devices/challenge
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

      // POST /dashboard-api/devices/tool-cookie: the page asks on each load. A browser can hold no cookie, one that
      // another dashboard replaced, or one an older version marked Secure; the device keeps its access to tools
      // without pairing again.
      if (method === 'POST' && path === '/devices/tool-cookie') {
        if (auth.device) {
          const held = parseCookie(req.headers.cookie, devices.cookieName);
          const good = held !== undefined && devices.verifyToolToken(held)?.id === auth.device.id;
          setToolCookie(res, good ? held : devices.newToolToken(auth.device.id), auth.device.expiresAt);
        }
        sendJson(res, 200, { ok: true });
        return true;
      }

      // POST /dashboard-api/devices/logout: a paired device gives up its own access
      if (method === 'POST' && path === '/devices/logout') {
        if (!auth.device) {
          sendJson(res, 400, { error: 'This computer is not a paired device' });
          return true;
        }
        revokeDevice(auth.device.id);
        res.setHeader('Set-Cookie', `${devices.cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
        sendJson(res, 200, { ok: true });
        return true;
      }

      // PATCH /dashboard-api/devices/settings  { "defaultLifetimeDays": 30 | null }
      if (method === 'PATCH' && path === '/devices/settings') {
        const body = await readBody(req);
        if (!('defaultLifetimeDays' in body)) {
          sendJson(res, 400, { error: 'defaultLifetimeDays is required (a number of days, or null for never)' });
          return true;
        }
        const settings = devices.setDefaultLifetimeDays(body.defaultLifetimeDays);
        sendJson(res, 200, { settings });
        return true;
      }

      // PATCH /dashboard-api/devices/:id  { "name": "Lando's phone", "lifetimeDays": 7 | null }
      // DELETE /dashboard-api/devices/:id
      const devMatch = /^\/devices\/([^/]+)$/.exec(path);
      if (method === 'PATCH' && devMatch) {
        const deviceId = decodeURIComponent(devMatch[1]);
        const body = await readBody(req);
        if (!('name' in body) && !('lifetimeDays' in body)) {
          sendJson(res, 400, { error: 'Nothing to change: send name and/or lifetimeDays' });
          return true;
        }
        // Check every value before the first write, so a bad lifetime does not leave a rename behind.
        const lifetimeDays = 'lifetimeDays' in body ? validateLifetimeDays(body.lifetimeDays) : undefined;
        let device: TrustedDeviceInfo | undefined;
        if ('name' in body) device = devices.rename(deviceId, body.name);
        if (lifetimeDays !== undefined) device = devices.setLifetime(deviceId, lifetimeDays);
        sendJson(res, 200, { device, devices: devices.list() });
        return true;
      }
      if (method === 'DELETE' && devMatch) {
        const deviceId = decodeURIComponent(devMatch[1]);
        revokeDevice(deviceId);
        sendJson(res, 200, { devices: devices.list() });
        return true;
      }

      // POST /dashboard-api/health/refresh
      if (method === 'POST' && path === '/health/refresh') {
        await manager.refreshHealth();
        sendJson(res, 200, snapshotWithNet());
        return true;
      }

      // POST /dashboard-api/environments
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

      // PATCH / DELETE /dashboard-api/environments/:id
      const envMatch = /^\/environments\/([^/]+)$/.exec(path);
      if (envMatch) {
        const envId = decodeURIComponent(envMatch[1]);
        if (method === 'PATCH') {
          const body = await readBody(req);
          const record = manager.updateEnvironment(envId, {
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

      // POST /dashboard-api/services/:envId/:serviceId/(ensure|start|stop|restart)
      const svcMatch = /^\/services\/([^/]+)\/([^/]+)\/(ensure|start|stop|restart)$/.exec(path);
      if (method === 'POST' && svcMatch) {
        const envId = manager.resolveEnvId(
          decodeURIComponent(svcMatch[1]),
          url.searchParams.get('path') ?? undefined,
        );
        const serviceId = decodeURIComponent(svcMatch[2]);
        const action = svcMatch[3];
        const body = await readBody(req);
        const wait =
          url.searchParams.get('wait') === 'true' ||
          url.searchParams.get('wait') === '1' ||
          body.wait === true;
        const timeoutMs = Number(url.searchParams.get('timeout') ?? body.timeout) || 25_000;
        const args = typeof body.args === 'string' ? body.args : undefined;

        if (action === 'ensure') {
          const result = await manager.ensureService(envId, serviceId, timeoutMs, args);
          sendJson(res, 200, { ...result, state: snapshotWithNet() });
          return true;
        }

        const status =
          action === 'start'
            ? await manager.startService(envId, serviceId, args)
            : action === 'stop'
              ? await manager.stopService(envId, serviceId)
              : await manager.restartService(envId, serviceId, args);

        if (wait && (action === 'start' || action === 'restart')) {
          const waited = await manager.waitForServiceReady(envId, serviceId, timeoutMs);
          sendJson(res, 200, { ...waited, state: snapshotWithNet() });
          return true;
        }

        sendJson(res, 200, {
          status,
          url: status.detectedUrl,
          state: snapshotWithNet(),
        });
        return true;
      }

      // POST /dashboard-api/scripts/:envId/:scriptName/(run|stop)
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

      // GET /dashboard-api/logs/:key/runs[/:id]: earlier runs of a command or service, and one run's output
      const runsMatch = /^\/logs\/([^/]+)\/runs(?:\/(\d+))?$/.exec(path);
      if (method === 'GET' && runsMatch) {
        const key = decodeURIComponent(runsMatch[1]);
        if (!runsMatch[2]) {
          sendJson(res, 200, { key, runs: manager.getRuns(key) });
          return true;
        }
        const entries = manager.getRunLog(key, runsMatch[2]);
        if (entries) sendJson(res, 200, { key, entries });
        else sendJson(res, 404, { error: 'Run not found' });
        return true;
      }

      // GET / DELETE /dashboard-api/logs/:key
      const logMatch = /^\/logs\/(.+)$/.exec(path);
      if (logMatch) {
        const key = decodeURIComponent(logMatch[1]);
        if (method === 'GET') {
          const all = manager.getLogs(key);
          const tail = Number(url.searchParams.get('tail') ?? 0);
          sendJson(res, 200, { key, entries: tail > 0 ? all.slice(-tail) : all });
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
