import { existsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { dirname, join } from 'node:path';
import {
  dashboardTitle,
  detectPackageManager,
  discoverScripts,
  discoverServices,
  GitInfoCache,
  isSameFolder,
  runPrefix,
  type SelfDashboard,
} from './discovery.ts';
import {
  classifyExternalOrigin,
  extractHtmlTitle,
  listListeningPorts,
  matchesCommandLine,
  type ListeningEntry,
} from './externalDiscovery.ts';
import { findRuns, killProcessTree, readRun, runHistory, startRun, type Run } from './runs.ts';
import type { EnvironmentStore } from './store.ts';
import type {
  DashboardStateSnapshot,
  EnvironmentRecord,
  EnvironmentSnapshot,
  HealthProbe,
  LogEntry,
  RunSummary,
  ScriptRunState,
  ServiceDef,
  ServiceLifecycleState,
  ServiceSnapshot,
  ServiceStatus,
} from './types.ts';

export interface DashboardManagerOptions {
  startHealthPolling?: boolean;
  /** The dashboard's own package and port, when it manages the folder it comes from. */
  self?: SelfDashboard;
  /** Stop what was started when the dashboard stops or restarts. By default it keeps running. */
  stopOnExit?: boolean;
}

export { killProcessTree };

const SELF_CONTROL_MESSAGE =
  'This is the dev dashboard itself. Use Restart Dashboard or Stop Dashboard in the header.';

const MAX_LOG_LINES = 500;
const HEALTH_INTERVAL_MS = 15_000;
const HEALTH_TIMEOUT_MS = 1200;

// Matches ANSI escape sequences so browser logs stay readable.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const LOCAL_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1):\d{2,5}(?:\/[^\s)\]"']*)?/i;

/**
 * Script arguments are appended to a shell command, so anything that starts a second command or
 * expands a variable in the shell is refused. Quotes are refused too, since they can be used to
 * hide one of those characters.
 */
const UNSAFE_ARG_CHARS = /[;&|<>`$(){}%^"'\r\n]/;
export const MAX_SCRIPT_ARGS_LENGTH = 500;

export function checkScriptArgs(args: string | undefined): string | undefined {
  const trimmed = args?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_SCRIPT_ARGS_LENGTH) {
    throw new Error(`Script arguments may be at most ${MAX_SCRIPT_ARGS_LENGTH} characters`);
  }
  if (UNSAFE_ARG_CHARS.test(trimmed)) {
    throw new Error('Script arguments may not contain ; & | < > ` $ ( ) { } % ^ quotes or line breaks');
  }
  return trimmed;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

export function extractLocalUrl(line: string): string | undefined {
  const m = LOCAL_URL_RE.exec(line);
  return m?.[0];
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
      // The dashboard's own HTTPS certificate is often self-signed. A probe of this PC's loopback address only checks
      // that the server answers, so it does not verify the certificate; other HTTPS hosts keep verification.
      const loopbackTls = url.protocol === 'https:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      const req = client.get(
        url,
        {
          timeout: timeoutMs,
          headers: { Accept: 'text/html,*/*' },
          ...(loopbackTls ? { rejectUnauthorized: false } : {}),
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
  /** Set while the process runs. */
  run?: Run;
  pid?: number;
  startedAt?: number;
  stopping?: boolean;
  lastExitCode?: number | null;
  detectedUrl?: string;
  crashed?: boolean;
  /** The usual port, when something else held it at start: what answers there is not this service. */
  takenPort?: number;
  /** The arguments of the last start, which a restart uses again. */
  args?: string;
}

interface ManagedScriptRuntime {
  run?: Run;
  state: ScriptRunState;
}

export type DashboardEvent =
  | { type: 'state'; state: DashboardStateSnapshot }
  | { type: 'log'; key: string; entry: LogEntry };

interface ExternalMatch {
  url: string;
  port: number;
  pid?: number;
  origin?: 'thisEnv' | 'otherEnv' | 'unknown';
  otherEnvName?: string;
  otherPath?: string;
}

/** Where a service answers. The usual address is another server's while this one has not said its own. */
function serviceUrl(service: ServiceSnapshot): string | undefined {
  return service.status.awaitingUrl ? undefined : service.status.detectedUrl || service.url;
}

export class DashboardManager {
  readonly store: EnvironmentStore;
  private services = new Map<string, ManagedServiceRuntime>();
  private externalMatches = new Map<string, ExternalMatch>();
  private scripts = new Map<string, ManagedScriptRuntime>();
  private health = new Map<string, HealthProbe>();
  private logs = new Map<string, LogEntry[]>();
  private listeners = new Set<(event: DashboardEvent) => void>();
  private healthTimer?: ReturnType<typeof setInterval>;
  private activeProbe?: Promise<void>;
  private probeAgain = false;
  private readonly self?: SelfDashboard;
  private readonly runsDir: string;
  private readonly stopOnExit: boolean;
  private readonly gitInfo = new GitInfoCache();

  constructor(store: EnvironmentStore, options?: DashboardManagerOptions) {
    this.store = store;
    this.self = options?.self;
    this.stopOnExit = options?.stopOnExit ?? process.env.DASHBOARD_STOP_ON_EXIT === '1';
    this.runsDir = join(dirname(store.configPath), 'runs');
    this.adoptRuns();
    if (options?.startHealthPolling !== false) {
      this.healthTimer = setInterval(() => {
        if (this.shouldPollInBackground()) {
          void this.refreshHealth();
        }
      }, HEALTH_INTERVAL_MS);
      this.healthTimer.unref();
      void this.refreshHealth();
    }
  }

  /**
   * Avoid hammering local servers when no browser tab is watching and nothing is starting up.
   */
  private shouldPollInBackground(): boolean {
    if (this.listeners.size > 0) return true;
    for (const rt of this.services.values()) {
      if (rt.run) return true;
    }
    return false;
  }

  serviceKey(envId: string, serviceId: string): string {
    return `svc:${envId}:${serviceId}`;
  }

  scriptKey(envId: string, scriptName: string): string {
    return `cmd:${envId}:${scriptName}`;
  }

  subscribe(listener: (event: DashboardEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: DashboardEvent): void {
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

  private appendLog(key: string, stream: LogEntry['stream'], raw: string, ts = Date.now()): void {
    const cleaned = stripAnsi(raw);
    const lines = cleaned.split(/\r?\n/);
    let buf = this.logs.get(key);
    if (!buf) {
      buf = [];
      this.logs.set(key, buf);
    }
    for (const line of lines) {
      if (!line.trim()) continue;
      const entry: LogEntry = { ts, stream, line };
      buf.push(entry);
      if (buf.length > MAX_LOG_LINES) buf.splice(0, buf.length - MAX_LOG_LINES);
      this.emit({ type: 'log', key, entry });
    }
  }

  getLogs(key: string): LogEntry[] {
    return this.logs.get(key) ?? [];
  }

  /** The runs that have a log, newest first, without the one that is still running. */
  getRuns(key: string): RunSummary[] {
    const runs = runHistory(this.runsDir, key);
    const running = this.services.get(key)?.run ?? this.scripts.get(key)?.run;
    return running ? runs.slice(1) : runs;
  }

  getRunLog(key: string, id: string): LogEntry[] | undefined {
    return readRun(this.runsDir, key, id)?.flatMap(({ ts = 0, stream, text }) =>
      stream && typeof text === 'string'
        ? stripAnsi(text)
            .split(/\r?\n/)
            .filter((line) => line.trim())
            .map((line) => ({ ts, stream, line }))
        : [],
    );
  }

  clearLogs(key: string): void {
    this.logs.set(key, []);
  }

  /**
   * Renames an environment or points it at another folder. The folder cannot change while something started
   * in it still runs, since that would then be listed under the new one.
   */
  updateEnvironment(envId: string, patch: Parameters<EnvironmentStore['update']>[1]): EnvironmentRecord {
    const before = this.store.get(envId);
    const moves = before !== undefined && patch.path !== undefined && !isSameFolder(before.path, patch.path.trim());
    const prefixes = [this.serviceKey(envId, ''), this.scriptKey(envId, '')];
    const ofEnv = (key: string) => prefixes.some((prefix) => key.startsWith(prefix));
    if (moves) {
      this.adoptRuns();
      const busy = [...this.services, ...this.scripts].some(([key, rt]) => ofEnv(key) && rt.run);
      if (busy) throw new Error('Stop what is running in this environment before changing its folder');
    }
    const record = this.store.update(envId, patch);
    if (moves) {
      // What was known about the old folder says nothing about the new one.
      for (const map of [this.services, this.scripts, this.health, this.externalMatches, this.logs]) {
        for (const key of map.keys()) if (ofEnv(key)) map.delete(key);
      }
    }
    return record;
  }

  /** The services of an environment as this dashboard sees them. */
  private discover(env: EnvironmentRecord): ServiceDef[] {
    return discoverServices(env, this.self);
  }

  private findService(envId: string, serviceId: string): { envPath: string; def: ServiceDef } {
    const env = this.store.get(envId);
    if (!env) throw new Error(`Environment not found: ${envId}`);
    const def = this.discover(env).find((s) => s.id === serviceId);
    if (!def) throw new Error(`Service not found: ${serviceId}`);
    return { envPath: env.path, def };
  }

  async startService(envId: string, serviceId: string, extraArgs?: string): Promise<ServiceStatus> {
    const { def } = this.findService(envId, serviceId);
    if (def.kind === 'dashboard') throw new Error(SELF_CONTROL_MESSAGE);
    const args = checkScriptArgs(extraArgs);
    if (args && !def.params) throw new Error(`Service "${serviceId}" declares no parameters, so it takes no arguments`);
    // npm passes a script only what follows `--`.
    const separator = /^npm\b/.test(def.command) && !def.command.includes(' -- ') ? ' -- ' : ' ';
    const command = args ? `${def.command}${separator}${args}` : def.command;
    this.adoptRuns();
    const key = this.serviceKey(envId, serviceId);
    // Look before starting: another copy may hold the usual port.
    if (!this.services.get(key)?.run) await this.refreshHealth();
    const existing = this.services.get(key);
    if (existing?.run && !existing.stopping) {
      return this.computeServiceStatus(envId, def);
    }

    const takenPort = def.port && this.externalMatches.get(key)?.port === def.port ? def.port : undefined;
    this.externalMatches.delete(key);
    this.health.delete(key);
    const runtime: ManagedServiceRuntime = { stopping: false, crashed: false };
    this.services.set(key, runtime);
    this.appendLog(key, 'system', `$ ${command}  (cwd: ${def.cwd})`);
    const run = startRun(this.runsDir, {
      key,
      command,
      args,
      cwd: def.cwd,
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    if (takenPort) {
      run.meta.takenPort = takenPort;
      run.save();
      this.appendLog(key, 'system', `Port ${takenPort} is in use. Waiting for this server to print its own address.`);
    }
    this.followService(key, runtime, run);

    this.emitState();
    // Quick follow-up health check after startup begins
    setTimeout(() => void this.refreshHealth(), 1200).unref();
    return this.computeServiceStatus(envId, def);
  }

  private followService(key: string, runtime: ManagedServiceRuntime, run: Run): void {
    runtime.run = run;
    runtime.pid = run.meta.pid || undefined;
    runtime.startedAt = run.meta.startedAt;
    runtime.detectedUrl = run.meta.detectedUrl;
    runtime.takenPort = run.meta.takenPort;
    runtime.args = run.meta.args;
    run.watch({
      output: (stream, text, ts) => {
        this.appendLog(key, stream, text, ts);
        if (runtime.detectedUrl || stream === 'system') return;
        for (const line of stripAnsi(text).split(/\r?\n/)) {
          const url = extractLocalUrl(line);
          if (url && !(runtime.takenPort && Number(new URL(url).port) === runtime.takenPort)) {
            runtime.detectedUrl = url;
            run.meta.detectedUrl = url;
            if (!run.ended) run.save();
            this.emitState();
            break;
          }
        }
      },
      exit: (code) => {
        const wasStopping = runtime.stopping;
        runtime.run = undefined;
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
      },
    });
  }

  private followScript(key: string, runtime: ManagedScriptRuntime, run: Run): void {
    const { state } = runtime;
    runtime.run = run;
    state.pid = run.meta.pid || undefined;
    run.watch({
      output: (stream, text, ts) => this.appendLog(key, stream, text, ts),
      exit: (code) => {
        runtime.run = undefined;
        state.pid = undefined;
        state.exitCode = code;
        state.finishedAt = Date.now();
        if (state.status !== 'stopped') state.status = code === 0 ? 'passed' : 'failed';
        this.appendLog(key, 'system', `Finished with exit code ${code ?? 'null'}`);
        this.emitState();
      },
    });
  }

  /** Takes back what a dashboard before this one (or another on the same settings) started. */
  private adoptRuns(): void {
    for (const run of findRuns(this.runsDir)) {
      const { key, command, cwd, startedAt, args, pid } = run.meta;
      const known = this.services.get(key) ?? this.scripts.get(key);
      if (known?.run || this.logs.has(key)) continue;
      this.appendLog(key, 'system', `$ ${command}  (cwd: ${cwd}, started before this dashboard, PID ${pid || 'gone'})`, startedAt);
      if (key.startsWith('svc:')) {
        const runtime: ManagedServiceRuntime = {};
        this.services.set(key, runtime);
        this.followService(key, runtime, run);
      } else {
        const runtime: ManagedScriptRuntime = { state: { status: 'running', startedAt, args, logKey: key } };
        this.scripts.set(key, runtime);
        this.followScript(key, runtime, run);
      }
    }
  }

  async stopService(envId: string, serviceId: string): Promise<ServiceStatus> {
    const { def } = this.findService(envId, serviceId);
    if (def.kind === 'dashboard') throw new Error(SELF_CONTROL_MESSAGE);
    const key = this.serviceKey(envId, serviceId);
    const runtime = this.services.get(key);
    const external = this.externalMatches.get(key);
    const stopsOwnRun = Boolean(runtime?.run);
    const alongside = Boolean(runtime?.run && runtime.takenPort);
    if (runtime?.run) {
      runtime.stopping = true;
      runtime.crashed = false;
      this.appendLog(key, 'system', `Stopping PID ${runtime.pid}...`);
      await runtime.run.stop();
    } else if (external?.pid && external.pid !== process.pid) {
      this.appendLog(key, 'system', `Stopping external PID ${external.pid} (port ${external.port})...`);
      await killProcessTree(external.pid);
      this.externalMatches.delete(key);
    }

    // Wait briefly for the OS to release the listening port (and kill any surviving child PID if needed).
    const probeTarget = def.healthUrl || def.url;
    for (let attempt = 0; attempt < 8; attempt++) {
      await this.refreshHealth();
      const status = this.computeServiceStatus(envId, def);
      if (status.state === 'stopped' || !probeTarget) break;
      const survivor = this.externalMatches.get(key);
      // What still answers may be another copy's server, which stopping this one must leave alone.
      if (alongside || (stopsOwnRun && survivor?.origin === 'otherEnv')) break;
      const survivorPid = survivor?.pid;
      if (attempt === 2 && survivorPid && survivorPid !== process.pid) {
        await killProcessTree(survivorPid);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    this.emitState();
    return this.computeServiceStatus(envId, def);
  }

  /** Without arguments of its own, a restart uses those of the last start. */
  async restartService(envId: string, serviceId: string, args?: string): Promise<ServiceStatus> {
    const last = this.services.get(this.serviceKey(envId, serviceId))?.args;
    await this.stopService(envId, serviceId);
    return this.startService(envId, serviceId, args ?? last);
  }

  resolveEnvId(envIdOrAuto: string | undefined, pathHint?: string): string {
    if (pathHint?.trim()) {
      const norm = pathHint.trim().toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
      const match = this.store
        .list()
        .find((e) => e.path.toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '') === norm);
      if (match) return match.id;
    }
    if (!envIdOrAuto || envIdOrAuto === 'auto') return 'primary';
    return envIdOrAuto;
  }

  getServiceSnapshot(envId: string, serviceId: string): ServiceSnapshot {
    const { def } = this.findService(envId, serviceId);
    return {
      ...def,
      status: this.computeServiceStatus(envId, def),
    };
  }

  async waitForServiceReady(
    envId: string,
    serviceId: string,
    timeoutMs = 25_000,
  ): Promise<{ ready: boolean; status: ServiceStatus; url?: string }> {
    const clamped = Math.max(1000, Math.min(timeoutMs, 120_000));
    const deadline = Date.now() + clamped;
    while (Date.now() < deadline) {
      await this.refreshHealth();
      const snap = this.getServiceSnapshot(envId, serviceId);
      const url = serviceUrl(snap);
      const up = snap.status.state === 'running' || snap.status.state === 'external' || snap.status.state === 'self';
      if (up && !snap.status.awaitingUrl) {
        return { ready: true, status: snap.status, url };
      }
      if (snap.status.state === 'crashed') {
        return { ready: false, status: snap.status, url };
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    const snap = this.getServiceSnapshot(envId, serviceId);
    return { ready: false, status: snap.status, url: serviceUrl(snap) };
  }

  async ensureService(
    envId: string,
    serviceId: string,
    timeoutMs = 25_000,
    args?: string,
  ): Promise<{ ready: boolean; started: boolean; status: ServiceStatus; url?: string }> {
    await this.refreshHealth();
    const current = this.getServiceSnapshot(envId, serviceId);
    const currentUrl = serviceUrl(current);
    if (
      current.status.state === 'running' ||
      current.status.state === 'external' ||
      current.status.state === 'self'
    ) {
      return { ready: true, started: false, status: current.status, url: currentUrl };
    }
    await this.startService(envId, serviceId, args);
    const waited = await this.waitForServiceReady(envId, serviceId, timeoutMs);
    return { ...waited, started: true };
  }

  async runScript(envId: string, scriptName: string, extraArgs?: string): Promise<ScriptRunState> {
    const env = this.store.get(envId);
    if (!env) throw new Error(`Environment not found: ${envId}`);
    const scripts = discoverScripts(env.path);
    const info = scripts.find((s) => s.name === scriptName);
    if (!info) throw new Error(`Script not found: ${scriptName}`);
    if (!info.runnable) throw new Error(`Script "${scriptName}" is not runnable from the dashboard`);

    this.adoptRuns();
    const key = this.scriptKey(envId, scriptName);
    const current = this.scripts.get(key);
    if (current?.run) {
      return current.state;
    }

    const pm = detectPackageManager(env.path);
    const trimmedArgs = checkScriptArgs(extraArgs);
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

    this.followScript(key, runtime, startRun(this.runsDir, {
      key,
      command: fullCmd,
      cwd: env.path,
      args: state.args,
      env: { ...process.env, FORCE_COLOR: '0' },
    }));

    this.emitState();
    return state;
  }

  async stopScript(envId: string, scriptName: string): Promise<ScriptRunState | undefined> {
    const key = this.scriptKey(envId, scriptName);
    const runtime = this.scripts.get(key);
    if (!runtime) return undefined;
    if (runtime.run) {
      runtime.state.status = 'stopped';
      this.appendLog(key, 'system', `Stopping PID ${runtime.state.pid}...`);
      await runtime.run.stop();
    }
    return runtime.state;
  }

  async refreshHealth(): Promise<void> {
    if (this.activeProbe) {
      this.probeAgain = true;
      await this.activeProbe;
      return;
    }
    const run = (async () => {
      try {
        do {
          this.probeAgain = false;
          await this.runHealthProbe();
        } while (this.probeAgain);
      } finally {
        this.activeProbe = undefined;
      }
    })();
    this.activeProbe = run;
    await run;
  }

  private async runHealthProbe(): Promise<void> {
    try {
      const envs = this.store.list();
      const listening = await listListeningPorts([process.pid]);
      const listeningByPort = new Map<number, ListeningEntry>(
        listening.map((entry) => [entry.port, entry]),
      );
      // Deduplicate HTTP probes per URL within a single refresh cycle (e.g. shared :8787 API across envs).
      const probeCache = new Map<string, Promise<HealthProbe>>();
      const cachedProbe = (targetUrl: string): Promise<HealthProbe> => {
        let p = probeCache.get(targetUrl);
        if (!p) {
          p = probeHttp(targetUrl);
          probeCache.set(targetUrl, p);
        }
        return p;
      };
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
        for (const def of this.discover(env)) {
          // The dashboard answers this probe itself, so it is never probed over HTTP.
          if (def.kind === 'dashboard') continue;
          const key = this.serviceKey(env.id, def.id);
          const runtime = this.services.get(key);

          // Managed service: probe its detected or default URL directly.
          if (runtime?.run) {
            const usualUrl = runtime.takenPort ? undefined : def.healthUrl || def.url;
            const targetUrl = runtime.detectedUrl || usualUrl;
            if (!targetUrl) continue;
            tasks.push(
              cachedProbe(targetUrl).then((probe) => updateHealth(key, probe, undefined)),
            );
            continue;
          }

          // Unmanaged service: check default port first, then scan listening ports for alternate port.
          tasks.push(
            (async () => {
              const defaultUrl = def.healthUrl || def.url;
              if (defaultUrl) {
                const defaultEntry = def.port ? listeningByPort.get(def.port) : undefined;
                const probe = await cachedProbe(defaultUrl);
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
                const probe = await cachedProbe(candidateHealthUrl);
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
      // activeProbe/probeAgain cleared in refreshHealth()
    }
  }

  private computeServiceStatus(envId: string, def: ServiceDef): ServiceStatus {
    const key = this.serviceKey(envId, def.id);
    const runtime = this.services.get(key);
    const managed = Boolean(runtime?.run);
    const awaitingUrl = Boolean(runtime?.run && runtime.takenPort && !runtime.detectedUrl);
    // A running service of our own is described by itself, not by what else was found.
    const external = managed ? undefined : this.externalMatches.get(key);
    const probe = awaitingUrl ? undefined : this.health.get(key);

    // This process is serving the request that asks, so it is running by definition.
    if (def.kind === 'dashboard') {
      return { state: 'self', managed: false, detectedUrl: def.url, logKey: key };
    }

    let state: ServiceLifecycleState = 'stopped';
    if (managed) {
      if (probe?.ok) {
        state = 'running';
      } else if (runtime?.startedAt && Date.now() - runtime.startedAt < 25_000) {
        state = 'starting';
      } else if (awaitingUrl || (!def.healthUrl && !def.url)) {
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
      awaitingUrl: awaitingUrl || undefined,
      args: managed ? runtime?.args : undefined,
      externalEnvName: external?.otherEnvName,
      externalPath: external?.otherPath,
      health: probe,
      logKey: key,
    };
  }

  getSnapshot(): DashboardStateSnapshot {
    const records = this.store.list();
    const environments: EnvironmentSnapshot[] = records.map((rec) => {
      const exists = existsSync(rec.path);
      const services: ServiceSnapshot[] = exists
        ? this.discover(rec).map((def) => ({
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
        git: exists ? this.gitInfo.get(rec.path) : undefined,
        services,
        scripts,
      };
    });

    return {
      updatedAt: Date.now(),
      title: dashboardTitle(this.store.primaryRoot, this.self),
      primaryEnvId: 'primary',
      environments,
      pinnedScripts: this.store.pinnedScripts(),
    };
  }

  setPinned(name: string, pinned: boolean): void {
    this.store.setPinned(name, pinned);
    this.emitState();
  }

  async dispose(): Promise<void> {
    if (this.healthTimer) clearInterval(this.healthTimer);
    const runs = [...this.services.values(), ...this.scripts.values()].flatMap((rt) => (rt.run ? [rt.run] : []));
    if (this.stopOnExit) await Promise.all(runs.map((run) => run.stop()));
    else for (const run of runs) run.release();
  }
}
