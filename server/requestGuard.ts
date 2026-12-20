import type { IncomingMessage } from 'node:http';
import { isLocalAddress, isLocalHostHeader } from './devices.ts';

export interface Refusal {
  status: number;
  error: string;
  message: string;
}

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function sameOrigin(origin: string, host: string | undefined): boolean {
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    // "null" and other malformed origins are never the dashboard's own origin
    return false;
  }
}

function hasBody(req: IncomingMessage): boolean {
  return (req.headers['content-length'] ?? '0') !== '0' || req.headers['transfer-encoding'] !== undefined;
}

/**
 * Refuses a request from this machine that is addressed by a name other than localhost, 127.0.0.1
 * or [::1]. Such a request is a page on another domain rebinding its name to this machine.
 */
export function refuseForeignHost(req: IncomingMessage, remoteAddress: string | undefined): Refusal | undefined {
  if (isLocalAddress(remoteAddress) && !isLocalHostHeader(req.headers.host)) {
    return {
      status: 403,
      error: 'foreign_host',
      message: 'Open the dashboard at localhost, 127.0.0.1 or [::1].',
    };
  }
  return undefined;
}

/**
 * Refuses requests that a web page on another site could send through the user's browser.
 *
 * A page can send a cross-site POST without any preflight when its body is text/plain or a form.
 * Browsers always send Origin on such requests, so an Origin that is not this dashboard's own host
 * is refused. Body requests must also be application/json, which a cross-site page cannot send
 * without a preflight that this server never answers.
 */
export function refuseCrossSite(req: IncomingMessage): Refusal | undefined {
  const origin = req.headers.origin;
  if (origin !== undefined && !sameOrigin(origin, req.headers.host)) {
    return {
      status: 403,
      error: 'cross_site_request',
      message: 'Requests from another site are refused. Use the dashboard from its own address.',
    };
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    return {
      status: 403,
      error: 'cross_site_request',
      message: 'Requests from another site are refused. Use the dashboard from its own address.',
    };
  }
  const method = (req.method ?? 'GET').toUpperCase();
  if (BODY_METHODS.has(method) && hasBody(req)) {
    const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') {
      return {
        status: 415,
        error: 'unsupported_media_type',
        message: 'Send the request body as application/json.',
      };
    }
  }
  return undefined;
}
