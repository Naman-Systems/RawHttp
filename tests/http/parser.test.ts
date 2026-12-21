import { describe, it, expect } from 'vitest';
import { HttpParser, ParsedRequest } from '../../src/http/parser';

// ── helpers ──────────────────────────────────────────────────────────────────

function feedAll(parser: HttpParser, data: Buffer) {
  return parser.feed(data);
}

function assertRequest(result: unknown): ParsedRequest {
  expect(result).not.toBeNull();
  expect(result).toHaveProperty('request');
  return (result as { request: ParsedRequest }).request;
}

// ── GET with no body ─────────────────────────────────────────────────────────

describe('GET request with no body', () => {
  it('parses a complete GET request delivered in one chunk', () => {
    const raw = Buffer.from(
      'GET / HTTP/1.1\r\n' +
      'Host: localhost\r\n' +
      'Connection: close\r\n' +
      '\r\n',
    );
    const parser = new HttpParser();
    const result = feedAll(parser, raw);
    const req = assertRequest(result);

    expect(req.method).toBe('GET');
    expect(req.path).toBe('/');
    expect(req.version).toBe('HTTP/1.1');
    expect(req.headers.get('host')).toBe('localhost');
    expect(req.headers.get('connection')).toBe('close');
    expect(req.body.length).toBe(0);
  });

  it('returns null when only part of the headers have arrived', () => {
    const partial = Buffer.from('GET / HTTP/1.1\r\nHost: localh');
    const parser = new HttpParser();
    expect(parser.feed(partial)).toBeNull();
  });
});

// ── POST with Content-Length body ────────────────────────────────────────────

describe('POST with Content-Length body', () => {
  it('parses body delivered together with headers', () => {
    const raw = Buffer.from(
      'POST /echo HTTP/1.1\r\n' +
      'Content-Length: 5\r\n' +
      '\r\n' +
      'Hello',
    );
    const parser = new HttpParser();
    const req = assertRequest(parser.feed(raw));

    expect(req.method).toBe('POST');
    expect(req.path).toBe('/echo');
    expect(req.body.toString()).toBe('Hello');
  });

  it('returns null when body bytes have not yet arrived', () => {
    const parser = new HttpParser();
    const headers = Buffer.from('POST /echo HTTP/1.1\r\nContent-Length: 10\r\n\r\n');
    expect(parser.feed(headers)).toBeNull();
  });

  it('assembles a body split across two chunks', () => {
    const parser = new HttpParser();
    // "Hello World" = 11 bytes; first chunk delivers headers + first 5 body bytes
    const chunk1 = Buffer.from('POST /echo HTTP/1.1\r\nContent-Length: 11\r\n\r\nHello');
    const chunk2 = Buffer.from(' World');
    expect(parser.feed(chunk1)).toBeNull(); // incomplete body (5 of 11 bytes)
    const result = parser.feed(chunk2);
    const req = assertRequest(result);
    expect(req.body.toString()).toBe('Hello World');
  });

  it('handles a zero-length body (Content-Length: 0)', () => {
    const raw = Buffer.from('POST /echo HTTP/1.1\r\nContent-Length: 0\r\n\r\n');
    const req = assertRequest(new HttpParser().feed(raw));
    expect(req.body.length).toBe(0);
  });
});

// ── Chunked transfer-encoding body ───────────────────────────────────────────

describe('chunked body', () => {
  it('reassembles a standard chunked body', () => {
    const raw = Buffer.from(
      'POST /echo HTTP/1.1\r\n' +
      'Transfer-Encoding: chunked\r\n' +
      '\r\n' +
      '5\r\n' +
      'Hello\r\n' +
      '6\r\n' +
      ' World\r\n' +
      '0\r\n' +
      '\r\n',
    );
    const req = assertRequest(new HttpParser().feed(raw));
    expect(req.body.toString()).toBe('Hello World');
  });

  it('reassembles a chunked body that arrives in multiple TCP segments', () => {
    const parser = new HttpParser();
    const part1 = Buffer.from(
      'POST /upload HTTP/1.1\r\n' +
      'Transfer-Encoding: chunked\r\n' +
      '\r\n' +
      '5\r\n' +
      'Hel', // chunk data cut mid-way
    );
    const part2 = Buffer.from('lo\r\n0\r\n\r\n');

    expect(parser.feed(part1)).toBeNull();
    const req = assertRequest(parser.feed(part2));
    expect(req.body.toString()).toBe('Hello');
  });

  it('handles chunk size lines with extension parameters', () => {
    // RFC 7230 allows chunk-size ";" chunk-ext — parser should ignore extensions
    const raw = Buffer.from(
      'POST /echo HTTP/1.1\r\n' +
      'Transfer-Encoding: chunked\r\n' +
      '\r\n' +
      '5;ext=ignored\r\n' +
      'Hello\r\n' +
      '0\r\n' +
      '\r\n',
    );
    const req = assertRequest(new HttpParser().feed(raw));
    expect(req.body.toString()).toBe('Hello');
  });

  it('consumes trailer fields before parsing a pipelined request', () => {
    const parser = new HttpParser();
    const raw = Buffer.from(
      'POST /echo HTTP/1.1\r\n' +
      'Transfer-Encoding: chunked\r\n' +
      '\r\n' +
      '5\r\nHello\r\n' +
      '0\r\nX-Checksum: ok\r\n\r\n' +
      'GET / HTTP/1.1\r\nHost: example.com\r\n\r\n',
    );

    const first = assertRequest(parser.feed(raw));
    expect(first.body.toString()).toBe('Hello');

    const second = parser.reset();
    expect(assertRequest(second).path).toBe('/');
  });

  it('rejects invalid chunk sizes and missing chunk-data terminators', () => {
    const invalidSize = Buffer.from(
      'POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5x\r\nHello\r\n0\r\n\r\n',
    );
    const invalidTerminator = Buffer.from(
      'POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nHelloXX0\r\n\r\n',
    );

    expect(new HttpParser().feed(invalidSize)).toEqual({ error: 400 });
    expect(new HttpParser().feed(invalidTerminator)).toEqual({ error: 400 });
  });
});

// ── TCP fragmentation: headers split across chunks ───────────────────────────

describe('TCP fragmentation', () => {
  it('parses when request line and headers arrive in separate chunks', () => {
    const parser = new HttpParser();
    // First chunk ends in the middle of a header value
    const chunk1 = Buffer.from('GET /headers HTTP/1.1\r\nHost: exa');
    const chunk2 = Buffer.from('mple.com\r\nAccept: */*\r\n\r\n');

    expect(parser.feed(chunk1)).toBeNull();
    const req = assertRequest(parser.feed(chunk2));
    expect(req.headers.get('host')).toBe('example.com');
    expect(req.headers.get('accept')).toBe('*/*');
  });

  it('parses when CRLFCRLF is split across two chunks', () => {
    const parser = new HttpParser();
    // First chunk ends with \r\n\r (first 3 of the 4-byte terminator)
    const chunk1 = Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r');
    const chunk2 = Buffer.from('\n');

    expect(parser.feed(chunk1)).toBeNull();
    const req = assertRequest(parser.feed(chunk2));
    expect(req.method).toBe('GET');
  });
});

// ── Error cases ───────────────────────────────────────────────────────────────

describe('malformed requests', () => {
  it('returns error 400 for a missing HTTP version on the request line', () => {
    const raw = Buffer.from('GET /\r\nHost: x\r\n\r\n');
    const result = new HttpParser().feed(raw);
    expect(result).toEqual({ error: 400 });
  });

  it('returns error 400 for an entirely garbled request line', () => {
    const raw = Buffer.from('NOTHTTP\r\nHost: x\r\n\r\n');
    const result = new HttpParser().feed(raw);
    expect(result).toEqual({ error: 400 });
  });

  it('returns error 400 for invalid Content-Length value', () => {
    const raw = Buffer.from('POST / HTTP/1.1\r\nContent-Length: abc\r\n\r\n');
    const result = new HttpParser().feed(raw);
    expect(result).toEqual({ error: 400 });
  });

  it.each([
    'Content-Length: 5x',
    'Transfer-Encoding: notchunked',
    'Transfer-Encoding: chunked\r\nContent-Length: 0',
    'Host: first\r\nHost: second',
    'Invalid Header: value',
  ])('returns error 400 for invalid or ambiguous framing/header data: %s', (headers) => {
    const raw = Buffer.from(`POST / HTTP/1.1\r\n${headers}\r\n\r\n`);
    expect(new HttpParser().feed(raw)).toEqual({ error: 400 });
  });

  it('returns error 431 when headers exceed 8 KB before CRLFCRLF', () => {
    // Build a request where a single header value pushes past 8 KB
    const bigValue = 'x'.repeat(8200);
    const raw = Buffer.from(`GET / HTTP/1.1\r\nX-Too-Big: ${bigValue}\r\n\r\n`);
    const result = new HttpParser().feed(raw);
    expect(result).toEqual({ error: 431 });
  });
});

// ── Keep-alive: multiple requests on the same parser ────────────────────────

describe('keep-alive reset', () => {
  it('parses a second request after reset() on a pipelined socket', () => {
    const parser = new HttpParser();

    // Two requests concatenated as they would arrive on a keep-alive socket
    const two = Buffer.from(
      'GET / HTTP/1.1\r\nHost: a\r\n\r\n' +
      'GET /echo HTTP/1.1\r\nHost: b\r\n\r\n',
    );

    const first = parser.feed(two);
    const req1 = assertRequest(first);
    expect(req1.path).toBe('/');

    // reset() returns the second request because its bytes are already buffered
    const second = parser.reset();
    const req2 = assertRequest(second);
    expect(req2.path).toBe('/echo');
    expect(req2.headers.get('host')).toBe('b');
  });
});

// ── Real-world byte fixture ───────────────────────────────────────────────────

describe('byte-level fixture', () => {
  it('parses a raw captured GET request byte-for-byte', () => {
    // These are the exact bytes a browser would send for:
    //   GET /index.html HTTP/1.1
    //   Host: example.com
    //   User-Agent: curl/8.0
    //   Accept: */*
    const fixture = Buffer.from([
      // "GET /index.html HTTP/1.1\r\n"
      0x47, 0x45, 0x54, 0x20, 0x2f, 0x69, 0x6e, 0x64, 0x65, 0x78, 0x2e, 0x68,
      0x74, 0x6d, 0x6c, 0x20, 0x48, 0x54, 0x54, 0x50, 0x2f, 0x31, 0x2e, 0x31,
      0x0d, 0x0a,
      // "Host: example.com\r\n"
      0x48, 0x6f, 0x73, 0x74, 0x3a, 0x20, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c,
      0x65, 0x2e, 0x63, 0x6f, 0x6d, 0x0d, 0x0a,
      // "User-Agent: curl/8.0\r\n"
      0x55, 0x73, 0x65, 0x72, 0x2d, 0x41, 0x67, 0x65, 0x6e, 0x74, 0x3a, 0x20,
      0x63, 0x75, 0x72, 0x6c, 0x2f, 0x38, 0x2e, 0x30, 0x0d, 0x0a,
      // "Accept: */*\r\n"
      0x41, 0x63, 0x63, 0x65, 0x70, 0x74, 0x3a, 0x20, 0x2a, 0x2f, 0x2a, 0x0d, 0x0a,
      // "\r\n"
      0x0d, 0x0a,
    ]);

    const req = assertRequest(new HttpParser().feed(fixture));
    expect(req.method).toBe('GET');
    expect(req.path).toBe('/index.html');
    expect(req.version).toBe('HTTP/1.1');
    expect(req.headers.get('host')).toBe('example.com');
    expect(req.headers.get('user-agent')).toBe('curl/8.0');
    expect(req.headers.get('accept')).toBe('*/*');
  });
});
