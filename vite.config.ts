import { resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import { createDashboardApiHandler } from './server/api.ts';
import { DeviceStore } from './server/devices.ts';
import { DashboardManager } from './server/processManager.ts';
import { EnvironmentStore } from './server/store.ts';

const dashboardRoot = fileURLToPath(new URL('.', import.meta.url));
// The workspace the dashboard manages: DASHBOARD_ROOT, or the folder it was started from.
const repoRoot = resolve(process.env.DASHBOARD_ROOT || process.cwd());
const dashboardPort = Number(process.env.DASHBOARD_PORT) || 5190;

const dashboardApiPlugin = (): Plugin => ({
  name: 'dashboard-api',
  apply: 'serve',
  configureServer(server) {
    const store = new EnvironmentStore(repoRoot);
    const devices = new DeviceStore();
    const manager = new DashboardManager(store, { self: { root: dashboardRoot, port: dashboardPort } });
    const handler = createDashboardApiHandler(manager, {
      devices,
      port: dashboardPort,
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

export default defineConfig({
  root: dashboardRoot,
  plugins: [vue(), dashboardApiPlugin()],
  server: {
    host: '127.0.0.1',
    port: dashboardPort,
    fs: { allow: [repoRoot] },
  },
});
