import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readHtmlTitle } from './externalDiscovery.ts';
import type {
  CustomServiceDef,
  EnvironmentRecord,
  GitInfo,
  ScriptCategory,
  ScriptInfo,
  ScriptSkipReason,
  ServiceDef,
} from './types.ts';

interface PkgJson {
  name?: string;
  description?: string;
  scripts?: Record<string, string>;
}

function readJson<T>(filePath: string): T | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return undefined;
  }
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
 * Extracts script descriptions from a markdown table in docs/TOOLS.md.
 * Combines the purpose column with any extra notes from the run column.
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

    // Find every `pnpm <script>` mention in the run column.
    const matches = [...runCol.matchAll(/`pnpm\s+([a-z0-9:_-]+)(?:\s+[^`]*)?`/gi)];
    if (!matches.length) continue;

    // Clean any markdown links in the run column and extract extra notes beyond the bare command.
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

const FALLBACK_SCRIPT_DOCS: Record<string, string> = {
  bootstrap:
    'One-time setup for a new computer: installs workspace dependencies, Playwright Chromium, and initial configuration.',
  console:
    'Start the local developer console web app (manages dev, preview, tools, health checks, scripts, and other local repos).',
  dev:
    'Start the web app (Vite with hot reload) and local Cloudflare Worker API together. Code edits reload automatically.',
  start: 'Start the application.',
  preview:
    'Automatically rebuilds the production-optimized preview bundle into apps/web/.perf/preview on every start (no hot reload) and serves it with the local API Worker. Restart after code changes to rebuild.',
  'preview:smoke':
    'Run the Playwright smoke test against a running preview server and local API (append the port if not 4173). Requires Playwright Chromium.',
  build:
    'Type-check every workspace package and build the production web bundle into apps/web/dist (also runs brand checks).',
  test: 'Run all unit tests across every workspace package.',
  check:
    'Run type-checks and unit tests for every project (under a minute). Pass --full to also run the production web build and smoke test.',
  ship:
    'Pull with rebase, run pnpm check, and push committed changes to the remote. Requires a clean working tree.',
  bench:
    'Run headless Playwright performance benchmarks and capture screenshots into apps/web/.perf. Useful flags: --against main~3, --menu, --serve, --results.',
  shot:
    'Capture a clean screenshot without menus into apps/web/.perf. Example args: cockpit, --at 950,700 --away 60 --up 35, --aircraft, --preset, --season, --map.',
  prof:
    'Profile one scene for CPU hotspots, GC, textures, and mesh counts (e.g. args: flight). Outputs to apps/web/.perf.',
  stats:
    'Inspect telemetry statistics (frame rates, aircraft loading, errors, controllers) from the local API, or pass --remote for production.',
  'db:pull': 'Copy the production D1 database into your local dev database.',
  'controllers:export': 'Export the local controller database into the repository for shipping (see docs/CONTROLLER_DB.md).',
  'controllers:sdl-names': 'Import controller names from SDL GameControllerDB into the controller dataset.',
  models: 'Rebuild aircraft 3D models via the asset pipeline. Requires Blender installed.',
  trees: 'Rebuild tree 3D models and billboards via the asset pipeline. Requires Blender installed.',
  desktop:
    'Launch the unpackaged Electron desktop prototype from apps/desktop/dist. Does not rebuild automatically — run desktop:build first after web changes.',
  'desktop:build':
    'Build the web app in preview mode into apps/desktop/dist for the Electron desktop prototype. Run this before pnpm desktop after web changes.',
  'desktop:windows':
    'Build the offline web bundle, verify brand assets, and assemble a standalone Windows test folder under apps/desktop/.perf/windows-*/.',
  'desktop:smoke':
    'Run the automated Electron desktop smoke test with a temporary profile (checks API, sandbox, flight, and audio). Needs the local API running.',
  android:
    'Rebuild apps/web/dist in Android offline mode, run brand checks, sync Capacitor, and assemble a debug APK. Requires JDK 21 and Android SDK.',
  'android:smoke':
    'Run the Playwright WebView smoke test against an attached Android device (pass the adb device SERIAL as an argument).',
};

const ARGS_SUPPORTED = new Set([
  'check',
  'bench',
  'shot',
  'prof',
  'stats',
  'preview:smoke',
  'android:smoke',
  'test',
  'build',
]);

export function classifyScript(
  name: string,
  command: string,
  docMap: Map<string, string>,
): ScriptInfo {
  const fromDocs = docMap.get(name);
  const fallback = FALLBACK_SCRIPT_DOCS[name];
  const description =
    fallback && fromDocs && !fromDocs.includes('—')
      ? fallback
      : (fromDocs ?? fallback ?? `Runs \`${command}\`.`);

  let category: ScriptCategory = 'other';
  if (/^(dev|preview|start|console|desktop|android)/.test(name)) category = 'app';
  else if (/^(check|test|build|lint|typecheck|.*:smoke)$/.test(name)) category = 'quality';
  else if (/^(bench|shot|prof|stats)$/.test(name)) category = 'perf';
  else if (/^(models|trees)/.test(name)) category = 'assets';
  else if (/^(db:|controllers:)/.test(name)) category = 'data';
  else if (/^(ship|bootstrap|release|deploy)/.test(name)) category = 'release';

  let runnable = true;
  let reason: ScriptSkipReason | undefined;

  if (name === 'ship') {
    runnable = false;
    reason = 'gitPush';
  } else if (name === 'bootstrap') {
    runnable = false;
    reason = 'interactiveSetup';
  } else if (name === 'dev' || name === 'preview' || name === 'console') {
    runnable = false;
    reason = 'longRunningServer';
  }

  return {
    name,
    command,
    description,
    category,
    runnable,
    reason,
    supportsArgs: ARGS_SUPPORTED.has(name),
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

export function readGitInfo(dir: string): GitInfo | undefined {
  if (!existsSync(join(dir, '.git'))) return undefined;
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const porcelain = execFileSync('git', ['status', '--porcelain'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return { branch, commit, dirty: porcelain.length > 0 };
  } catch {
    return undefined;
  }
}

export function discoverScripts(dir: string): ScriptInfo[] {
  const pkg = readJson<PkgJson>(join(dir, 'package.json'));
  if (!pkg?.scripts) return [];

  const toolsDocPath = join(dir, 'docs', 'TOOLS.md');
  const docMap = existsSync(toolsDocPath)
    ? parseToolsDoc(readFileSync(toolsDocPath, 'utf8'))
    : new Map<string, string>();

  return Object.entries(pkg.scripts).map(([name, command]) =>
    classifyScript(name, command, docMap),
  );
}

export function discoverServices(env: EnvironmentRecord): ServiceDef[] {
  const dir = env.path;
  if (!existsSync(dir)) return [];

  const pm = detectPackageManager(dir);
  const pkg = readJson<PkgJson>(join(dir, 'package.json'));
  const scripts = pkg?.scripts ?? {};
  const services: ServiceDef[] = [];

  const isFlightRepo =
    existsSync(join(dir, 'apps', 'web', 'package.json')) &&
    existsSync(join(dir, 'apps', 'server', 'package.json'));

  if (isFlightRepo) {
    const webTitle = readHtmlTitle(join(dir, 'apps', 'web'));
    if (scripts.dev) {
      services.push({
        id: 'dev',
        kind: 'dev',
        name: 'Development Environment',
        description: 'Web app (Vite hot reload) + local API Worker. Code edits reload automatically.',
        command: runPrefix(pm, 'dev'),
        cwd: dir,
        url: 'http://localhost:5173',
        healthUrl: 'http://127.0.0.1:5173',
        port: 5173,
        titleHint: webTitle,
        cmdHints: ['apps/web', 'vite'],
      });
    }
    if (scripts.preview) {
      services.push({
        id: 'preview',
        kind: 'preview',
        name: 'Preview Build',
        description:
          'Rebuilds the production-optimized preview bundle (apps/web/.perf/preview) on every start, with no hot reload, and serves it with the local API Worker. Restart to pick up new changes.',
        command: runPrefix(pm, 'preview'),
        cwd: dir,
        url: 'http://localhost:4173',
        healthUrl: 'http://127.0.0.1:4173',
        port: 4173,
        titleHint: webTitle,
        cmdHints: ['vite', 'preview'],
      });
    }
    services.push({
      id: 'api',
      kind: 'api',
      name: 'Local API Worker',
      description: 'Local Cloudflare Worker API (:8787) shared by dev, preview, desktop prototype, and tool apps.',
      command: 'pnpm --filter @f-light/server dev',
      cwd: dir,
      url: 'http://127.0.0.1:8787/v1/health',
      healthUrl: 'http://127.0.0.1:8787/v1/health',
      port: 8787,
      cmdHints: ['wrangler'],
    });

    // Auto-discover apps/tools/* (excluding console itself)
    const toolsDir = join(dir, 'apps', 'tools');
    if (existsSync(toolsDir)) {
      for (const entry of readdirSync(toolsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'console') continue;
        const toolPath = join(toolsDir, entry.name);
        const toolPkg = readJson<PkgJson>(join(toolPath, 'package.json'));
        if (!toolPkg?.scripts?.dev) continue;
        const port = detectToolPort(toolPath);
        const url = port ? `http://localhost:${port}` : undefined;
        const titleHint = readHtmlTitle(toolPath);
        services.push({
          id: `tool:${entry.name}`,
          kind: 'tool',
          name: toolPkg.name || entry.name,
          description: toolPkg.description || `Tool app in apps/tools/${entry.name}`,
          command: `pnpm --filter ${toolPkg.name || entry.name} dev`,
          cwd: dir,
          url,
          healthUrl: port ? `http://127.0.0.1:${port}` : undefined,
          port,
          titleHint,
          cmdHints: [`apps/tools/${entry.name}`],
        });
      }
    }
  } else {
    // Generic Node / web project registered from elsewhere on the computer
    const appTitle = readHtmlTitle(dir);
    if (scripts.dev) {
      const port = detectToolPort(dir) ?? 5173;
      services.push({
        id: 'dev',
        kind: 'dev',
        name: `${env.name} (dev)`,
        description: scripts.dev,
        command: runPrefix(pm, 'dev'),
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
        cwd: dir,
        url: 'http://localhost:4173',
        healthUrl: 'http://127.0.0.1:4173',
        port: 4173,
        titleHint: appTitle,
      });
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
