import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {
  detectPackageManager,
  discoverScripts,
  discoverServices,
  readGitInfo,
  runPrefix,
} from './discovery.ts';
import {
  classifyExternalOrigin,
  extractHtmlTitle,
  listListeningPorts,
  matchesCommandLine,
  type ListeningEntry,
} from './externalDiscovery.ts';
import type { EnvironmentStore } from './store.ts';
import type {
  ConsoleStateSnapshot,
  EnvironmentSnapshot,
  HealthProbe,
  LogEntry,
  ScriptRunState,
  ServiceDef,
  ServiceLifecycleState,
  ServiceSnapshot,
  ServiceStatus,
} from './types.ts';

const MAX_LOG_LINES = 500;
const HEALTH_INTERVAL_MS = 4000;
const HEALTH_TIMEOUT_MS = 1200;

// Matches ANSI escape sequences so browser logs stay readable.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const LOCAL_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1):\d{2,5}(?:\/[^\s)\]"']*)?/i;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

export function extractLocalUrl(line: string): string | undefined {
  const m = LOCAL_URL_RE.exec(line);
  return m?.[0];
}

export function killProcessTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => resolve());
      killer.on('close', () => resolve());
      return;
    }
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already exited
      }
    }
    setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // already exited
      }
      resolve();
    }, 800);
  });
}

export function probeHttp(urlString: string, timeoutMs = HEALTH_TIMEOUT_MS): Promise<HealthProbe> {
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (probe: HealthProbe) => {
      if (settled) return;
      settled = true;
      resolve(probe);
    };

    try {
      const url = new URL(urlString);
      const client = url.protocol === 'https:' ? https : http;
      const req = client.get(
        url,
        {
          timeout: timeoutMs,
          headers: { Accept: 'text/html,*/*' },
        },
        (res) => {
          const statusCode = res.statusCode ?? 0;
          const contentType = String(res.headers['content-type'] ?? '');
          if (contentType.includes('text/html')) {
            let head = '';
            res.on('data', (chunk: Buffer) => {
              if (head.length < 4096) head += chunk.toString('utf8');
            });
            res.on('end', () => {
              finish({
                ok: statusCode >= 200 && statusCode < 500,
                statusCode,
                latencyMs: Date.now() - started,
                checkedAt: Date.now(),
                title: extractHtmlTitle(head),
              });
            });
            return;
          }
          res.resume();
          finish({
            ok: statusCode >= 200 && statusCode < 500,
            statusCode,
            latencyMs: Date.now() - started,
            checkedAt: Date.now(),
          });
        },
      );
      req.on('timeout', () => {
        req.destroy();
        finish({
          ok: false,
          latencyMs: Date.now() - started,
          checkedAt: Date.now(),
          error: 'timeout',
        });
      });
      req.on('error', (err) => {
        finish({
          ok: false,
          latencyMs: Date.now() - started,
          checkedAt: Date.now(),
          error: (err as NodeJS.ErrnoException).code || err.message,
        });
      });
    } catch (err) {
      finish({
        ok: false,
        checkedAt: Date.now(),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

interface ManagedServiceRuntime {
  child?: ChildProcess;
  pid?: number;
  startedAt?: number;
  stopping?: boolean;
  lastExitCode?: number | null;
  detectedUrl?: string;
  crashed?: boolean;
}

interface ManagedScriptRuntime {
  child?: ChildProcess;
  state: ScriptRunState;
}

export type ConsoleEvent =
  | { type: 'state'; state: ConsoleStateSnapshot }
  | { type: 'log'; key: string; entry: LogEntry };

interface ExternalMatch {
  url: string;
  port: number;
  pid?: number;
  origin?: 'thisEnv' | 'otherEnv' | 'unknown';
  otherEnvName?: string;
  otherPath?: string;
}

export class ConsoleManager {
  readonly store: EnvironmentStore;
  private services = new Map<string, ManagedServiceRuntime>();
  private externalMatches = new Map<string, ExternalMatch>();
  private scripts = new Map<string, ManagedScriptRuntime>();
  private health = new Map<string, HealthProbe>();
  private logs = new Map<string, LogEntry[]>();
  private listeners = new Set<(event: ConsoleEvent) => void>();
  private healthTimer?: ReturnType<typeof setInterval>;
  private probing = false;

  constructor(store: EnvironmentStore, options?: { startHealthPolling?: boolean }) {
    this.store = store;
    if (options?.startHealthPolling !== false) {
      this.healthTimer = setInterval(() => {
        void this.refreshHealth();
      }, HEALTH_INTERVAL_MS);
      this.healthTimer.unref();
      void this.refreshHealth();
    }
  }

  serviceKey(envId: string, serviceId: string): string {
    return `svc:${envId}:${serviceId}`;
  }

  scriptKey(envId: string, scriptName: string): string {
    return `cmd:${envId}:${scriptName}`;
  }

  subscribe(listener: (event: ConsoleEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ConsoleEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // ignore listener errors
      }
    }
  }

  private emitState(): void {
    this.emit({ type: 'state', state: this.getSnapshot() });
  }

  private appendLog(key: string, stream: LogEntry['stream'], raw: string): void {
    const cleaned = stripAnsi(raw);
    const lines = cleaned.split(/\r?\n/);
    let buf = this.logs.get(key);
    if (!buf) {
      buf = [];
      this.logs.set(key, buf);
    }
    for (const line of lines) {
      if (!line.trim()) continue;
      const entry: LogEntry = { ts: Date.now(), stream, line };
      buf.push(entry);
      if (buf.length > MAX_LOG_LINES) buf.splice(0, buf.length - MAX_LOG_LINES);
      this.emit({ type: 'log', key, entry });
    }
  }

  getLogs(key: string): LogEntry[] {
    return this.logs.get(key) ?? [];
  }

  clearLogs(key: string): void {
    this.logs.set(key, []);
  }

  private findService(envId: string, serviceId: string): { envPath: string; def: ServiceDef } {
    const env = this.store.get(envId);
    if (!env) throw new Error(`Environment not found: ${envId}`);
    const def = discoverServices(env).find((s) => s.id === serviceId);
    if (!def) throw new Error(`Service not found: ${serviceId}`);
    return { envPath: env.path, def };
  }

  async startService(envId: string, serviceId: string): Promise<ServiceStatus> {
    const { def } = this.findService(envId, serviceId);
    const key = this.serviceKey(envId, serviceId);
    const existing = this.services.get(key);
    if (existing?.child && !existing.stopping) {
      return this.computeServiceStatus(envId, def);
    }

    const runtime: ManagedServiceRuntime = {
      startedAt: Date.now(),
      stopping: false,
      crashed: false,
      lastExitCode: undefined,
      detectedUrl: undefined,
    };
    this.services.set(key, runtime);
    this.appendLog(key, 'system', `$ ${def.command}  (cwd: ${def.cwd})`);

    const child = spawn(def.command, {
      cwd: def.cwd,
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    runtime.child = child;
    runtime.pid = child.pid;

    const handleChunk = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      this.appendLog(key, stream, text);
      if (!runtime.detectedUrl) {
        for (const line of stripAnsi(text).split(/\r?\n/)) {
          const url = extractLocalUrl(line);
          if (url) {
            runtime.detectedUrl = url;
            this.emitState();
            break;
          }
        }
      }
    };

    child.stdout?.on('data', handleChunk('stdout'));
    child.stderr?.on('data', handleChunk('stderr'));

    child.on('error', (err) => {
      this.appendLog(key, 'system', `Process error: ${err.message}`);
      runtime.crashed = true;
      runtime.child = undefined;
      this.emitState();
    });

    child.on('close', (code) => {
      const wasStopping = runtime.stopping;
      runtime.child = undefined;
      runtime.pid = undefined;
      runtime.lastExitCode = code;
      runtime.stopping = false;
      runtime.crashed = !wasStopping && code !== 0 && code !== null;
      this.appendLog(
        key,
        'system',
        wasStopping ? `Stopped (exit ${code ?? 'signal'})` : `Exited with code ${code ?? 'null'}`,
      );
      void this.refreshHealth().then(() => this.emitState());
    });

    this.emitState();
    // Quick follow-up health check after startup begins
    setTimeout(() => void this.refreshHealth(), 1200).unref();
    return this.computeServiceStatus(envId, def);
  }

  async stopService(envId: string, serviceId: string): Promise<ServiceStatus> {
    const { def } = this.findService(envId, serviceId);
    const key = this.serviceKey(envId, serviceId);
    const runtime = this.services.get(key);
    const external = this.externalMatches.get(key);
    if (runtime?.child && runtime.pid) {
      runtime.stopping = true;
      this.appendLog(key, 'system', `Stopping PID ${runtime.pid}...`);
      await killProcessTree(runtime.pid);
      runtime.child = undefined;
      runtime.pid = undefined;
      runtime.stopping = false;
      runtime.crashed = false;
    } else if (external?.pid && external.pid !== process.pid) {
      this.appendLog(key, 'system', `Stopping external PID ${external.pid} (port ${external.port})...`);
      await killProcessTree(external.pid);
      this.externalMatches.delete(key);
    }
    await this.refreshHealth();
    this.emitState();
    return this.computeServiceStatus(envId, def);
  }

  async restartService(envId: string, serviceId: string): Promise<ServiceStatus> {
    await this.stopService(envId, serviceId);
    return this.startService(envId, serviceId);
  }

  async runScript(envId: string, scriptName: string, extraArgs?: string): Promise<ScriptRunState> {
    const env = this.store.get(envId);
    if (!env) throw new Error(`Environment not found: ${envId}`);
    const scripts = discoverScripts(env.path);
    const info = scripts.find((s) => s.name === scriptName);
    if (!info) throw new Error(`Script not found: ${scriptName}`);
    if (!info.runnable) throw new Error(`Script "${scriptName}" is not runnable from the console`);

    const key = this.scriptKey(envId, scriptName);
    const current = this.scripts.get(key);
    if (current?.child) {
      return current.state;
    }

    const pm = detectPackageManager(env.path);
    const trimmedArgs = extraArgs?.trim();
    const baseCmd = runPrefix(pm, scriptName);
    const fullCmd = trimmedArgs
      ? pm === 'npm'
        ? `${baseCmd} -- ${trimmedArgs}`
        : `${baseCmd} ${trimmedArgs}`
      : baseCmd;

    const state: ScriptRunState = {
      status: 'running',
      startedAt: Date.now(),
      args: trimmedArgs || undefined,
      logKey: key,
    };
    const runtime: ManagedScriptRuntime = { state };
    this.scripts.set(key, runtime);
    this.clearLogs(key);
    this.appendLog(key, 'system', `$ ${fullCmd}  (cwd: ${env.path})`);

    const child = spawn(fullCmd, {
      cwd: env.path,
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    runtime.child = child;
    state.pid = child.pid;

    child.stdout?.on('data', (d: Buffer) => this.appendLog(key, 'stdout', d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => this.appendLog(key, 'stderr', d.toString('utf8')));

    child.on('error', (err) => {
      this.appendLog(key, 'system', `Process error: ${err.message}`);
      runtime.child = undefined;
      state.status = 'failed';
      state.finishedAt = Date.now();
      this.emitState();
    });

    child.on('close', (code) => {
      runtime.child = undefined;
      state.pid = undefined;
      state.exitCode = code;
      state.finishedAt = Date.now();
      if (state.status !== 'stopped') {
        state.status = code === 0 ? 'passed' : 'failed';
      }
      this.appendLog(key, 'system', `Finished with exit code ${code ?? 'null'}`);
      this.emitState();
    });

    this.emitState();
    return state;
  }

  async stopScript(envId: string, scriptName: string): Promise<ScriptRunState | undefined> {
    const key = this.scriptKey(envId, scriptName);
    const runtime = this.scripts.get(key);
    if (!runtime) return undefined;
    if (runtime.child && runtime.state.pid) {
      runtime.state.status = 'stopped';
      this.appendLog(key, 'system', `Stopping PID ${runtime.state.pid}...`);
      await killProcessTree(runtime.state.pid);
      runtime.child = undefined;
      runtime.state.pid = undefined;
      runtime.state.finishedAt = Date.now();
      this.emitState();
    }
    return runtime.state;
  }

  async refreshHealth(): Promise<void> {
    if (this.probing) return;
    this.probing = true;
    try {
      const envs = this.store.list();
      const listening = await listListeningPorts([process.pid]);
      const listeningByPort = new Map<number, ListeningEntry>(
        listening.map((entry) => [entry.port, entry]),
      );
      const tasks: Promise<void>[] = [];
      let changed = false;

      const updateHealth = (key: string, probe: HealthProbe, ext?: ExternalMatch) => {
        const prev = this.health.get(key);
        const prevExt = this.externalMatches.get(key);
        if (
          !prev ||
          prev.ok !== probe.ok ||
          prev.statusCode !== probe.statusCode ||
          prevExt?.url !== ext?.url ||
          prevExt?.pid !== ext?.pid ||
          prevExt?.origin !== ext?.origin
        ) {
          changed = true;
        }
        this.health.set(key, probe);
        if (ext) this.externalMatches.set(key, ext);
        else this.externalMatches.delete(key);
      };

      const titleMatches = (probeTitle: string | undefined, hint: string | undefined): boolean => {
        if (!hint || !probeTitle) return true;
        return probeTitle.toLowerCase().includes(hint.toLowerCase());
      };

      for (const env of envs) {
        if (!existsSync(env.path)) continue;
        for (const def of discoverServices(env)) {
          const key = this.serviceKey(env.id, def.id);
          const runtime = this.services.get(key);

          // Managed service: probe its detected or default URL directly.
          if (runtime?.child) {
            const targetUrl = runtime.detectedUrl || def.healthUrl || def.url;
            if (!targetUrl) continue;
            tasks.push(
              probeHttp(targetUrl).then((probe) => updateHealth(key, probe, undefined)),
            );
            continue;
          }

          // Unmanaged service: check default port first, then scan listening ports for alternate port.
          tasks.push(
            (async () => {
              const defaultUrl = def.healthUrl || def.url;
              if (defaultUrl) {
                const defaultEntry = def.port ? listeningByPort.get(def.port) : undefined;
                const probe = await probeHttp(defaultUrl);
                if (probe.ok && titleMatches(probe.title, def.titleHint)) {
                  const url = def.url || defaultUrl;
                  const originInfo = classifyExternalOrigin(
                    defaultEntry?.commandLine,
                    env.path,
                    envs,
                  );
                  updateHealth(
                    key,
                    probe,
                    def.port
                      ? {
                          url,
                          port: def.port,
                          pid: defaultEntry?.pid,
                          origin: originInfo.origin,
                          otherEnvName: originInfo.otherEnvName,
                          otherPath: originInfo.otherPath,
                        }
                      : undefined,
                  );
                  return;
                }
              }

              // Look for this service running on an alternate listening port (e.g., Vite port bump).
              const candidates = listening.filter((entry) => {
                if (def.port && entry.port === def.port) return false;
                if (matchesCommandLine(entry.commandLine, def.cmdHints)) return true;
                if (def.port && def.titleHint && entry.port >= def.port - 5 && entry.port <= def.port + 20) {
                  return true;
                }
                return false;
              });

              for (const entry of candidates) {
                const candidateHealthUrl =
                  def.id === 'api'
                    ? `http://127.0.0.1:${entry.port}/v1/health`
                    : `http://127.0.0.1:${entry.port}`;
                const probe = await probeHttp(candidateHealthUrl);
                if (!probe.ok) continue;

                const cmdMatched = matchesCommandLine(entry.commandLine, def.cmdHints);
                const hasTitleMatch =
                  Boolean(def.titleHint && probe.title) &&
                  probe.title!.toLowerCase().includes(def.titleHint!.toLowerCase());

                if (hasTitleMatch || (cmdMatched && titleMatches(probe.title, def.titleHint))) {
                  const displayUrl =
                    def.id === 'api'
                      ? `http://127.0.0.1:${entry.port}/v1/health`
                      : `http://localhost:${entry.port}`;
                  const originInfo = classifyExternalOrigin(entry.commandLine, env.path, envs);
                  updateHealth(key, probe, {
                    url: displayUrl,
                    port: entry.port,
                    pid: entry.pid,
                    origin: originInfo.origin,
                    otherEnvName: originInfo.otherEnvName,
                    otherPath: originInfo.otherPath,
                  });
                  return;
                }
              }

              updateHealth(
                key,
                { ok: false, checkedAt: Date.now(), error: 'ECONNREFUSED' },
                undefined,
              );
            })(),
          );
        }
      }
      await Promise.all(tasks);
      if (changed) this.emitState();
    } finally {
      this.probing = false;
    }
  }

  private computeServiceStatus(envId: string, def: ServiceDef): ServiceStatus {
    const key = this.serviceKey(envId, def.id);
    const runtime = this.services.get(key);
    const external = this.externalMatches.get(key);
    const probe = this.health.get(key);
    const managed = Boolean(runtime?.child);

    let state: ServiceLifecycleState = 'stopped';
    if (managed) {
      if (probe?.ok) {
        state = 'running';
      } else if (runtime?.startedAt && Date.now() - runtime.startedAt < 25_000) {
        state = 'starting';
      } else if (!def.healthUrl && !def.url) {
        state = 'running';
      } else {
        state = 'unhealthy';
      }
    } else if (probe?.ok) {
      state = external?.origin === 'otherEnv' ? 'otherEnv' : 'external';
    } else if (runtime?.crashed) {
      state = 'crashed';
    }

    return {
      state,
      managed,
      pid: runtime?.pid ?? external?.pid,
      startedAt: runtime?.startedAt,
      lastExitCode: runtime?.lastExitCode,
      detectedUrl: runtime?.detectedUrl ?? external?.url,
      externalEnvName: external?.otherEnvName,
      externalPath: external?.otherPath,
      health: probe,
      logKey: key,
    };
  }

  getSnapshot(): ConsoleStateSnapshot {
    const records = this.store.list();
    const environments: EnvironmentSnapshot[] = records.map((rec) => {
      const exists = existsSync(rec.path);
      const services: ServiceSnapshot[] = exists
        ? discoverServices(rec).map((def) => ({
            ...def,
            status: this.computeServiceStatus(rec.id, def),
          }))
        : [];
      const scripts = exists
        ? discoverScripts(rec.path).map((s) => {
            const key = this.scriptKey(rec.id, s.name);
            const rt = this.scripts.get(key);
            return {
              ...s,
              runState: rt?.state ?? { status: 'idle', logKey: key },
            };
          })
        : [];

      return {
        id: rec.id,
        name: rec.name,
        path: rec.path,
        exists,
        builtIn: Boolean(rec.builtIn),
        packageManager: exists ? detectPackageManager(rec.path) : 'pnpm',
        git: exists ? readGitInfo(rec.path) : undefined,
        services,
        scripts,
      };
    });

    return {
      updatedAt: Date.now(),
      primaryEnvId: 'primary',
      environments,
    };
  }

  async dispose(): Promise<void> {
    if (this.healthTimer) clearInterval(this.healthTimer);
    const kills: Promise<void>[] = [];
    for (const rt of this.services.values()) {
      if (rt.child && rt.pid) kills.push(killProcessTree(rt.pid));
    }
    for (const rt of this.scripts.values()) {
      if (rt.child && rt.state.pid) kills.push(killProcessTree(rt.state.pid));
    }
    await Promise.all(kills);
  }
}
