import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as net from 'net';
import { createProxy } from '../../src/proxy/reverseProxy';
import { DnsResolver } from '../../src/dns/resolver';
import { DnsCache } from '../../src/dns/cache';

// ── helpers ──────────────────────────────────────────────────────────────────

// Send raw bytes to localhost:port, collect all response bytes, then close.
function rawRequest(port: number, data: string, waitMs = 4000): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = new net.Socket();
    sock.connect(port, '127.0.0.1', () => sock.write(data));
    sock.on('data', (c: Buffer) => chunks.push(c));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString()));
    sock.on('close', () => resolve(Buffer.concat(chunks).toString()));
    sock.on('error', reject);
    setTimeout(() => { sock.destroy(); resolve(Buffer.concat(chunks).toString()); }, waitMs);
  });
}

function statusLine(resp: string): string {
  return resp.split('\r\n')[0];
}

function responseBody(resp: string): string {
  const idx = resp.indexOf('\r\n\r\n');
  return idx === -1 ? '' : resp.slice(idx + 4);
}

// ── fake upstream server ──────────────────────────────────────────────────────

// Creates a minimal HTTP/1.1 server using raw net.createServer.
// Responds to every request with 200 and the provided body.
function createFakeUpstream(body: string): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      let received = '';
      socket.on('data', (chunk: Buffer) => {
        received += chunk.toString();
        // Respond as soon as we see the end of headers
        if (received.includes('\r\n\r\n')) {
          const bodyBuf = Buffer.from(body, 'utf8');
          const response =
            `HTTP/1.1 200 OK\r\n` +
            `Content-Length: ${bodyBuf.length}\r\n` +
            `Connection: close\r\n` +
            `\r\n` +
            body;
          socket.write(response);
          socket.end();
        }
      });
      socket.on('error', () => {});
    });

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      resolve({
        port,
        close: () => new Promise((r) => server.close(r as () => void)),
      });
    });
  });
}

// Build a DnsResolver that always returns a hardcoded IP (127.0.0.1) from
// cache, so the proxy never makes real DNS queries in tests.
function stubResolver(ip: string = '127.0.0.1'): DnsResolver {
  const cache = new DnsCache();
  cache.set('upstream.test', [ip], 3600);
  return new DnsResolver({ dnsServer: '127.0.0.1', dnsPort: 53, timeoutMs: 3000 }, cache);
}

// ── tests ────────────────────────────────────────────────────────────────────

describe('reverse proxy: request forwarding', () => {
  let upstream: { port: number; close: () => Promise<void> };
  let proxyServer: net.Server;
  let proxyPort: number;

  beforeAll(async () => {
    upstream = await createFakeUpstream('Hello from upstream');

    const resolver = stubResolver();
    proxyServer = createProxy({
      upstreamHost: 'upstream.test',
      upstreamPort: upstream.port,
      resolver,
    });

    await new Promise<void>((resolve) => {
      proxyServer.listen(0, '127.0.0.1', () => {
        proxyPort = (proxyServer.address() as net.AddressInfo).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await upstream.close();
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  });

  it('forwards a GET request and returns the upstream response', async () => {
    const resp = await rawRequest(
      proxyPort,
      'GET / HTTP/1.1\r\nHost: upstream.test\r\nConnection: close\r\n\r\n',
    );
    expect(statusLine(resp)).toBe('HTTP/1.1 200 OK');
    expect(responseBody(resp)).toBe('Hello from upstream');
  });

  it('rewrites the Host header to the upstream hostname', async () => {
    let receivedHeaders = '';

    // Create a different upstream that captures the forwarded request
    const capturingUpstream = await createFakeUpstream('ok');
    // Patch: intercept what the upstream receives
    const captureServer = net.createServer((socket) => {
      socket.on('data', (chunk: Buffer) => {
        receivedHeaders += chunk.toString();
        const bodyBuf = Buffer.from('ok');
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Length: ${bodyBuf.length}\r\nConnection: close\r\n\r\nok`,
        );
        socket.end();
      });
      socket.on('error', () => {});
    });

    await new Promise<void>((r) => captureServer.listen(0, '127.0.0.1', r));
    const capPort = (captureServer.address() as net.AddressInfo).port;

    const resolver2 = stubResolver();
    const resolver2Cache = (resolver2 as unknown as { cache_: DnsCache }).cache_;
    resolver2Cache.set('upstream.test', ['127.0.0.1'], 3600);

    const proxy2 = createProxy({
      upstreamHost: 'upstream.test',
      upstreamPort: capPort,
      resolver: resolver2,
    });
    await new Promise<void>((r) => proxy2.listen(0, '127.0.0.1', r));
    const proxy2Port = (proxy2.address() as net.AddressInfo).port;

    await rawRequest(proxy2Port, 'GET / HTTP/1.1\r\nHost: proxy.host\r\nConnection: close\r\n\r\n');

    // The forwarded request should have Host: upstream.test, not Host: proxy.host
    expect(receivedHeaders).toContain('host: upstream.test');

    await new Promise<void>((r) => proxy2.close(() => r()));
    await new Promise<void>((r) => captureServer.close(() => r()));
    await capturingUpstream.close();
  });
});

describe('reverse proxy: response streaming', () => {
  it('streams a large response without buffering it all first', async () => {
    // Build a 64 KB response body larger than any single TCP read chunk
    const largeBody = 'X'.repeat(64 * 1024);
    const upstream = await createFakeUpstream(largeBody);

    const resolver = stubResolver();
    const proxy = createProxy({
      upstreamHost: 'upstream.test',
      upstreamPort: upstream.port,
      resolver,
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const port = (proxy.address() as net.AddressInfo).port;

    const resp = await rawRequest(port, 'GET / HTTP/1.1\r\nHost: upstream.test\r\nConnection: close\r\n\r\n');
    expect(statusLine(resp)).toBe('HTTP/1.1 200 OK');
    expect(responseBody(resp)).toBe(largeBody);

    await new Promise<void>((r) => proxy.close(() => r()));
    await upstream.close();
  });
});

describe('reverse proxy: error handling', () => {
  it('returns 502 when upstream port is not listening', async () => {
    // Use a port that is almost certainly not listening
    const resolver = stubResolver();
    const proxy = createProxy({
      upstreamHost: 'upstream.test',
      upstreamPort: 1, // Port 1 is reserved and won't be open
      resolver,
      connectTimeoutMs: 1000,
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const port = (proxy.address() as net.AddressInfo).port;

    const resp = await rawRequest(port, 'GET / HTTP/1.1\r\nHost: upstream.test\r\nConnection: close\r\n\r\n');
    expect(statusLine(resp)).toBe('HTTP/1.1 502 Bad Gateway');

    await new Promise<void>((r) => proxy.close(() => r()));
  });

  it('returns 400 for a malformed incoming request', async () => {
    const upstream = await createFakeUpstream('ok');
    const resolver = stubResolver();
    const proxy = createProxy({
      upstreamHost: 'upstream.test',
      upstreamPort: upstream.port,
      resolver,
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const port = (proxy.address() as net.AddressInfo).port;

    const resp = await rawRequest(port, 'GARBAGE DATA\r\n\r\n');
    expect(statusLine(resp)).toBe('HTTP/1.1 400 Bad Request');

    await new Promise<void>((r) => proxy.close(() => r()));
    await upstream.close();
  });
});
