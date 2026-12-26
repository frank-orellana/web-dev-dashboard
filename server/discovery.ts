import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createFileReader } from './fileCache.ts';
import { typedParams } from './params.ts';
import { recognizeCommand } from './recognize.ts';
import { readHtmlTitle } from './externalDiscovery.ts';
import type {
  ScriptParamDoc,
  CustomServiceDef,
  DevDashboardManifest,
  EnvironmentRecord,
  GitInfo,
  ManifestScriptDoc,
  ScriptCategory,
  ScriptInfo,
  ScriptSkipReason,
  ServiceDef,
} from './types.ts';

export const MANIFEST_FILENAME = 'dev-dashboard.json';

interface PkgJson {
  name?: string;
  description?: string;
  scripts?: Record<string, string>;
}

// package.json, the manifest and the command docs are read for every snapshot.
const readJsonFile = createFileReader((content) => JSON.parse(content) as unknown);
const readToolsDoc = createFileReader(parseToolsDoc);

function readJson<T>(filePath: string): T | undefined {
  return readJsonFile(filePath) as T | undefined;
}

export function loadManifest(dir: string): DevDashboardManifest | undefined {
  return readJson<DevDashboardManifest>(join(dir, MANIFEST_FILENAME));
}

export function detectPackageManager(dir: string): 'pnpm' | 'npm' | 'yarn' {
  if (existsSync(join(dir, 'pnpm-lock.yaml')) || existsSync(join(dir, 'pnpm-workspace.yaml'))) {
    return 'pnpm';
  }
  if (existsSync(join(dir, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

export function runPrefix(pm: 'pnpm' | 'npm' | 'yarn', script: string): string {
  if (pm === 'pnpm') return `pnpm ${script}`;
  if (pm === 'yarn') return `yarn ${script}`;
  return `npm run ${script}`;
}

/**
 * Fallback parser for projects that document commands in a markdown table (the file named by
 * `commandDocs` in dev-dashboard.json).
 */
export function parseToolsDoc(markdown: string): Map<string, string> {
  const docs = new Map<string, string>();
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('|') || line.startsWith('|---') || line.startsWith('| ---')) continue;
    const cols = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cols.length < 2) continue;
    const [purpose, runCol] = cols;
    if (!purpose || !runCol || /^i want to$/i.test(purpose)) continue;

    const matches = [...runCol.matchAll(/`(?:pnpm|npm run|yarn)\s+([a-z0-9:_-]+)(?:\s+[^`]*)?`/gi)];
    if (!matches.length) continue;

    const cleanedRun = runCol
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();

    for (const m of matches) {
      const scriptName = m[1];
      if (!scriptName || scriptName === '--filter' || scriptName === 'run' || scriptName === 'exec') continue;
      const isSingleSimpleCmd = cleanedRun === m[0];
      const entry = isSingleSimpleCmd ? purpose : `${purpose} — ${cleanedRun}`;
      const existing = docs.get(scriptName);
      if (!existing) {
        docs.set(scriptName, entry);
      } else if (!existing.includes(purpose)) {
        docs.set(scriptName, `${existing} | ${entry}`);
      }
    }
  }
  return docs;
}

/** Generic fallback descriptions for standard Node/web project scripts when no dev-dashboard.json entry exists. */
const GENERIC_SCRIPT_DOCS: Record<string, string> = {
  dev: 'Start the local development server with hot reload.',
  start: 'Start the application.',
  preview: 'Serve a production-mode preview build locally.',
  build: 'Build or type-check the project.',
  test: 'Run the test suite.',
  lint: 'Run static code linting.',
  typecheck: 'Run TypeScript type checking.',
  check: 'Run project verification checks.',
};

/** Only own keys count, so a script named like an Object.prototype member gets no generic text. */
function genericDocFor(name: string): string | undefined {
  return Object.hasOwn(GENERIC_SCRIPT_DOCS, name) ? GENERIC_SCRIPT_DOCS[name] : undefined;
}

export function classifyScript(
  name: string,
  command: string,
  docMap: Map<string, string>,
  manifestDoc?: ManifestScriptDoc,
): ScriptInfo {
  // What the command itself runs, when it is a known program (see recognize.ts).
  const recognized = recognizeCommand(command);
  const recognizedText = recognized ? `${recognized.summary}.` : undefined;
  const description =
    manifestDoc?.summary ?? docMap.get(name) ?? recognizedText ?? genericDocFor(name) ?? `Runs \`${command}\`.`;

  // Guesses for scripts the manifest does not document; a `category` in dev-dashboard.json always wins.
  let category: ScriptCategory = manifestDoc?.category ?? 'other';
  if (!manifestDoc?.category) {
    if (/^(dev|preview|start|serve)$/.test(name)) category = 'app';
    else if (/^(check|test|build|lint|typecheck|.*:smoke)$/.test(name)) category = 'quality';
    else if (/^(ship|release|deploy)$/.test(name)) category = 'release';
    else if (recognized?.category) category = recognized.category;
  }

  // The command says more than the name: `release: npm publish` is a publish, not a git push. The
  // name rules cover scripts whose command is not recognized. The manifest overrides both.
  let nameReason: ScriptSkipReason | undefined;
  if (name === 'ship' || name === 'release' || name === 'deploy') nameReason = 'gitPush';
  else if (name === 'bootstrap') nameReason = 'interactiveSetup';
  else if (/^(dev|preview|start|serve)$/.test(name)) nameReason = 'longRunningServer';

  const reason = manifestDoc?.runnable === undefined ? (recognized?.skip ?? nameReason) : undefined;
  const runnable = manifestDoc?.runnable ?? (reason === undefined);

  const supportsArgs =
    manifestDoc?.supportsArgs ??
    (Boolean(manifestDoc?.params?.length || manifestDoc?.examples?.length) || Boolean(recognized?.acceptsArgs));

  return {
    name,
    command,
    description,
    details: manifestDoc?.details,
    category,
    tool: recognized?.tool,
    runnable,
    reason,
    reasonText: manifestDoc?.reason,
    supportsArgs,
    params: typedParams(manifestDoc?.params),
    examples: manifestDoc?.examples,
  };
}

/**
 * Extracts a numeric `port: NNNN` or `PORT = ... || NNNN` from a tool's vite.config.ts or server.ts.
 */
export function detectToolPort(toolDir: string): number | undefined {
  const viteConfig = join(toolDir, 'vite.config.ts');
  if (existsSync(viteConfig)) {
    const content = readFileSync(viteConfig, 'utf8');
    const m = /port\s*:\s*(\d{3,5})/.exec(content);
    if (m) return Number(m[1]);
  }
  const serverTs = join(toolDir, 'src', 'server.ts');
  if (existsSync(serverTs)) {
    const content = readFileSync(serverTs, 'utf8');
    const m = /PORT\s*=\s*[^;\n]*?(\d{4,5})/.exec(content);
    if (m) return Number(m[1]);
  }
  return undefined;
}

function runGit(dir: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 2000,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/**
 * git runs programs named in a repository's own config (fsmonitor, hooks, content filters), so only showing the
 * state of a folder someone sent you could run them. This environment turns them off. Filters from the user's
 * own config (Git LFS, for one) still apply.
 */
function gitEnvWithoutRepoCommands(dir: string): NodeJS.ProcessEnv {
  const overrides: [string, string][] = [
    ['core.fsmonitor', 'false'],
    ['core.hooksPath', '/dev/null'],
  ];
  try {
    const filters = runGit(dir, ['config', '--show-scope', '--name-only', '--get-regexp', '^filter\\.']);
    for (const line of filters.split(/\r?\n/)) {
      const [scope, key] = [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)];
      if (scope !== 'local' && scope !== 'worktree') continue;
      const filter = key.slice(0, key.lastIndexOf('.'));
      overrides.push([`${filter}.clean`, ''], [`${filter}.process`, ''], [`${filter}.required`, 'false']);
    }
  } catch {
    // git exits with 1 when no filter is configured
  }
  // Passed as variables rather than `-c name=value`, which would split a filter name that contains "=".
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_LAZY_FETCH: '1' };
  const first = Number(env.GIT_CONFIG_COUNT) || 0;
  overrides.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${first + i}`] = key;
    env[`GIT_CONFIG_VALUE_${first + i}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(first + overrides.length);
  return env;
}

export function readGitInfo(dir: string): GitInfo | undefined {
  if (!existsSync(join(dir, '.git'))) return undefined;
  try {
    const env = gitEnvWithoutRepoCommands(dir);
    const branch = runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], env);
    const commit = runGit(dir, ['rev-parse', '--short', 'HEAD'], env);
    // Submodules have configs of their own, so git does not look inside them: a new submodule commit still
    // shows as a change, edits inside one do not. No index refresh is written back.
    const porcelain = runGit(dir, ['--no-optional-locks', 'status', '--porcelain', '--ignore-submodules=dirty'], env);
    return { branch, commit, dirty: porcelain.length > 0 };
  } catch {
    return undefined;
  }
}

/** How long a folder's git state is reused before git is asked again. */
export const GIT_INFO_MAX_AGE_MS = 5000;

/**
 * Reuses each folder's git state for a few seconds. Every state snapshot (each change, each page or
 * phone that connects, each /state request) reads it, and each read runs git four times and waits for
 * it, which holds up the whole dashboard on a large repository or on Windows. The branch and the
 * changed-files mark can lag by up to `maxAgeMs`.
 */
export class GitInfoCache {
  private readonly entries = new Map<string, { at: number; info: GitInfo | undefined }>();
  private readonly read: (dir: string) => GitInfo | undefined;
  private readonly maxAgeMs: number;
  private readonly now: () => number;

  constructor(options: { read?: (dir: string) => GitInfo | undefined; maxAgeMs?: number; now?: () => number } = {}) {
    this.read = options.read ?? readGitInfo;
    this.maxAgeMs = options.maxAgeMs ?? GIT_INFO_MAX_AGE_MS;
    this.now = options.now ?? Date.now;
  }

  get(dir: string): GitInfo | undefined {
    const now = this.now();
    const cached = this.entries.get(dir);
    if (cached && now - cached.at < this.maxAgeMs) return cached.info;
    const info = this.read(dir);
    this.entries.set(dir, { at: now, info });
    return info;
  }
}

export function discoverScripts(dir: string): ScriptInfo[] {
  const pkg = readJson<PkgJson>(join(dir, 'package.json'));
  if (!pkg?.scripts) return [];

  const manifest = loadManifest(dir);
  const commandDocsPath = manifest?.commandDocs ? join(dir, manifest.commandDocs) : undefined;
  const docMap = (commandDocsPath && readToolsDoc(commandDocsPath)) || new Map<string, string>();

  return Object.entries(pkg.scripts).map(([name, command]) =>
    classifyScript(name, command, docMap, manifest?.scripts?.[name]),
  );
}

function discoverToolDirs(dir: string, pm: 'pnpm' | 'npm' | 'yarn', relDirs: string[]): ServiceDef[] {
  const found: ServiceDef[] = [];
  for (const rel of relDirs) {
    const absTools = join(dir, rel);
    if (!existsSync(absTools)) continue;
    for (const entry of readdirSync(absTools, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const toolPath = join(absTools, entry.name);
      const toolPkg = readJson<PkgJson>(join(toolPath, 'package.json'));
      if (!toolPkg?.scripts?.dev) continue;
      const port = detectToolPort(toolPath);
      const url = port ? `http://localhost:${port}` : undefined;
      const titleHint = readHtmlTitle(toolPath);
      const pkgName = toolPkg.name || entry.name;
      const command =
        pm === 'pnpm'
          ? `pnpm --filter ${pkgName} dev`
          : pm === 'yarn'
            ? `yarn workspace ${pkgName} dev`
            : `npm --workspace ${pkgName} run dev`;
      const normRel = rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      found.push({
        id: `tool:${entry.name}`,
        kind: 'tool',
        name: pkgName,
        description: toolPkg.description || `Tool app in ${normRel}/${entry.name}`,
        command,
        cwd: dir,
        url,
        healthUrl: port ? `http://127.0.0.1:${port}` : undefined,
        port,
        titleHint,
        cmdHints: [`${normRel}/${entry.name}`],
        params: typedParams(loadManifest(toolPath)?.scripts?.dev?.params) ?? viteParams(toolPkg.scripts.dev),
      });
    }
  }
  return found;
}

/** The dev dashboard that is running: the package it comes from, and the port it listens on. */
export interface SelfDashboard {
  root: string;
  port: number;
  protocol?: 'http' | 'https';
}

/** True when two folder paths name the same place on this computer (case and slashes ignored). */
export function isSameFolder(a: string, b: string): boolean {
  const norm = (p: string) => resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

function dashboardServiceDef(
  env: EnvironmentRecord,
  pm: 'pnpm' | 'npm' | 'yarn',
  scripts: Record<string, string>,
  port: number,
  protocol: 'http' | 'https' = 'http',
): ServiceDef {
  // The script that starts this dashboard, when the package has one; the UI shows it as the command.
  const launcher = scripts.serve ? runPrefix(pm, 'serve') : scripts.dev ? runPrefix(pm, 'dev') : '';
  return {
    id: 'dashboard',
    kind: 'dashboard',
    name: `${env.name} (dashboard)`,
    description:
      'The dev dashboard serving this page. It is already running, so restart or stop it from the header.',
    command: launcher,
    cwd: env.path,
    url: `${protocol}://localhost:${port}`,
    port,
  };
}

/**
 * Services of one environment. When the environment is the folder the dashboard itself comes from,
 * the dashboard is listed as a service in place of the generic dev/start/preview servers, which would
 * point at a port nothing listens on.
 */
/** The options offered for a script that runs Vite, when the project declares none. */
function viteParams(script: string | undefined): ScriptParamDoc[] | undefined {
  const tool = script ? recognizeCommand(script)?.tool : undefined;
  if (!script || (tool !== 'vite' && tool !== 'vite preview')) return undefined;
  return typedParams([
    ...(/--host\b/.test(script) ? [] : [{ name: '--host', description: 'Listen on the network too, so other devices can open it.' }]),
    { name: '--port <n>', description: 'Listen on this port.' },
  ]);
}

/** The script a command such as `pnpm dev` or `npm run dev` runs; empty for anything else. */
function scriptRunBy(command: string): string {
  return /^(?:pnpm|yarn|npm run)(?: run)? ([\w:.-]+)$/.exec(command.trim())?.[1] ?? '';
}

export function discoverServices(env: EnvironmentRecord, self?: SelfDashboard): ServiceDef[] {
  const dir = env.path;
  if (!existsSync(dir)) return [];

  const pm = detectPackageManager(dir);
  const pkg = readJson<PkgJson>(join(dir, 'package.json'));
  const scripts = pkg?.scripts ?? {};
  const manifest = loadManifest(dir);
  const services: ServiceDef[] = [];
  const runsThisDashboard = Boolean(self && isSameFolder(dir, self.root));

  if (self && runsThisDashboard) {
    services.push(dashboardServiceDef(env, pm, scripts, self.port, self.protocol ?? 'http'));
  }

  if (manifest?.services?.length) {
    for (const svc of manifest.services) {
      services.push({
        id: svc.id,
        kind: svc.kind ?? 'dev',
        name: svc.name,
        description: svc.description,
        command: svc.command,
        cwd: dir,
        url: svc.url,
        healthUrl: svc.healthUrl ?? svc.url,
        port: svc.port,
        titleHint: svc.titleHint,
        cmdHints: svc.cmdHints,
        params:
          typedParams(svc.params ?? manifest.scripts?.[scriptRunBy(svc.command)]?.params) ??
          viteParams(readJson<PkgJson>(join(dir, 'package.json'))?.scripts?.[scriptRunBy(svc.command)]),
      });
    }
  } else if (!runsThisDashboard) {
    // Generic Node / web project auto-discovery
    const appTitle = readHtmlTitle(dir);
    if (scripts.dev) {
      const port = detectToolPort(dir) ?? 5173;
      services.push({
        id: 'dev',
        kind: 'dev',
        name: `${env.name} (dev)`,
        description: scripts.dev,
        command: runPrefix(pm, 'dev'),
        params: viteParams(scripts.dev),
        cwd: dir,
        url: `http://localhost:${port}`,
        healthUrl: `http://127.0.0.1:${port}`,
        port,
        titleHint: appTitle,
      });
    } else if (scripts.start) {
      services.push({
        id: 'start',
        kind: 'dev',
        name: `${env.name} (start)`,
        description: scripts.start,
        command: runPrefix(pm, 'start'),
        cwd: dir,
        url: 'http://localhost:3000',
        healthUrl: 'http://127.0.0.1:3000',
        port: 3000,
        titleHint: appTitle,
      });
    }
    if (scripts.preview) {
      services.push({
        id: 'preview',
        kind: 'preview',
        name: `${env.name} (preview)`,
        description: scripts.preview,
        command: runPrefix(pm, 'preview'),
        params: viteParams(scripts.preview),
        cwd: dir,
        url: 'http://localhost:4173',
        healthUrl: 'http://127.0.0.1:4173',
        port: 4173,
        titleHint: appTitle,
      });
    }
  }

  // Tool apps are listed only from the folders the manifest names in toolsDirs.
  const toolDirs = manifest?.toolsDirs ?? [];
  if (toolDirs.length) {
    const existingIds = new Set(services.map((s) => s.id));
    for (const tool of discoverToolDirs(dir, pm, toolDirs)) {
      if (!existingIds.has(tool.id)) services.push(tool);
    }
  }

  // Merge user-defined custom services for this environment
  for (const custom of env.customServices ?? []) {
    services.push(toCustomServiceDef(dir, custom));
  }

  return services;
}

function toCustomServiceDef(cwd: string, custom: CustomServiceDef): ServiceDef {
  let port: number | undefined;
  if (custom.url) {
    try {
      const parsed = new URL(custom.url);
      if (parsed.port) port = Number(parsed.port);
    } catch {
      // ignore invalid URL
    }
  }
  return {
    id: `custom:${custom.id}`,
    kind: 'custom',
    name: custom.name,
    description: custom.description || custom.command,
    command: custom.command,
    cwd,
    url: custom.url,
    healthUrl: custom.healthUrl || custom.url,
    port,
  };
}

export function inferEnvironmentName(dirPath: string): string {
  const pkg = readJson<PkgJson>(join(dirPath, 'package.json'));
  return pkg?.name || basename(dirPath) || dirPath;
}

/** The dashboard's short name: the browser tab title when it runs in its own folder, and the prefix for other projects. */
export const DASHBOARD_TITLE = 'WDD';

/**
 * The browser tab title for the primary workspace. A `title` in its dev-dashboard.json wins. The dashboard's own
 * folder gets DASHBOARD_TITLE. Any other project gets "WDD - <project name>". The UI adds the environment's name
 * when there is more than one (see tabTitle in src/title.ts).
 */
export function dashboardTitle(root: string, self?: SelfDashboard): string {
  const manifest = loadManifest(root);
  const custom = typeof manifest?.title === 'string' ? manifest.title.trim() : '';
  if (custom) return custom.slice(0, 120);
  if (self && isSameFolder(root, self.root)) return DASHBOARD_TITLE;
  return `${DASHBOARD_TITLE} - ${inferEnvironmentName(root)}`;
}
