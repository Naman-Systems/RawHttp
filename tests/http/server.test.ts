import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as net from 'net';
import { createHttpServer } from '../../src/http/server';
import { createDefaultRouter } from '../../src/http/router';

// ── helpers ──────────────────────────────────────────────────────────────────

// Send raw bytes to localhost:port, collect the full response, then close.
function rawRequest(port: number, data: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = new net.Socket();

    sock.connect(port, '127.0.0.1', () => sock.write(data));

    sock.on('data', (c: Buffer) => chunks.push(c));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString()));
    sock.on('close', () => resolve(Buffer.concat(chunks).toString()));
    sock.on('error', reject);

    // Safety timeout
    setTimeout(() => {
      sock.destroy();
      resolve(Buffer.concat(chunks).toString());
    }, 5000);
  });
}

// Extract just the status line (first line of response)
function statusLine(response: string): string {
  return response.split('\r\n')[0];
}

// Extract body from an HTTP/1.1 response (after the blank line)
function responseBody(response: string): string {
  const sep = response.indexOf('\r\n\r\n');
  return sep === -1 ? '' : response.slice(sep + 4);
}

// ── test server setup ────────────────────────────────────────────────────────

let port: number;
let server: net.Server;

beforeAll(
  () =>
    new Promise<void>((resolve) => {
      server = createHttpServer(createDefaultRouter(), { port: 0 });
      server.listen(0, '127.0.0.1', () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    }),
);

afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    }),
);

// ── tests ────────────────────────────────────────────────────────────────────

describe('GET /', () => {
  it('returns 200 with greeting text', async () => {
    const resp = await rawRequest(port, 'GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    expect(statusLine(resp)).toBe('HTTP/1.1 200 OK');
    expect(responseBody(resp)).toContain('Hello from raw HTTP server');
  });
});

describe('GET /headers', () => {
  it('returns 200 with a JSON object of request headers', async () => {
    const resp = await rawRequest(
      port,
      'GET /headers HTTP/1.1\r\nHost: localhost\r\nX-Custom: yes\r\nConnection: close\r\n\r\n',
    );
    expect(statusLine(resp)).toBe('HTTP/1.1 200 OK');
    const body = responseBody(resp);
    const parsed = JSON.parse(body);
    expect(parsed['host']).toBe('localhost');
    expect(parsed['x-custom']).toBe('yes');
  });
});

describe('POST /echo', () => {
  it('echoes the request body back', async () => {
    const body = 'hello proxy';
    const req =
      `POST /echo HTTP/1.1\r\n` +
      `Host: localhost\r\n` +
      `Content-Length: ${body.length}\r\n` +
      `Connection: close\r\n` +
      `\r\n` +
      body;
    const resp = await rawRequest(port, req);
    expect(statusLine(resp)).toBe('HTTP/1.1 200 OK');
    expect(responseBody(resp)).toBe(body);
  });

  it('echoes a chunked request body as decoded Content-Length response', async () => {
    const req =
      'POST /echo HTTP/1.1\r\n' +
      'Host: localhost\r\n' +
      'Transfer-Encoding: chunked\r\n' +
      'Connection: close\r\n' +
      '\r\n' +
      '5\r\nHello\r\n' +
      '0\r\n\r\n';
    const resp = await rawRequest(port, req);
    expect(statusLine(resp)).toBe('HTTP/1.1 200 OK');
    expect(responseBody(resp)).toBe('Hello');
  });
});

describe('404 handling', () => {
  it('returns 404 for an unknown path', async () => {
    const resp = await rawRequest(
      port,
      'GET /does-not-exist HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
    );
    expect(statusLine(resp)).toBe('HTTP/1.1 404 Not Found');
  });
});

describe('error responses', () => {
  it('returns 400 for a malformed request line', async () => {
    const resp = await rawRequest(port, 'GARBAGE\r\n\r\n');
    expect(statusLine(resp)).toBe('HTTP/1.1 400 Bad Request');
  });
});

describe('keep-alive', () => {
  it('serves two requests on a single HTTP/1.1 connection', async () => {
    const resp = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const sock = new net.Socket();
      sock.connect(port, '127.0.0.1', () => {
        // Send first request without Connection: close
        sock.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
        // Send second request
        sock.write('GET /headers HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
      });
      sock.on('data', (c: Buffer) => chunks.push(c));
      sock.on('end', () => resolve(Buffer.concat(chunks).toString()));
      sock.on('close', () => resolve(Buffer.concat(chunks).toString()));
      sock.on('error', reject);
      setTimeout(() => { sock.destroy(); resolve(Buffer.concat(chunks).toString()); }, 5000);
    });

    // Both responses should be present in the collected bytes
    expect(resp).toContain('Hello from raw HTTP server');
    expect(resp).toContain('application/json');
  });
});

describe('large request arriving in fragments', () => {
  it('assembles a POST body sent across multiple small writes', async () => {
    const bodyText = 'A'.repeat(1024);
    const header =
      `POST /echo HTTP/1.1\r\n` +
      `Host: localhost\r\n` +
      `Content-Length: ${bodyText.length}\r\n` +
      `Connection: close\r\n` +
      `\r\n`;

    const resp = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const sock = new net.Socket();
      sock.connect(port, '127.0.0.1', () => {
        // Write in small pieces to exercise TCP fragmentation handling
        for (let i = 0; i < bodyText.length; i += 64) {
          sock.write(i === 0 ? header + bodyText.slice(0, 64) : bodyText.slice(i, i + 64));
        }
      });
      sock.on('data', (c: Buffer) => chunks.push(c));
      sock.on('end', () => resolve(Buffer.concat(chunks).toString()));
      sock.on('close', () => resolve(Buffer.concat(chunks).toString()));
      sock.on('error', reject);
      setTimeout(() => { sock.destroy(); resolve(Buffer.concat(chunks).toString()); }, 5000);
    });

    expect(statusLine(resp)).toBe('HTTP/1.1 200 OK');
    expect(responseBody(resp)).toBe(bodyText);
  });
});
