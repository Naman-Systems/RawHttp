// Per-request flow:
//   client bytes → HTTP parser → DNS resolve (cached after first hit)
//   → raw TCP to upstream → pipe response chunks back → close

import * as net from 'net';
import { HttpParser, ParsedRequest } from '../http/parser';
import { buildResponse, buildErrorResponse } from '../http/responseWriter';
import { DnsResolver } from '../dns/resolver';

export interface ProxyOptions {
  upstreamHost: string;
  upstreamPort: number;
  resolver: DnsResolver;
  // Milliseconds to wait for the upstream TCP connection to be established
  connectTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT = 10_000;

export function createProxy(options: ProxyOptions): net.Server {
  const connectTimeout = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT;

  const server = net.createServer((clientSocket) => {
    const parser = new HttpParser();
    let forwarding = false; // one request per connection; ignore pipelined extras

    clientSocket.on('data', (chunk: Buffer) => {
      if (forwarding) return; // Ignore pipelined requests; proxy is request/response

      const result = parser.feed(chunk);
      if (result === null) return; // Need more data

      forwarding = true;

      if ('error' in result) {
        clientSocket.write(buildErrorResponse(result.error));
        clientSocket.end();
        return;
      }

      forwardRequest(clientSocket, result.request, options, connectTimeout).catch(() => {
        // Upstream error path: write 502 if the socket is still writable
        if (!clientSocket.destroyed) {
          const resp = buildResponse(
            502,
            { 'Content-Type': 'text/plain', 'Connection': 'close' },
            Buffer.from('502 Bad Gateway\r\n'),
          );
          clientSocket.write(resp);
          clientSocket.end();
        }
      });
    });

    clientSocket.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });

    clientSocket.on('end', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
  });

  server.on('error', (err) => {
    process.stderr.write(`[proxy] server error: ${err.message}\n`);
  });

  return server;
}

async function forwardRequest(
  clientSocket: net.Socket,
  req: ParsedRequest,
  options: ProxyOptions,
  connectTimeoutMs: number,
): Promise<void> {
  const ips = await options.resolver.resolve(options.upstreamHost);
  const upstreamIp = ips[0];

  return new Promise<void>((resolve, reject) => {
    const upstream = new net.Socket();
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      if (!upstream.destroyed) upstream.destroy();
      reject(err);
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    // Upstream connection timeout
    const timer = setTimeout(() => {
      fail(new Error(`Upstream connection timed out after ${connectTimeoutMs}ms`));
    }, connectTimeoutMs);

    upstream.on('error', (err) => {
      clearTimeout(timer);
      fail(err);
    });

    upstream.on('data', (chunk: Buffer) => {
      if (!clientSocket.destroyed) clientSocket.write(chunk);
    });

    upstream.on('end', () => {
      clearTimeout(timer);
      if (!clientSocket.destroyed) clientSocket.end();
      succeed();
    });

    upstream.on('close', () => {
      clearTimeout(timer);
      succeed();
    });

    upstream.connect(options.upstreamPort, upstreamIp, () => {
      clearTimeout(timer);
      const requestBuf = buildUpstreamRequest(req, options.upstreamHost);
      upstream.write(requestBuf);
    });

    clientSocket.on('close', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
  });
}

// Rewrites Host, sets Connection: close, and converts chunked bodies to Content-Length
// (the body is already decoded by the parser, so we just send the raw bytes).
function buildUpstreamRequest(req: ParsedRequest, upstreamHost: string): Buffer {
  const headers = new Map(req.headers);
  headers.set('host', upstreamHost);
  headers.set('connection', 'close');

  if (headers.has('transfer-encoding')) {
    headers.delete('transfer-encoding');
    headers.set('content-length', req.body.length.toString());
  } else if (!headers.has('content-length') && req.body.length > 0) {
    headers.set('content-length', req.body.length.toString());
  }

  let head = `${req.method} ${req.path} ${req.version}\r\n`;
  for (const [name, value] of headers) {
    head += `${name}: ${value}\r\n`;
  }
  head += '\r\n';

  return Buffer.concat([Buffer.from(head, 'latin1'), req.body]);
}
