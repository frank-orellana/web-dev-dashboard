import type {
  AccessView,
  CreatedCertificate,
  DashboardStateSnapshot,
  CustomServiceDef,
  DeviceSettings,
  LogEntry,
  NetworkInfo,
  PairingChallenge,
  ScriptRunState,
  ServiceStatus,
  TrustedDeviceInfo,
} from '../server/types.ts';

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
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string } & T;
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
  getAuthStatus(): Promise<{
    authenticated: boolean;
    isLocal: boolean;
    device?: TrustedDeviceInfo;
  }> {
    return request('/auth/status');
  },

  pairDevice(input: {
    code?: string;
    token?: string;
    name?: string;
  }): Promise<{ ok: boolean; device: TrustedDeviceInfo }> {
    return request('/devices/pair', {
      method: 'POST',
      body: JSON.stringify(input),
    });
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

  createAccessCertificate(): Promise<CreatedCertificate> {
    return request('/access/certificate', { method: 'POST' });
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

  restartDashboard(): Promise<{ restarting: boolean }> {
    return request('/dashboard/restart', { method: 'POST' });
  },

  stopDashboard(): Promise<{ stopping: boolean }> {
    return request('/dashboard/stop', { method: 'POST' });
  },

  getState(): Promise<DashboardStateSnapshot> {
    return request<DashboardStateSnapshot>('/state');
  },

  refreshHealth(): Promise<DashboardStateSnapshot> {
    return request<DashboardStateSnapshot>('/health/refresh', { method: 'POST' });
  },

  serviceAction(
    envId: string,
    serviceId: string,
    action: 'start' | 'stop' | 'restart',
  ): Promise<{ status: ServiceStatus; state: DashboardStateSnapshot }> {
    return request(
      `/services/${encodeURIComponent(envId)}/${encodeURIComponent(serviceId)}/${action}`,
      { method: 'POST' },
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

  removeEnvironment(envId: string): Promise<{ state: DashboardStateSnapshot }> {
    return request(`/environments/${encodeURIComponent(envId)}`, {
      method: 'DELETE',
    });
  },

  getLogs(key: string): Promise<{ key: string; entries: LogEntry[] }> {
    return request(`/logs/${encodeURIComponent(key)}`);
  },

  clearLogs(key: string): Promise<{ key: string; entries: LogEntry[] }> {
    return request(`/logs/${encodeURIComponent(key)}`, { method: 'DELETE' });
  },

  subscribe(handlers: {
    onState: (state: DashboardStateSnapshot) => void;
    onLog: (key: string, entry: LogEntry) => void;
    onConnectionChange?: (connected: boolean) => void;
  }): () => void {
    const es = new EventSource('/dashboard-api/events');
    es.onopen = () => handlers.onConnectionChange?.(true);
    es.onerror = () => handlers.onConnectionChange?.(false);
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as
          | { type: 'state'; state: DashboardStateSnapshot }
          | { type: 'log'; key: string; entry: LogEntry };
        if (msg.type === 'state') handlers.onState(msg.state);
        else if (msg.type === 'log') handlers.onLog(msg.key, msg.entry);
      } catch {
        // ignore malformed frames
      }
    };
    return () => es.close();
  },
};
