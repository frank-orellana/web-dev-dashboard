import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import { AccessController, validateTls } from './server/access.ts';
import { createDashboardApiHandler } from './server/api.ts';
import { DeviceStore } from './server/devices.ts';
import { DashboardManager } from './server/processManager.ts';
import { findFreePort } from './server/launch.ts';
import { EnvironmentStore } from './server/store.ts';

const dashboardRoot = fileURLToPath(new URL('.', import.meta.url));
// The workspace the dashboard manages: DASHBOARD_ROOT, or the folder it was started from.
const repoRoot = resolve(process.env.DASHBOARD_ROOT || process.cwd());

/**
 * `pnpm dev` keeps its registered folders, paired devices and network access settings in a hidden folder of
 * this checkout (.dev-data/), so it never reads or writes the live ones in ~/.web-dev-dashboard/. A DASHBOARD_*
 * variable set by hand still wins. The variables are also inherited by the processes the dashboard starts, so
 * tools those processes run read the same files.
 */
function useDevDataFolder(): void {
  const folder = resolve(dashboardRoot, '.dev-data');
  process.env.DASHBOARD_ENVIRONMENTS ??= join(folder, 'environments.json');
  process.env.DASHBOARD_DEVICES ??= join(folder, 'devices.json');
  process.env.DASHBOARD_ACCESS ??= join(folder, 'access.json');
}

const dashboardApiPlugin = (dashboardPort: number, access: AccessController): Plugin => ({
  name: 'dashboard-api',
  apply: 'serve',
  configureServer(server) {
    const store = new EnvironmentStore(repoRoot);
    const devices = new DeviceStore();
    const manager = new DashboardManager(store, { self: { root: dashboardRoot, port: dashboardPort } });
    const handler = createDashboardApiHandler(manager, {
      devices,
      port: dashboardPort,
      access,
      onRestart: async () => {
        await manager.dispose();
        await server.restart();
      },
      onStop: async () => {
        await manager.dispose();
        await server.close();
        process.exit(0);
      },
    });

    server.middlewares.use((req, res, next) => {
      if (!req.url?.startsWith('/dashboard-api')) return next();
      void handler(req, res);
    });

    server.httpServer?.once('close', () => {
      void manager.dispose();
    });
  },
});

export default defineConfig(async ({ command }) => {
  // `pnpm dev` never joins another dashboard: it runs this checkout's code on the next free port when the
  // default one is busy. The port is also written to DASHBOARD_PORT for the processes the dashboard starts.
  let port = Number(process.env.DASHBOARD_PORT) || 5190;
  // Network access (the Devices tab) decides the address and HTTPS. A restart re-reads it, so this runs again.
  useDevDataFolder();
  const access = new AccessController();
  const running = access.running;
  // HTTPS is read only when serving: a build must not fail because a saved certificate file is missing.
  let https: { cert: Buffer; key: Buffer } | undefined;
  if (command === 'serve') {
    const problem = access.problem();
    if (problem) throw new Error(`Cannot start the dev dashboard: ${problem}`);
    if (running.tls) {
      // A bad certificate stops the start, as it does for the standalone server, rather than serving plain HTTP.
      validateTls(running.tls);
      https = { cert: readFileSync(running.tls.certFile), key: readFileSync(running.tls.keyFile) };
    }
    // A restart re-runs this config while the old server still holds the port, so the port this process chose
    // is kept rather than probed again. The new server then listens on the same port.
    if (process.env.DASHBOARD_DEV_PORT) {
      port = Number(process.env.DASHBOARD_DEV_PORT);
    } else {
      const free = await findFreePort(port);
      if (free !== port) console.log(`Port ${port} is in use. The dev dashboard starts on port ${free} instead.`);
      port = free;
      process.env.DASHBOARD_DEV_PORT = String(port);
    }
    process.env.DASHBOARD_PORT = String(port);
  }
  return {
    root: dashboardRoot,
    plugins: [vue(), dashboardApiPlugin(port, access)],
    server: {
      host: running.host,
      port,
      strictPort: true,
      https,
      fs: { allow: [repoRoot] },
    },
  };
});
