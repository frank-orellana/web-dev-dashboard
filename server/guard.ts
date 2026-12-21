// Who may use a local tool open to the LAN (a dev server or API that other devices reach): this PC,
// or a device paired with the dev dashboard. Tools import it as `web-dev-dashboard/guard`. The tool cookie is set
// for the host, not its port, so the browser sends it to the tools too; they check it against the same list of
// devices. It is a different secret from the one that controls the dashboard, which the browser never sends here.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { savedProtocol } from './access.ts';
import {
  TOOL_COOKIE_NAME, DeviceStore, extractBearerToken, isLocalHostHeader, isLocalRequest, parseCookie,
} from './devices.ts';

const DASHBOARD_PORT = Number(process.env.DASHBOARD_PORT) || 5190;
const devices = new DeviceStore();

/**
 * True when a browser says the request comes from a page on another host. A browser on this PC or on a paired
 * device would otherwise carry that page's request in with the user's own access. Pages on the same host may
 * call each other whatever their ports (a dev server calling its API), and so may the local names.
 */
function fromAnotherHost(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  try {
    const from = new URL(origin).hostname;
    const to = new URL(`http://${req.headers.host}`).hostname;
    return from !== to && !(isLocalHostHeader(from) && isLocalHostHeader(to));
  } catch {
    return true; // "null" and other origins without a host
  }
}

/**
 * True when a browser says another site asked for this resource without opening it as a page: an image, a
 * script, a frame or a fetch. Such a request carries no Origin when it is a GET, so `fromAnotherHost` cannot
 * see it, yet it would still run with this PC's or a paired device's access. Opening a tool from a link on
 * another site stays allowed, so a link in a chat or a README still works. Browsers that do not send
 * Sec-Fetch headers are judged by Origin alone.
 */
function embeddedByAnotherSite(req: IncomingMessage): boolean {
  if (req.headers['sec-fetch-site'] !== 'cross-site') return false;
  const opensPage = req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
  return !opensPage;
}

/**
 * True when the request may go on. Otherwise it is answered here: a page is sent to the developer
 * dashboard on the same host to pair (then open the tool again), anything else gets a 401.
 */
export function allowDevice(req: IncomingMessage, res: ServerResponse, store: DeviceStore = devices): boolean {
  if (fromAnotherHost(req) || embeddedByAnotherSite(req)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'cross_site_request' }));
    return false;
  }
  if (isLocalRequest(req.socket.remoteAddress, req.headers.host, req.socket.localAddress)) return true;
  const token = parseCookie(req.headers.cookie, TOOL_COOKIE_NAME) || extractBearerToken(req.headers.authorization);
  if (token && store.verifyToolToken(token)) return true;
  if (req.method === 'GET' && req.headers.accept?.includes('text/html')) {
    let host = 'localhost';
    try {
      host = new URL(`http://${req.headers.host ?? 'localhost'}`).hostname;
    } catch {
      // malformed Host header: fall back to localhost
    }
    res.writeHead(302, { Location: `${savedProtocol()}://${host}:${DASHBOARD_PORT}/` });
    res.end();
  } else {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `not paired: pair this device in the dev dashboard (port ${DASHBOARD_PORT})` }));
  }
  return false;
}
