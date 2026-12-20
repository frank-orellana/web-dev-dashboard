// Reads what a package.json script does from the command it runs, so most scripts need no
// dev-dashboard.json entry. Each step of a `&&` chain is matched by its program and, for some
// programs, its first word (`vite build`, `prisma migrate`). Unknown programs are left alone, and
// those scripts keep their generic description.
import type { ScriptCategory, ScriptSkipReason } from './types.ts';

export interface CommandRecognition {
  /** The program the command starts, e.g. "vite" or "node". */
  tool: string;
  /** One sentence on what the command does, without a final full stop. */
  summary: string;
  category?: ScriptCategory;
  /** Why the dashboard should not run the command as a one-shot task. */
  skip?: ScriptSkipReason;
  /** Whether extra CLI arguments can be passed on to the program. */
  acceptsArgs: boolean;
}

interface Rule {
  summary: string;
  category?: ScriptCategory;
  /** Keeps running until stopped, like a dev server or a watcher. */
  longRunning?: boolean;
  /** Publishes, pushes or deploys. */
  publishes?: boolean;
  /** Asks questions in the terminal. */
  interactive?: boolean;
  /** Replaces parts of the rule when one of these exact words appears in the arguments. */
  withArg?: Record<string, Partial<Rule>>;
}

// Keys are a program name, or a program name and its first word. The first word wins when both exist.
const RULE_LIST: [string, Rule][] = [
  // Dev servers, bundlers and frameworks
  ['vite', { summary: 'Starts the Vite dev server with hot reload', category: 'app', longRunning: true }],
  ['vite build', { summary: 'Builds the app for production with Vite', category: 'app' }],
  ['vite preview', { summary: 'Serves the production build locally with Vite', category: 'app', longRunning: true }],
  ['next', { summary: 'Starts the Next.js dev server', category: 'app', longRunning: true }],
  ['next start', { summary: 'Serves the production build with Next.js', category: 'app', longRunning: true }],
  ['next build', { summary: 'Builds the Next.js app for production', category: 'app' }],
  ['next lint', { summary: 'Lints the project with the Next.js ESLint setup', category: 'quality' }],
  ['nuxt', { summary: 'Starts the Nuxt dev server', category: 'app', longRunning: true }],
  ['nuxi', { summary: 'Starts the Nuxt dev server', category: 'app', longRunning: true }],
  ['nuxt build', { summary: 'Builds the Nuxt app for production', category: 'app' }],
  ['nuxi build', { summary: 'Builds the Nuxt app for production', category: 'app' }],
  ['astro', { summary: 'Starts the Astro dev server', category: 'app', longRunning: true }],
  ['astro build', { summary: 'Builds the Astro site', category: 'app' }],
  ['astro preview', { summary: 'Serves the built Astro site locally', category: 'app', longRunning: true }],
  ['astro check', { summary: 'Type-checks Astro components', category: 'quality' }],
  ['ng serve', { summary: 'Starts the Angular dev server', category: 'app', longRunning: true }],
  ['ng build', { summary: 'Builds the Angular app', category: 'app' }],
  ['ng test', { summary: 'Runs Angular unit tests', category: 'quality' }],
  ['ng lint', { summary: 'Lints the Angular project', category: 'quality' }],
  ['webpack', { summary: 'Bundles the app with webpack', category: 'app' }],
  ['webpack serve', { summary: 'Starts the webpack dev server with hot reload', category: 'app', longRunning: true }],
  ['webpack-dev-server', { summary: 'Starts the webpack dev server with hot reload', category: 'app', longRunning: true }],
  ['parcel build', { summary: 'Bundles the app with Parcel', category: 'app' }],
  ['parcel serve', { summary: 'Starts the Parcel dev server', category: 'app', longRunning: true }],
  ['parcel watch', { summary: 'Bundles the app with Parcel and rebuilds on change', category: 'app', longRunning: true }],
  ['remix dev', { summary: 'Starts the Remix dev server', category: 'app', longRunning: true }],
  ['remix build', { summary: 'Builds the Remix app for production', category: 'app' }],
  ['esbuild', { summary: 'Bundles code with esbuild', category: 'app', withArg: {
    '--watch': { summary: 'Bundles code with esbuild and rebuilds on change', longRunning: true },
    '--serve': { summary: 'Serves and rebuilds code with esbuild', longRunning: true },
  } }],
  ['tsup', { summary: 'Bundles the package with tsup', category: 'app', withArg: {
    '--watch': { summary: 'Bundles the package with tsup and rebuilds on change', longRunning: true },
  } }],
  ['rollup', { summary: 'Bundles code with Rollup', category: 'app', withArg: {
    '--watch': { summary: 'Bundles code with Rollup and rebuilds on change', longRunning: true },
    '-w': { summary: 'Bundles code with Rollup and rebuilds on change', longRunning: true },
  } }],
  ['unbuild', { summary: 'Builds the package with unbuild', category: 'app' }],
  ['serve', { summary: 'Serves a folder over HTTP', category: 'app', longRunning: true }],
  ['http-server', { summary: 'Serves a folder over HTTP', category: 'app', longRunning: true }],
  ['live-server', { summary: 'Serves a folder over HTTP with live reload', category: 'app', longRunning: true }],
  ['json-server', { summary: 'Serves a JSON file as a REST API', category: 'app', longRunning: true }],
  ['nodemon', { summary: 'Runs a script and restarts it when files change', category: 'app', longRunning: true }],
  ['wrangler dev', { summary: 'Starts a local Cloudflare Worker', category: 'app', longRunning: true }],
  ['firebase emulators:start', { summary: 'Starts the Firebase emulators', category: 'app', longRunning: true }],
  ['vercel dev', { summary: 'Starts the Vercel dev server', category: 'app', longRunning: true }],
  ['vercel build', { summary: 'Builds the Vercel output locally', category: 'app' }],
  ['netlify dev', { summary: 'Starts the Netlify dev server', category: 'app', longRunning: true }],
  ['netlify build', { summary: 'Builds the Netlify site locally', category: 'app' }],

  // TypeScript, linting and formatting
  ['tsc', { summary: 'Compiles TypeScript', category: 'app', withArg: {
    '--noEmit': { summary: 'Type-checks TypeScript without writing files', category: 'quality' },
    '--watch': { summary: 'Compiles TypeScript and recompiles on change', longRunning: true },
    '-w': { summary: 'Compiles TypeScript and recompiles on change', longRunning: true },
  } }],
  ['vue-tsc', { summary: 'Type-checks Vue and TypeScript sources', category: 'quality', withArg: {
    '--watch': { summary: 'Type-checks Vue and TypeScript and rechecks on change', longRunning: true },
    '-w': { summary: 'Type-checks Vue and TypeScript and rechecks on change', longRunning: true },
  } }],
  ['svelte-check', { summary: 'Type-checks Svelte components and TypeScript', category: 'quality', withArg: {
    '--watch': { summary: 'Type-checks Svelte components and rechecks on change', longRunning: true },
  } }],
  ['eslint', { summary: 'Lints the code with ESLint', category: 'quality', withArg: {
    '--fix': { summary: 'Lints the code with ESLint and fixes what it can' },
  } }],
  ['prettier', { summary: 'Formats files with Prettier', category: 'quality', withArg: {
    '--check': { summary: 'Checks formatting with Prettier' },
    '-c': { summary: 'Checks formatting with Prettier' },
  } }],
  ['biome', { summary: 'Runs Biome', category: 'quality' }],
  ['biome check', { summary: 'Lints and checks code with Biome', category: 'quality' }],
  ['biome lint', { summary: 'Lints code with Biome', category: 'quality' }],
  ['biome format', { summary: 'Formats code with Biome', category: 'quality' }],
  ['biome ci', { summary: 'Checks code with Biome in CI mode', category: 'quality' }],
  ['oxlint', { summary: 'Lints the code with oxlint', category: 'quality' }],
  ['stylelint', { summary: 'Lints stylesheets with Stylelint', category: 'quality' }],
  ['commitlint', { summary: 'Checks commit messages against the convention', category: 'quality' }],
  ['knip', { summary: 'Finds unused files, exports and dependencies', category: 'quality' }],
  ['depcheck', { summary: 'Finds unused and missing dependencies', category: 'quality' }],

  // Tests
  ['vitest', { summary: 'Runs unit tests with Vitest', category: 'quality', withArg: {
    '--watch': { summary: 'Runs unit tests with Vitest and reruns them on change', longRunning: true },
  } }],
  ['jest', { summary: 'Runs tests with Jest', category: 'quality' }],
  ['mocha', { summary: 'Runs tests with Mocha', category: 'quality' }],
  ['ava', { summary: 'Runs tests with AVA', category: 'quality' }],
  ['playwright', { summary: 'Runs end-to-end tests with Playwright', category: 'quality' }],
  ['playwright test', { summary: 'Runs end-to-end tests with Playwright', category: 'quality' }],
  ['playwright show-report', { summary: 'Serves the Playwright test report', category: 'quality', longRunning: true }],
  ['playwright install', { summary: 'Installs the Playwright browsers', category: 'other' }],
  ['cypress run', { summary: 'Runs Cypress end-to-end tests', category: 'quality' }],
  ['cypress open', { summary: 'Opens the Cypress test runner', category: 'quality', longRunning: true }],

  // Performance
  ['lighthouse', { summary: 'Runs a Lighthouse audit', category: 'perf' }],
  ['size-limit', { summary: 'Checks bundle sizes against the limits', category: 'perf' }],
  ['autocannon', { summary: 'Runs an HTTP load test', category: 'perf' }],
  ['k6 run', { summary: 'Runs a k6 load test', category: 'perf' }],
  ['artillery run', { summary: 'Runs an Artillery load test', category: 'perf' }],

  // Styles and assets
  ['sass', { summary: 'Compiles Sass stylesheets', category: 'assets', withArg: {
    '--watch': { summary: 'Compiles Sass stylesheets and recompiles on change', longRunning: true },
  } }],
  ['tailwindcss', { summary: 'Builds Tailwind CSS', category: 'assets', withArg: {
    '--watch': { summary: 'Builds Tailwind CSS and rebuilds on change', longRunning: true },
    '-w': { summary: 'Builds Tailwind CSS and rebuilds on change', longRunning: true },
  } }],
  ['postcss', { summary: 'Processes CSS with PostCSS', category: 'assets' }],
  ['svgo', { summary: 'Optimizes SVG files', category: 'assets' }],
  ['imagemin', { summary: 'Compresses images', category: 'assets' }],

  // Data and code generation
  ['prisma', { summary: 'Runs the Prisma CLI', category: 'other' }],
  ['prisma generate', { summary: 'Generates the Prisma client', category: 'other' }],
  ['prisma migrate', { summary: 'Applies or creates database migrations', category: 'data', withArg: {
    dev: { summary: 'Creates and applies a development migration (asks for a name)', interactive: true },
  } }],
  ['prisma db', { summary: 'Pushes the schema to the database or seeds it', category: 'data' }],
  ['prisma studio', { summary: 'Opens Prisma Studio, a database browser', category: 'data', longRunning: true }],
  ['drizzle-kit studio', { summary: 'Opens Drizzle Studio, a database browser', category: 'data', longRunning: true }],
  ['graphql-codegen', { summary: 'Generates code from a GraphQL schema', category: 'other' }],
  ['openapi-typescript', { summary: 'Generates TypeScript types from an OpenAPI spec', category: 'other' }],

  // Setup and cleanup
  ['husky', { summary: 'Installs the git hooks', category: 'other' }],
  ['rimraf', { summary: 'Deletes files or folders', category: 'other' }],
  ['rm', { summary: 'Deletes files or folders', category: 'other' }],
  ['del-cli', { summary: 'Deletes files or folders', category: 'other' }],

  // Publishing and deploying: recognized so they are never run from the dashboard
  ['git push', { summary: 'Pushes commits to a git remote', category: 'release', publishes: true }],
  ['npm publish', { summary: 'Publishes the package to the npm registry', category: 'release', publishes: true }],
  ['pnpm publish', { summary: 'Publishes the package to the npm registry', category: 'release', publishes: true }],
  ['yarn publish', { summary: 'Publishes the package to the npm registry', category: 'release', publishes: true }],
  ['changeset publish', { summary: 'Publishes the packages that have changesets', category: 'release', publishes: true }],
  ['changeset version', { summary: 'Applies pending version bumps and changelog entries', category: 'release' }],
  ['release-it', { summary: 'Creates a release and publishes it', category: 'release', publishes: true }],
  ['semantic-release', { summary: 'Creates a release and publishes it', category: 'release', publishes: true }],
  ['gh release', { summary: 'Creates a GitHub release', category: 'release', publishes: true }],
  ['vercel', { summary: 'Deploys to Vercel', category: 'release', publishes: true }],
  ['netlify deploy', { summary: 'Deploys to Netlify', category: 'release', publishes: true }],
  ['firebase deploy', { summary: 'Deploys to Firebase', category: 'release', publishes: true }],
  ['wrangler deploy', { summary: 'Deploys to Cloudflare', category: 'release', publishes: true }],
  ['wrangler publish', { summary: 'Deploys to Cloudflare', category: 'release', publishes: true }],
];

const RULES = new Map<string, Rule>(RULE_LIST);

const PRIORITY: ScriptSkipReason[] = ['gitPush', 'publish', 'interactive', 'longRunningServer'];

function exeName(token: string): string {
  const base = token.split(/[\\/]/).pop() ?? token;
  return base.toLowerCase().replace(/\.(cmd|exe|bat|ps1|js|cjs|mjs|ts)$/, '');
}

function stripQuotes(token: string): string {
  return token.replace(/^(["'])(.*)\1$/, '$2');
}

/** Drops the wrappers that only set up the environment or hand over to another program. */
function unwrap(tokens: string[]): string[] {
  let rest = tokens;
  for (let guard = 0; guard < 8 && rest.length; guard++) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0])) {
      rest = rest.slice(1);
      continue;
    }
    const exe = exeName(rest[0]);
    const sub = rest[1];
    if (exe === 'cross-env' || exe === 'cross-env-shell' || exe === 'env') {
      rest = rest.slice(1);
    } else if (exe === 'npx' || exe === 'bunx') {
      rest = dropFlags(rest.slice(1));
    } else if ((exe === 'pnpm' || exe === 'yarn' || exe === 'npm') && (sub === 'exec' || sub === 'dlx')) {
      rest = dropFlags(rest.slice(2));
    } else if (exe === 'dotenv') {
      const dashes = rest.indexOf('--');
      rest = dashes >= 0 ? rest.slice(dashes + 1) : rest.slice(1);
    } else {
      break;
    }
  }
  return rest;
}

function dropFlags(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length && tokens[i].startsWith('-')) i++;
  return tokens.slice(i);
}

function ruleFor(exe: string, args: string[]): Rule | undefined {
  const sub = args.find((a) => !a.startsWith('-'));
  const specific = sub ? RULES.get(`${exe} ${sub}`) : undefined;
  return specific ?? RULES.get(exe);
}

function withArgs(rule: Rule, args: string[]): Rule {
  let merged = rule;
  for (const arg of args) {
    if (rule.withArg && Object.hasOwn(rule.withArg, arg)) {
      merged = { ...merged, ...rule.withArg[arg] };
    }
  }
  return merged;
}

/** node, tsx and ts-node run whatever file they are given, so the file name decides the rest. */
function recognizeNode(exe: string, args: string[]): Rule | undefined {
  if (exe === 'node' && args.includes('--test')) {
    return { summary: 'Runs tests with the Node.js test runner', category: 'quality' };
  }
  const watch = args.includes('--watch') || args[0] === 'watch';
  const file = args.find((a) => !a.startsWith('-') && a !== 'watch');
  if (!file) return undefined;
  if (watch) return { summary: `Runs ${file} and restarts it when files change`, longRunning: true };
  const looksLikeCheck = /smoke|test|check|seed|build|migrate|generate|lint/i.test(file);
  if (!looksLikeCheck && /(^|[\\/.\-_])(server|serve|standalone|listen)([\\/.\-_]|$)/i.test(file)) {
    return { summary: `Runs the server in ${file}`, longRunning: true };
  }
  return { summary: `Runs ${file} with Node.js` };
}

function toRecognition(rule: Rule, tool: string): CommandRecognition {
  const skip: ScriptSkipReason | undefined = rule.publishes
    ? tool === 'git' ? 'gitPush' : 'publish'
    : rule.interactive
      ? 'interactive'
      : rule.longRunning
        ? 'longRunningServer'
        : undefined;
  return {
    tool,
    summary: rule.summary,
    category: rule.category ?? (rule.publishes ? 'release' : undefined),
    skip,
    acceptsArgs: !rule.publishes,
  };
}

function recognizeStep(tokens: string[]): CommandRecognition | undefined {
  const [head, ...args] = tokens;
  if (!head) return undefined;
  const exe = exeName(head);
  if (exe === 'node' || exe === 'tsx' || exe === 'ts-node') {
    const rule = recognizeNode(exe, args);
    return rule ? toRecognition(rule, exe) : undefined;
  }
  const rule = ruleFor(exe, args);
  return rule ? toRecognition(withArgs(rule, args), exe) : undefined;
}

/**
 * Describes a package.json command from the programs it runs. A `&&` chain is described step by
 * step; unknown steps are skipped. Returns undefined when no step is recognized.
 */
export function recognizeCommand(command: string): CommandRecognition | undefined {
  const steps: CommandRecognition[] = [];
  for (const segment of command.split(/&&|\|\||;|\|/)) {
    const tokens = unwrap(segment.trim().split(/\s+/).filter(Boolean).map(stripQuotes));
    const step = recognizeStep(tokens);
    if (step) steps.push(step);
  }
  if (!steps.length) return undefined;

  const skip = PRIORITY.find((reason) => steps.some((s) => s.skip === reason));
  const publishes = steps.some((s) => s.skip === 'gitPush' || s.skip === 'publish');
  return {
    tool: steps[0].tool,
    summary: steps
      .map((s, i) => (i === 0 ? s.summary : `${s.summary.charAt(0).toLowerCase()}${s.summary.slice(1)}`))
      .join(', then '),
    category: publishes ? 'release' : steps.find((s) => s.category)?.category,
    skip,
    // Arguments go to the last step of a chain.
    acceptsArgs: steps[steps.length - 1].acceptsArgs,
  };
}
