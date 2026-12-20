import { chmodSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';

/** Headers every dashboard response carries: no sniffing, no framing, no referrer leaks. */
export function setBaseHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

/**
 * Content policy for the built UI. The UI has no inline scripts or styles and no eval, so the policy
 * can be strict. The UI cannot be framed, which stops a page from placing buttons over it.
 */
export const UI_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * Writes a file that holds secrets or identities: readable and writable by its owner only. On
 * Windows the mode bits are not enforced, so the file keeps the user profile's default access.
 */
export function writePrivateFile(path: string, text: string): void {
  writeFileSync(path, text, { encoding: 'utf8', mode: 0o600 });
  try {
    // writeFileSync sets the mode only when it creates the file, so set it on an existing one too.
    chmodSync(path, 0o600);
  } catch {
    // ignore: the file was written; some platforms do not support the mode
  }
}
