import * as net from 'net';
import { HttpParser } from './parser';
import { Router } from './router';
import { buildResponse, buildErrorResponse } from './responseWriter';

export interface ServerOptions {
  port: number;
  host?: string;
}

// Create and return a raw TCP server that speaks HTTP/1.1.
// The returned server is not started yet; call server.listen() on the result.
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
    // A single TCP segment may contain multiple pipelined requests or just a
    // fragment of one.  Loop so that multiple complete requests are all served
    // before waiting for the next data event.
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

      // Keep-alive: reset parser and process any bytes already buffered
      // (HTTP pipelining – next request may have arrived in the same segment)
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
