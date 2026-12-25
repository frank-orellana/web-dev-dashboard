export type ServiceKind = 'dev' | 'preview' | 'api' | 'tool' | 'custom' | 'dashboard';

export type ServiceLifecycleState =
  | 'running'
  | 'starting'
  | 'external'
  | 'otherEnv'
  | 'unhealthy'
  | 'crashed'
  | 'stopped'
  /** The dev dashboard itself, serving this page: it cannot be started or stopped here. */
  | 'self';

export interface CustomServiceDef {
  id: string;
  name: string;
  command: string;
  url?: string;
  healthUrl?: string;
  description?: string;
}

export interface EnvironmentRecord {
  id: string;
  name: string;
  path: string;
  builtIn?: boolean;
  customServices?: CustomServiceDef[];
}

export interface ServiceDef {
  id: string;
  kind: ServiceKind;
  name: string;
  description: string;
  command: string;
  cwd: string;
  url?: string;
  healthUrl?: string;
  port?: number;
  /** Optional HTML <title> substring to verify/locate this app on alternate ports. */
  titleHint?: string;
  /** Optional command-line substrings to match external processes on alternate ports. */
  cmdHints?: string[];
  /** Arguments that can be picked before starting. A service without them takes none. */
  params?: ScriptParamDoc[];
}

export interface HealthProbe {
  ok: boolean;
  statusCode?: number;
  latencyMs?: number;
  checkedAt: number;
  error?: string;
  title?: string;
}

export interface ServiceStatus {
  state: ServiceLifecycleState;
  managed: boolean;
  pid?: number;
  startedAt?: number;
  lastExitCode?: number | null;
  detectedUrl?: string;
  /** Started beside another server on its usual port, and its own address is not known yet. */
  awaitingUrl?: boolean;
  /** The arguments it was started with. */
  args?: string;
  externalEnvName?: string;
  externalPath?: string;
  health?: HealthProbe;
  logKey: string;
}

export interface ServiceSnapshot extends ServiceDef {
  status: ServiceStatus;
}

export type ScriptCategory =
  | 'app'
  | 'quality'
  | 'perf'
  | 'assets'
  | 'data'
  | 'release'
  | 'other';

export type ScriptSkipReason =
  | 'gitPush'
  | 'interactiveSetup'
  | 'longRunningServer'
  | 'publish'
  | 'interactive';

export interface ScriptRunState {
  status: 'idle' | 'running' | 'passed' | 'failed' | 'stopped';
  pid?: number;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number | null;
  args?: string;
  logKey: string;
}

export interface ScriptParamDoc {
  name: string;
  description: string;
  default?: string;
  example?: string;
  /** The control on the page. Guessed from the name when not given. */
  type?: 'flag' | 'select' | 'multiselect' | 'text';
  /** The choices of a select or multiselect. */
  options?: string[];
  /** What joins several choices; a comma by default. */
  separator?: string;
}

export interface ManifestScriptDoc {
  summary: string;
  details?: string;
  category?: ScriptCategory;
  runnable?: boolean;
  reason?: string;
  supportsArgs?: boolean;
  params?: ScriptParamDoc[];
  examples?: string[];
}

export interface ManifestServiceDef {
  id: string;
  kind?: ServiceKind;
  name: string;
  description: string;
  command: string;
  url?: string;
  healthUrl?: string;
  port?: number;
  titleHint?: string;
  cmdHints?: string[];
  params?: ScriptParamDoc[];
}

export interface DevDashboardManifest {
  $schema?: string;
  /** The browser tab title, replacing the default "<project name> - Dev Dashboard". */
  title?: string;
  services?: ManifestServiceDef[];
  /** Folders (relative to the project) whose sub-folders with a `dev` script are listed as tool apps. */
  toolsDirs?: string[];
  /** Markdown file (relative to the project) whose tables describe scripts, used when a script has no manifest entry. */
  commandDocs?: string;
  scripts?: Record<string, ManifestScriptDoc>;
}

export interface ScriptInfo {
  name: string;
  command: string;
  description: string;
  details?: string;
  category: ScriptCategory;
  /** The program the command runs, when the dashboard recognizes it (e.g. "vite"). */
  tool?: string;
  runnable: boolean;
  reason?: ScriptSkipReason;
  reasonText?: string;
  supportsArgs?: boolean;
  params?: ScriptParamDoc[];
  examples?: string[];
  runState?: ScriptRunState;
}

export interface GitInfo {
  branch: string;
  dirty: boolean;
  commit?: string;
}

export interface EnvironmentSnapshot {
  id: string;
  name: string;
  path: string;
  exists: boolean;
  builtIn: boolean;
  packageManager: 'pnpm' | 'npm' | 'yarn';
  git?: GitInfo;
  services: ServiceSnapshot[];
  scripts: ScriptInfo[];
}

/** One earlier or current run of a command or service, read from its log file. */
export interface RunSummary {
  id: string;
  startedAt: number;
  /** When the last line was written. */
  finishedAt: number;
  /** Null when the process was stopped or ended without recording a code. */
  exitCode: number | null;
}

export interface LogEntry {
  ts: number;
  stream: 'stdout' | 'stderr' | 'system';
  line: string;
}

export interface TrustedDeviceInfo {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  userAgent?: string;
  /** When the device stops being trusted, in ms since the epoch. Null: it never expires. */
  expiresAt: number | null;
  /** True once expiresAt has passed. The device stays listed but cannot connect until its lifetime changes. */
  expired: boolean;
}

export interface DeviceSettings {
  /** Lifetime given to devices paired from now on, in days. Null: they never expire. */
  defaultLifetimeDays: number | null;
}

export interface PairingChallenge {
  code: string;
  token: string;
  label?: string;
  expiresAt: number;
}

export interface NetworkInfo {
  port: number;
  /** Addresses other devices can open. Empty unless network access is on. */
  lanUrls: string[];
  /** True when devices on the network can reach the dashboard (network access is on). */
  lanEnabled: boolean;
  /** The protocol the dashboard serves: https when TLS is on. */
  protocol: 'http' | 'https';
  isLocalClient: boolean;
  currentDeviceId?: string;
}

/** HTTPS settings: both files are needed to serve HTTPS. */
export interface TlsSettings {
  enabled: boolean;
  certFile?: string;
  keyFile?: string;
}

/** Saved network access settings (access.json). */
export interface AccessSettings {
  lan: boolean;
  tls: TlsSettings;
}

/** The address and protocol a dashboard runs with. */
export interface EffectiveAccess {
  host: string;
  lanEnabled: boolean;
  protocol: 'http' | 'https';
  tls?: { certFile: string; keyFile: string };
  /** An environment variable sets the address, so the saved setting has no effect. */
  hostOverridden: boolean;
  /** An environment variable sets the certificate, so the saved setting has no effect. */
  tlsOverridden: boolean;
}

/** A certificate made for this PC by POST /access/certificate. The paths are for the HTTPS settings. */
export interface CreatedCertificate {
  certFile: string;
  keyFile: string;
  /** The host names and IPv4 addresses the certificate is valid for. */
  names: string[];
  /** When the certificate expires, in ms since the epoch. */
  expiresAt: number;
}

/** What the Devices tab shows: saved settings, what is running, and what a restart would use. */
export interface AccessView {
  settings: AccessSettings;
  running: EffectiveAccess;
  pending: EffectiveAccess;
  restartRequired: boolean;
  /** The local certificate authority, once one has been made. */
  authority?: { fingerprint: string; expiresAt: number };
  /** Changes when the dashboard restarts. Sent by GET /access. */
  instance?: number;
  /** Why the last restart did not happen. Sent by GET /access. */
  restartError?: string;
}

export interface DashboardStateSnapshot {
  /** Favorite commands, by script name. */
  pinnedScripts: string[];
  updatedAt: number;
  /** The browser tab title for this dashboard (see dashboardTitle in discovery.ts). */
  title: string;
  primaryEnvId: string;
  environments: EnvironmentSnapshot[];
  network?: NetworkInfo;
}
