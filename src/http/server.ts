import * as net from 'net';
import { HttpParser } from './parser';
import { Router } from './router';
import { buildResponse, buildErrorResponse } from './responseWriter';

export interface ServerOptions {
  port: number;
  host?: string;
}

export function createHttpServer(router: Router, options: ServerOptions): net.Server {
  const server = net.createServer((socket) => {
    handleConnection(socket, router);
  });

  server.on('error', (err) => {
    // Bubble server-level errors (e.g. EADDRINUSE) to the process
    process.stderr.write(`[server] error: ${err.message}\n`);
  });

  return server;
}

function handleConnection(socket: net.Socket, router: Router): void {
  const parser = new HttpParser();

  socket.on('data', (chunk: Buffer) => {
    // One segment can carry a fragment of a request or several pipelined ones.
    // Loop until we need more bytes.
    let result = parser.feed(chunk);

    while (result !== null) {
      if ('error' in result) {
        // Protocol error: write the appropriate HTTP error and close
        socket.write(buildErrorResponse(result.error));
        socket.end();
        return;
      }

      const { request } = result;

      // HTTP/1.1 defaults to keep-alive; HTTP/1.0 defaults to close.
      const connHeader = request.headers.get('connection')?.toLowerCase();
      const keepAlive =
        (request.version === 'HTTP/1.1' && connHeader !== 'close') ||
        (request.version !== 'HTTP/1.1' && connHeader === 'keep-alive');

      const { status, headers, body } = router.handle(request);
      const connValue = keepAlive ? 'keep-alive' : 'close';
      const responseBuffer = buildResponse(
        status,
        { ...headers, Connection: connValue },
        body,
      );

      // Guard against writing to a socket that was closed by the client
      if (!socket.destroyed) {
        socket.write(responseBuffer);
      }

      if (!keepAlive) {
        socket.end();
        return;
      }

      result = parser.reset();
    }
  });

  socket.on('error', () => {
    // Client reset or dropped the connection; destroy silently
    if (!socket.destroyed) socket.destroy();
  });

  socket.on('end', () => {
    if (!socket.destroyed) socket.destroy();
  });
}
