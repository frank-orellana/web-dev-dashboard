const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);

/** True when the page was opened at a name for the machine the browser is on. */
export function isLocalPage(pageHost: string): boolean {
  return !pageHost || LOCAL_HOSTS.has(pageHost);
}

/**
 * A server's address as this browser can reach it. Servers print and report `localhost`, which on another
 * device means that device, so it becomes the name this page was opened at. Opened at a local name (on the
 * host, or through `adb reverse`), or when this browser asks for localhost, it stays on localhost.
 */
export function resolveClientUrl(rawUrl: string, pageHost: string, keepLocalhost = false): string {
  if (isLocalPage(pageHost)) return rawUrl;
  try {
    const url = new URL(rawUrl);
    if (!LOCAL_HOSTS.has(url.hostname)) return rawUrl;
    // 0.0.0.0 is what a server listens on, not an address every browser opens.
    if (keepLocalhost && url.hostname !== '0.0.0.0') return rawUrl;
    url.hostname = keepLocalhost ? 'localhost' : pageHost;
    return url.toString();
  } catch {
    return rawUrl;
  }
}

export interface LinePart {
  text: string;
  /** Set when the part is a web address. */
  url?: string;
}

const URL_RE = /https?:\/\/[^\s<>"'`]+/gi;

/** Punctuation that ends a sentence or closes a bracket around an address is not part of it. */
function trimAddress(found: string): string {
  let url = found.replace(/[.,;:!?}]+$/, '');
  for (const [open, close] of [['(', ')'], ['[', ']']]) {
    while (url.endsWith(close) && url.split(close).length > url.split(open).length) {
      url = url.slice(0, -1).replace(/[.,;:!?}]+$/, '');
    }
  }
  return url;
}

/** A log line cut into plain text and web addresses. */
export function linkParts(line: string): LinePart[] {
  const parts: LinePart[] = [];
  let end = 0;
  for (const match of line.matchAll(URL_RE)) {
    const url = trimAddress(match[0]);
    if (!URL.canParse(url)) continue;
    if (match.index > end) parts.push({ text: line.slice(end, match.index) });
    parts.push({ text: url, url });
    end = match.index + url.length;
  }
  if (end < line.length) parts.push({ text: line.slice(end) });
  return parts;
}
