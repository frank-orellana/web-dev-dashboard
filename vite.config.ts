import { resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import { createConsoleApiHandler } from './server/api.ts';
import { DeviceStore } from './server/devices.ts';
import { ConsoleManager } from './server/processManager.ts';
import { EnvironmentStore } from './server/store.ts';

const consoleRoot = fileURLToPath(new URL('.', import.meta.url));
// The workspace the console manages: CONSOLE_ROOT, or the folder it was started from.
const repoRoot = resolve(process.env.CONSOLE_ROOT || process.cwd());
const consolePort = Number(process.env.CONSOLE_PORT) || 5190;

const consoleApiPlugin = (): Plugin => ({
  name: 'console-api',
  apply: 'serve',
  configureServer(server) {
    const store = new EnvironmentStore(repoRoot);
    const devices = new DeviceStore();
    const manager = new ConsoleManager(store, { self: { root: consoleRoot, port: consolePort } });
    const handler = createConsoleApiHandler(manager, {
      devices,
      port: consolePort,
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
      if (!req.url?.startsWith('/console-api')) return next();
      void handler(req, res);
    });

    server.httpServer?.once('close', () => {
      void manager.dispose();
    });
  },
});

export default defineConfig({
  root: consoleRoot,
  plugins: [vue(), consoleApiPlugin()],
  server: {
    host: '127.0.0.1',
    port: consolePort,
    fs: { allow: [repoRoot] },
  },
});
