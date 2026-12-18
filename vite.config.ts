import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import { createConsoleApiHandler } from './server/api.ts';
import { ConsoleManager } from './server/processManager.ts';
import { EnvironmentStore } from './server/store.ts';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

const consoleApiPlugin = (): Plugin => ({
  name: 'console-api',
  apply: 'serve',
  configureServer(server) {
    const store = new EnvironmentStore(process.env.CONSOLE_ROOT || repoRoot);
    const manager = new ConsoleManager(store);
    const handler = createConsoleApiHandler(manager);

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
  plugins: [vue(), consoleApiPlugin()],
  server: {
    port: Number(process.env.CONSOLE_PORT) || 5182,
    fs: { allow: [repoRoot] },
  },
});
