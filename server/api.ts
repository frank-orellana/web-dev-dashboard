import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConsoleManager } from './processManager.ts';
import type { CustomServiceDef } from './types.ts';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
      if (raw.length > 512_000) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Pure Node HTTP handler for `/console-api/*`.
 * Shared between Vite dev middleware and the detached standalone server.
 */
export function createConsoleApiHandler(manager: ConsoleManager) {
  return async function handleConsoleApi(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const rawUrl = req.url ?? '/';
    if (!rawUrl.startsWith('/console-api')) return false;

    const url = new URL(rawUrl, 'http://127.0.0.1');
    const path = url.pathname.replace(/^\/console-api/, '') || '/';
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      // GET /console-api/state
      if (method === 'GET' && path === '/state') {
        sendJson(res, 200, manager.getSnapshot());
        return true;
      }

      // GET /console-api/events (SSE live stream)
      if (method === 'GET' && path === '/events') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();

        const writeEvent = (payload: unknown) => {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        writeEvent({ type: 'state', state: manager.getSnapshot() });

        const unsubscribe = manager.subscribe((ev) => writeEvent(ev));
        const heartbeat = setInterval(() => {
          res.write(': ping\n\n');
        }, 20_000);
        heartbeat.unref();

        req.on('close', () => {
          clearInterval(heartbeat);
          unsubscribe();
        });
        return true;
      }

      // POST /console-api/health/refresh
      if (method === 'POST' && path === '/health/refresh') {
        await manager.refreshHealth();
        sendJson(res, 200, manager.getSnapshot());
        return true;
      }

      // POST /console-api/environments
      if (method === 'POST' && path === '/environments') {
        const body = await readBody(req);
        if (typeof body.path !== 'string' || !body.path.trim()) {
          sendJson(res, 400, { error: 'path is required' });
          return true;
        }
        const record = manager.store.add({
          name: typeof body.name === 'string' ? body.name : undefined,
          path: body.path,
          customServices: Array.isArray(body.customServices)
            ? (body.customServices as CustomServiceDef[])
            : undefined,
        });
        await manager.refreshHealth();
        sendJson(res, 201, { environment: record, state: manager.getSnapshot() });
        return true;
      }

      // PATCH / DELETE /console-api/environments/:id
      const envMatch = /^\/environments\/([^/]+)$/.exec(path);
      if (envMatch) {
        const envId = decodeURIComponent(envMatch[1]);
        if (method === 'PATCH') {
          const body = await readBody(req);
          const record = manager.store.update(envId, {
            name: typeof body.name === 'string' ? body.name : undefined,
            path: typeof body.path === 'string' ? body.path : undefined,
            customServices: Array.isArray(body.customServices)
              ? (body.customServices as CustomServiceDef[])
              : undefined,
          });
          await manager.refreshHealth();
          sendJson(res, 200, { environment: record, state: manager.getSnapshot() });
          return true;
        }
        if (method === 'DELETE') {
          manager.store.remove(envId);
          sendJson(res, 200, { state: manager.getSnapshot() });
          return true;
        }
      }

      // POST /console-api/services/:envId/:serviceId/(start|stop|restart)
      const svcMatch = /^\/services\/([^/]+)\/([^/]+)\/(start|stop|restart)$/.exec(path);
      if (method === 'POST' && svcMatch) {
        const envId = decodeURIComponent(svcMatch[1]);
        const serviceId = decodeURIComponent(svcMatch[2]);
        const action = svcMatch[3];
        const status =
          action === 'start'
            ? await manager.startService(envId, serviceId)
            : action === 'stop'
              ? await manager.stopService(envId, serviceId)
              : await manager.restartService(envId, serviceId);
        sendJson(res, 200, { status, state: manager.getSnapshot() });
        return true;
      }

      // POST /console-api/scripts/:envId/:scriptName/(run|stop)
      const scriptMatch = /^\/scripts\/([^/]+)\/([^/]+)\/(run|stop)$/.exec(path);
      if (method === 'POST' && scriptMatch) {
        const envId = decodeURIComponent(scriptMatch[1]);
        const scriptName = decodeURIComponent(scriptMatch[2]);
        const action = scriptMatch[3];
        if (action === 'run') {
          const body = await readBody(req);
          const args = typeof body.args === 'string' ? body.args : undefined;
          const runState = await manager.runScript(envId, scriptName, args);
          sendJson(res, 200, { runState, state: manager.getSnapshot() });
          return true;
        }
        const runState = await manager.stopScript(envId, scriptName);
        sendJson(res, 200, { runState, state: manager.getSnapshot() });
        return true;
      }

      // GET / DELETE /console-api/logs/:key
      const logMatch = /^\/logs\/(.+)$/.exec(path);
      if (logMatch) {
        const key = decodeURIComponent(logMatch[1]);
        if (method === 'GET') {
          sendJson(res, 200, { key, entries: manager.getLogs(key) });
          return true;
        }
        if (method === 'DELETE') {
          manager.clearLogs(key);
          sendJson(res, 200, { key, entries: [] });
          return true;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${path}` });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: message });
      return true;
    }
  };
}
