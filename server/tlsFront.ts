// One port for HTTPS that also answers plain HTTP, by sending it to the same address over HTTPS. Old links,
// bookmarks and tools that still say http:// then work after HTTPS is turned on.
import http from 'node:http';
import type https from 'node:https';
import net from 'node:net';

/** The first byte of a TLS connection (a handshake record). No HTTP request starts with it. */
const TLS_HANDSHAKE = 0x16;
/** How long a new connection may stay silent before it is dropped. */
const FIRST_BYTE_TIMEOUT_MS = 10_000;

export interface TlsFront {
  /** The server to listen with. */
  server: net.Server;
  /** Ends every open connection, so close() does not wait for event streams. */
  closeAllConnections: () => void;
}

export function createTlsFront(secure: https.Server): TlsFront {
  const redirect = http.createServer((req, res) => {
    let location: string;
    try {
      // Only the host the client named, with the path it asked for.
      const host = new URL(`http://${req.headers.host}`).host;
      const url = new URL(req.url ?? '/', 'http://localhost');
      location = `https://${host}${url.pathname}${url.search}`;
    } catch {
      res.writeHead(400);
      res.end('Use https://');
      return;
    }
    res.writeHead(307, { Location: location, Connection: 'close' });
    res.end();
  });

  const open = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('error', () => socket.destroy());
    const silent = setTimeout(() => socket.destroy(), FIRST_BYTE_TIMEOUT_MS);
    // Read without starting the flow, and put the bytes back for the server that takes the connection.
    socket.once('readable', () => {
      clearTimeout(silent);
      const chunk = socket.read() as Buffer | null;
      if (!chunk) {
        socket.destroy();
        return;
      }
      socket.unshift(chunk);
      (chunk[0] === TLS_HANDSHAKE ? secure : redirect).emit('connection', socket);
    });
    socket.on('close', () => clearTimeout(silent));
  });
  // HTTP servers start their request timeout checks when they start listening, which these never do.
  server.on('listening', () => {
    secure.emit('listening');
    redirect.emit('listening');
  });
  server.on('close', () => {
    secure.close(() => {});
    redirect.close(() => {});
  });

  return {
    server,
    closeAllConnections: () => {
      for (const socket of open) socket.destroy();
    },
  };
}
