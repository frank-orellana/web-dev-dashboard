// Starting the dashboard: join a dashboard already running on this PC, or pick a free port.
// Used by standalone.ts (the `web-dev-dashboard` command) and vite.config.ts (`pnpm dev`).
import { request as httpRequest } from 'node:http';
import type { IncomingMessage, RequestOptions as HttpRequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { RequestOptions as HttpsRequestOptions } from 'node:https';
import { createServer } from 'node:net';
import { isSameFolder } from './discovery.ts';

export interface RunningEnvironment {
  id: string;
  name: string;
  path: string;
}

/** A dashboard found on a loopback port, described by its own health endpoint. */
export interface RunningDashboard {
  protocol: 'http' | 'https';
  port: number;
  environments: RunningEnvironment[];
}

export interface JoinResult {
  name: string;
  /** False when the folder was already registered (or is the dashboard's own primary folder). */
  registered: boolean;
}

export type LaunchPlan =
  | { kind: 'join'; dashboard: RunningDashboard; join: JoinResult }
  | { kind: 'start'; port: number; requestedPort: number };

export interface LaunchArgs {
  forceNew: boolean;
  port?: number;
}

/** Reads `--new` and `--port <n>` (or `--port=<n>`). Throws with a readable message on anything else. */
export function parseLaunchArgs(argv: string[]): LaunchArgs {
  const args: LaunchArgs = { forceNew: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--new') {
      args.forceNew = true;
      continue;
    }
    const match = /^--port(?:=(.*))?$/.exec(arg);
    if (match) {
      const value = match[1] ?? argv[++i];
      const port = Number(value);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`--port needs a port number from 1 to 65535, got "${value ?? ''}"`);
      }
      args.port = port;
      continue;
    }
    throw new Error(`Unknown option "${arg}". Options: --new, --port <number>`);
  }
  return args;
}

interface JsonReply {
  status: number;
  body: unknown;
}

/** One JSON request to this PC on a port. Loopback only; the certificate is not checked, because nothing secret is sent. */
function requestJson(
  protocol: 'http' | 'https',
  port: number,
  method: string,
  path: string,
  timeoutMs: number,
  payload?: unknown,
): Promise<JsonReply> {
  return new Promise((resolve, reject) => {
    const data = payload === undefined ? undefined : JSON.stringify(payload);
    const options: HttpsRequestOptions = {
      host: '127.0.0.1',
      port,
      path,
      method,
      timeout: timeoutMs,
      rejectUnauthorized: false,
      headers: data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    };
    const onResponse = (res: IncomingMessage) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        text += chunk;
      });
      res.on('end', () => {
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {
          // Not JSON: keep the text.
        }
        resolve({ status: res.statusCode ?? 0, body });
      });
    };
    const req =
      protocol === 'https'
        ? httpsRequest(options, onResponse)
        : httpRequest(options as HttpRequestOptions, onResponse);
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

function isHealthBody(body: unknown): body is { ok: true; environments: RunningEnvironment[] } {
  if (typeof body !== 'object' || body === null) return false;
  const candidate = body as { ok?: unknown; environments?: unknown };
  return candidate.ok === true && Array.isArray(candidate.environments);
}

/** The dashboard answering on a loopback port over HTTP or HTTPS, or undefined when none does. */
export async function findRunningDashboard(port: number, timeoutMs = 1000): Promise<RunningDashboard | undefined> {
  for (const protocol of ['http', 'https'] as const) {
    try {
      const reply = await requestJson(protocol, port, 'GET', '/dashboard-api/health', timeoutMs);
      if (reply.status === 200 && isHealthBody(reply.body)) {
        return { protocol, port, environments: reply.body.environments };
      }
    } catch {
      // Nothing answers in this scheme; try the other one.
    }
  }
  return undefined;
}

/** Registering refreshes the health of every environment, which is slow on a busy machine. */
const JOIN_TIMEOUT_MS = 30_000;

/** Adds a folder to a running dashboard, unless it already lists it. */
export async function joinDashboard(dashboard: RunningDashboard, folder: string): Promise<JoinResult> {
  const existing = dashboard.environments.find((e) => isSameFolder(e.path, folder));
  if (existing) return { name: existing.name, registered: false };

  const reply = await requestJson(
    dashboard.protocol,
    dashboard.port,
    'POST',
    '/dashboard-api/environments',
    JOIN_TIMEOUT_MS,
    { path: folder },
  );
  if (reply.status !== 201) {
    // Refused as already listed: another start may have added the folder since the health check. Then it is joined.
    const fresh = await requestJson(dashboard.protocol, dashboard.port, 'GET', '/dashboard-api/health', 5000).catch(
      () => undefined,
    );
    if (fresh && isHealthBody(fresh.body)) {
      const listed = fresh.body.environments.find((e) => isSameFolder(e.path, folder));
      if (listed) return { name: listed.name, registered: false };
    }
    const message =
      typeof reply.body === 'object' && reply.body !== null && 'error' in reply.body
        ? String((reply.body as { error: unknown }).error)
        : `HTTP ${reply.status}`;
    throw new Error(`The dashboard on port ${dashboard.port} did not add the folder: ${message}`);
  }
  const record = (reply.body as { environment: RunningEnvironment }).environment;
  return { name: record.name, registered: true };
}

function canListen(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

/**
 * The first port from `start` that is free on both this PC's loopback address and all interfaces. Checking both
 * matters on Windows: a server on 0.0.0.0 (LAN access) does not stop a bind on 127.0.0.1, so a loopback-only check
 * would pass, and the two servers would then split the traffic.
 */
export async function findFreePort(start: number, count = 50): Promise<number> {
  const last = Math.min(start + count - 1, 65535);
  for (let port = start; port <= last; port++) {
    if ((await canListen(port, '127.0.0.1')) && (await canListen(port, '0.0.0.0'))) return port;
  }
  throw new Error(`No free port from ${start} to ${last}`);
}

/**
 * What a start should do. By default it joins a dashboard already on `startPort`. With `forceNew`, or when no
 * dashboard answers there, it starts on the first free port at or after `startPort`.
 */
export async function planLaunch(options: {
  startPort: number;
  folder: string;
  forceNew: boolean;
}): Promise<LaunchPlan> {
  if (!options.forceNew) {
    const dashboard = await findRunningDashboard(options.startPort);
    if (dashboard) {
      return { kind: 'join', dashboard, join: await joinDashboard(dashboard, options.folder) };
    }
  }
  const port = await findFreePort(options.startPort);
  return { kind: 'start', port, requestedPort: options.startPort };
}
