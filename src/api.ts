import type {
  AccessView,
  CreatedCertificate,
  DashboardStateSnapshot,
  CustomServiceDef,
  DeviceSettings,
  LogEntry,
  RunSummary,
  NetworkInfo,
  PairingChallenge,
  ScriptRunState,
  ServiceStatus,
  TrustedDeviceInfo,
} from '../server/types.ts';

const TOKEN_KEY = 'web-dev-dashboard-token';

/**
 * The dashboard token of a paired device. It lives in this page's own storage, which belongs to this address
 * and port only, and is sent as a header. A cookie would also go to every other server on the same address.
 */
function readToken(): string | undefined {
  try {
    return globalThis.localStorage?.getItem(TOKEN_KEY) ?? undefined;
  } catch {
    return undefined; // storage is blocked
  }
}

function saveToken(token: string): void {
  try {
    globalThis.localStorage?.setItem(TOKEN_KEY, token);
  } catch {
    // storage is blocked: the device has to pair again on the next visit
  }
}

export function forgetToken(): void {
  try {
    globalThis.localStorage?.removeItem(TOKEN_KEY);
  } catch {
    // nothing to forget
  }
}

let accessLost: (() => void) | undefined;

/** Called when the server stops trusting this device's token: revoked, or expired. */
export function onAccessLost(listener: (() => void) | undefined): void {
  accessLost = listener;
}

/** Forgets a token the server refused. Says so once, and only if there was one. */
function dropRefusedToken(): void {
  if (!readToken()) return;
  forgetToken();
  accessLost?.();
}

function authHeaders(): Record<string, string> {
  const token = readToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** A refused or failed request: `code` is the server's short name for the reason, when it sent one. */
export class ApiError extends Error {
  status: number;
  code: string | undefined;
  /** Seconds the server asks the client to wait, from Retry-After. */
  retryAfter: number | undefined;

  constructor(message: string, status: number, code?: string, retryAfter?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/dashboard-api${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string } & T;
  // The server no longer trusts this token (revoked or expired), so it is not kept.
  if (res.status === 401 && data.error === 'untrusted_device') dropRefusedToken();
  if (!res.ok) {
    const retryAfter = Number(res.headers.get('Retry-After'));
    throw new ApiError(
      data.message || data.error || `HTTP ${res.status}`,
      res.status,
      data.error,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
    );
  }
  return data;
}

export const dashboardApi = {
  async getAuthStatus(): Promise<{
    authenticated: boolean;
    isLocal: boolean;
    device?: TrustedDeviceInfo;
  }> {
    const status = await request<{ authenticated: boolean; isLocal: boolean; device?: TrustedDeviceInfo }>('/auth/status');
    if (!status.authenticated) dropRefusedToken();
    return status;
  },

  async pairDevice(input: {
    code?: string;
    token?: string;
    name?: string;
  }): Promise<{ ok: boolean; device: TrustedDeviceInfo }> {
    const paired = await request<{ ok: boolean; device: TrustedDeviceInfo; token: string }>('/devices/pair', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    saveToken(paired.token);
    return { ok: paired.ok, device: paired.device };
  },

  getDevices(): Promise<{
    devices: TrustedDeviceInfo[];
    challenges: PairingChallenge[];
    network: NetworkInfo;
    settings: DeviceSettings;
  }> {
    return request('/devices');
  },

  renameDevice(
    deviceId: string,
    name: string,
  ): Promise<{ device: TrustedDeviceInfo; devices: TrustedDeviceInfo[] }> {
    return request(`/devices/${encodeURIComponent(deviceId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
  },

  /** Sets the lifetime from now. Null: the device never expires. */
  setDeviceLifetime(
    deviceId: string,
    lifetimeDays: number | null,
  ): Promise<{ device: TrustedDeviceInfo; devices: TrustedDeviceInfo[] }> {
    return request(`/devices/${encodeURIComponent(deviceId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ lifetimeDays }),
    });
  },

  getAccess(): Promise<AccessView> {
    return request('/access');
  },

  updateAccess(input: {
    lan?: boolean;
    tls?: { enabled?: boolean; certFile?: string | null; keyFile?: string | null };
  }): Promise<AccessView> {
    return request('/access', { method: 'PATCH', body: JSON.stringify(input) });
  },

  createAccessCertificate(authority: boolean): Promise<CreatedCertificate> {
    return request('/access/certificate', { method: 'POST', body: JSON.stringify({ authority }) });
  },

  setDefaultLifetime(defaultLifetimeDays: number | null): Promise<{ settings: DeviceSettings }> {
    return request('/devices/settings', {
      method: 'PATCH',
      body: JSON.stringify({ defaultLifetimeDays }),
    });
  },

  createPairingChallenge(label?: string): Promise<{
    challenge: PairingChallenge;
    network: NetworkInfo;
  }> {
    return request('/devices/challenge', {
      method: 'POST',
      body: JSON.stringify({ label }),
    });
  },

  revokeDevice(deviceId: string): Promise<{ devices: TrustedDeviceInfo[] }> {
    return request(`/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
    });
  },

  /** Gives up this device's own access: the server forgets it, and so does this page. */
  async renewToolCookie(): Promise<void> {
    await request('/devices/tool-cookie', { method: 'POST' });
  },

  async logout(): Promise<void> {
    await request('/devices/logout', { method: 'POST' });
    forgetToken();
  },

  restartDashboard(): Promise<{ restarting: boolean }> {
    return request('/dashboard/restart', { method: 'POST' });
  },

  stopDashboard(): Promise<{ stopping: boolean }> {
    return request('/dashboard/stop', { method: 'POST' });
  },

  getState(): Promise<DashboardStateSnapshot> {
    return request<DashboardStateSnapshot>('/state');
  },

  setPinned(name: string, pinned: boolean): Promise<{ state: DashboardStateSnapshot }> {
    return request('/pins', { method: 'PUT', body: JSON.stringify({ name, pinned }) });
  },

  refreshHealth(): Promise<DashboardStateSnapshot> {
    return request<DashboardStateSnapshot>('/health/refresh', { method: 'POST' });
  },

  serviceAction(
    envId: string,
    serviceId: string,
    action: 'start' | 'stop' | 'restart',
    args?: string,
  ): Promise<{ status: ServiceStatus; state: DashboardStateSnapshot }> {
    return request(
      `/services/${encodeURIComponent(envId)}/${encodeURIComponent(serviceId)}/${action}`,
      { method: 'POST', body: args === undefined ? undefined : JSON.stringify({ args }) },
    );
  },

  runScript(
    envId: string,
    scriptName: string,
    args?: string,
  ): Promise<{ runState: ScriptRunState; state: DashboardStateSnapshot }> {
    return request(
      `/scripts/${encodeURIComponent(envId)}/${encodeURIComponent(scriptName)}/run`,
      { method: 'POST', body: JSON.stringify({ args }) },
    );
  },

  stopScript(
    envId: string,
    scriptName: string,
  ): Promise<{ runState?: ScriptRunState; state: DashboardStateSnapshot }> {
    return request(
      `/scripts/${encodeURIComponent(envId)}/${encodeURIComponent(scriptName)}/stop`,
      { method: 'POST' },
    );
  },

  addEnvironment(input: {
    name?: string;
    path: string;
    customServices?: CustomServiceDef[];
  }): Promise<{ state: DashboardStateSnapshot }> {
    return request('/environments', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  updateEnvironment(envId: string, patch: { name?: string; path?: string }): Promise<{ state: DashboardStateSnapshot }> {
    return request(`/environments/${encodeURIComponent(envId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  removeEnvironment(envId: string): Promise<{ state: DashboardStateSnapshot }> {
    return request(`/environments/${encodeURIComponent(envId)}`, {
      method: 'DELETE',
    });
  },

  getLogs(key: string): Promise<{ key: string; entries: LogEntry[] }> {
    return request(`/logs/${encodeURIComponent(key)}`);
  },

  getRuns(key: string): Promise<{ runs: RunSummary[] }> {
    return request(`/logs/${encodeURIComponent(key)}/runs`);
  },

  getRunLog(key: string, id: string): Promise<{ entries: LogEntry[] }> {
    return request(`/logs/${encodeURIComponent(key)}/runs/${id}`);
  },

  clearLogs(key: string): Promise<{ key: string; entries: LogEntry[] }> {
    return request(`/logs/${encodeURIComponent(key)}`, { method: 'DELETE' });
  },

  /** Live updates, with the lines of `logKey`'s log when one is open: all it holds first, then new ones. */
  subscribe(handlers: {
    onState: (state: DashboardStateSnapshot) => void;
    onLogs: (key: string, entries: LogEntry[], reset: boolean) => void;
    onConnectionChange?: (connected: boolean) => void;
  }, logKey = ''): () => void {
    // A fetch stream, not EventSource: EventSource cannot send the Authorization header.
    const controller = new AbortController();
    let stopped = false;

    const handleFrame = (frame: string) => {
      const data = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data) return; // a comment such as the heartbeat
      try {
        const msg = JSON.parse(data) as
          | { type: 'state'; state: DashboardStateSnapshot }
          | { type: 'logs'; key: string; entries: LogEntry[]; reset?: boolean };
        if (msg.type === 'state') handlers.onState(msg.state);
        else if (msg.type === 'logs') handlers.onLogs(msg.key, msg.entries, msg.reset === true);
      } catch {
        // ignore malformed frames
      }
    };

    const pause = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        controller.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        });
      });

    void (async () => {
      let delay = 1000;
      while (!stopped) {
        try {
          const res = await fetch(`/dashboard-api/events?log=${encodeURIComponent(logKey)}`, {
            headers: authHeaders(),
            signal: controller.signal,
          });
          if (res.status === 401) {
            dropRefusedToken();
            break;
          }
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
          handlers.onConnectionChange?.(true);
          delay = 1000;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop() ?? '';
            for (const frame of frames) handleFrame(frame);
          }
        } catch {
          // the connection dropped or was refused: try again below
        }
        if (stopped) break;
        handlers.onConnectionChange?.(false);
        await pause(delay);
        delay = Math.min(delay * 2, 10_000);
      }
    })();

    return () => {
      stopped = true;
      controller.abort();
    };
  },
};
