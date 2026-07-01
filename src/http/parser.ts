// HTTP/1.1 message framing (RFC 9112):
//
//   request-line   = method SP request-target SP HTTP-version CRLF
//   header-field   = field-name ":" OWS field-value OWS CRLF
//   empty-line     = CRLF
//   message-body   = *OCTET
//
// Body framing is determined by headers:
//   Transfer-Encoding: chunked  -> chunked body (see below)
//   Content-Length: N           -> exactly N bytes follow
//   (neither)                   -> no body (GET, HEAD, etc.)
//
// Chunked encoding:
//   chunk = chunk-size CRLF chunk-data CRLF
//   last-chunk = "0" CRLF
//   chunked-body = *chunk last-chunk CRLF
//
// TCP fragmentation: a single HTTP request may arrive across many TCP
// segments.  The parser accumulates chunks in an internal buffer and
// only returns a result once the full request (including body) is
// available, or emits an error code on protocol violations.

export interface ParsedRequest {
  method: string;
  path: string;
  version: string;
  headers: Map<string, string>;
  body: Buffer;
}

// null  -> need more data (call feed() again with the next chunk)
// { request } -> complete request parsed
// { error: N } -> protocol error; N is the HTTP status code to return
export type ParseResult = { request: ParsedRequest } | { error: number } | null;

// Maximum total size of the request line + headers before CRLFCRLF.
// Exceeding this triggers a 431 response.
const MAX_HEADER_BYTES = 8 * 1024;

type ParserState = 'headers' | 'body_cl' | 'body_chunked' | 'done';
type ChunkSubstate = 'size' | 'data' | 'trailer';

export class HttpParser {
  private buf: Buffer = Buffer.alloc(0);
  private state: ParserState = 'headers';

  // Partially-built request populated as sections are parsed
  private method = '';
  private path = '';
  private version = '';
  private headers: Map<string, string> = new Map();

  // Content-Length body tracking
  private bodyBytesNeeded = 0;

  // Chunked body tracking
  private chunkSub: ChunkSubstate = 'size';
  private chunkSize = 0;
  private bodyChunks: Buffer[] = [];

  // Append a new TCP segment to the internal buffer and attempt to advance
  // the parse state machine.  Returns:
  //   null             -> more data needed
  //   { request }      -> complete request ready
  //   { error: code }  -> malformed input; send this HTTP error to the client
  feed(chunk: Buffer): ParseResult {
    this.buf = Buffer.concat([this.buf, chunk]);
    return this._process();
  }

  // Reset to initial state for the next request on a keep-alive connection.
  // Any bytes that arrived after the previous request (pipelined data) are
  // preserved in the internal buffer and processed immediately.
  reset(): ParseResult {
    this.state = 'headers';
    this.method = '';
    this.path = '';
    this.version = '';
    this.headers = new Map();
    this.bodyBytesNeeded = 0;
    this.chunkSub = 'size';
    this.chunkSize = 0;
    this.bodyChunks = [];
    return this._process();
  }

  private _process(): ParseResult {
    // Run the state machine in a loop so that a single feed() call can
    // advance through multiple states (e.g. headers → body → done) when all
    // the bytes for both arrive in one TCP segment.
    while (true) {
      if (this.state === 'headers') {
        const r = this._parseHeaders();
        // undefined signals "headers done, continue into body state"
        if (r !== undefined) return r;
      } else if (this.state === 'body_cl') {
        return this._parseBodyCL();
      } else if (this.state === 'body_chunked') {
        const r = this._parseBodyChunked();
        if (r !== undefined) return r;
      } else {
        // state === 'done' – should not happen before reset(), but be safe
        return null;
      }
    }
  }

  // Returns undefined when headers are successfully parsed and body state is
  // entered, or a ParseResult (including null for more-data) on any other outcome.
  private _parseHeaders(): ParseResult | undefined {
    // Enforce header-size limit before we even find the end.
    if (this.buf.length > MAX_HEADER_BYTES) {
      const end = this._findCRLFCRLF(this.buf, 0, MAX_HEADER_BYTES + 4);
      if (end === -1) return { error: 431 };
    }

    const end = this._findCRLFCRLF(this.buf, 0, this.buf.length);
    if (end === -1) {
      // Haven't seen the blank line yet
      if (this.buf.length > MAX_HEADER_BYTES) return { error: 431 };
      return null; // more data needed
    }

    if (end > MAX_HEADER_BYTES) return { error: 431 };

    // Parse the header block (everything before CRLFCRLF)
    const headerBlock = this.buf.slice(0, end).toString('latin1');
    // Advance buf past CRLFCRLF (4 bytes)
    this.buf = this.buf.slice(end + 4);

    const lines = headerBlock.split('\r\n');

    // --- Request line ---
    const requestLine = lines[0];
    const spaceA = requestLine.indexOf(' ');
    const spaceB = requestLine.lastIndexOf(' ');
    if (spaceA === -1 || spaceB === -1 || spaceA === spaceB) return { error: 400 };

    this.method = requestLine.slice(0, spaceA);
    this.path = requestLine.slice(spaceA + 1, spaceB);
    this.version = requestLine.slice(spaceB + 1);

    // Basic validation of request line fields
    if (!this.method || !this.path || !this.version.startsWith('HTTP/')) return { error: 400 };
    if (!/^[A-Z]+$/.test(this.method)) return { error: 400 };

    // --- Header fields ---
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue; // skip empty trailing line
      const colon = line.indexOf(':');
      if (colon === -1) continue; // ignore malformed header line
      const name = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      this.headers.set(name, value);
    }

    // --- Decide body framing ---
    const te = this.headers.get('transfer-encoding');
    const cl = this.headers.get('content-length');

    if (te && te.toLowerCase().includes('chunked')) {
      this.state = 'body_chunked';
      this.bodyChunks = [];
      this.chunkSub = 'size';
      return undefined; // continue into body_chunked
    }

    if (cl !== undefined) {
      const len = parseInt(cl, 10);
      if (isNaN(len) || len < 0) return { error: 400 };
      if (len === 0) return this._complete(Buffer.alloc(0));
      this.bodyBytesNeeded = len;
      this.state = 'body_cl';
      return undefined; // continue into body_cl
    }

    // No body (GET, HEAD, DELETE without body, etc.)
    return this._complete(Buffer.alloc(0));
  }

  private _parseBodyCL(): ParseResult {
    if (this.buf.length < this.bodyBytesNeeded) return null;
    const body = this.buf.slice(0, this.bodyBytesNeeded);
    this.buf = this.buf.slice(this.bodyBytesNeeded);
    return this._complete(body);
  }

  // Returns undefined to signal "continue looping", or a ParseResult.
  private _parseBodyChunked(): ParseResult | undefined {
    while (true) {
      if (this.chunkSub === 'size') {
        // Read: <hex-size>[; extensions]\r\n
        const crlf = this._findCRLF(this.buf);
        if (crlf === -1) return null; // need more data

        const sizePart = this.buf.slice(0, crlf).toString('ascii').split(';')[0].trim();
        const size = parseInt(sizePart, 16);
        if (isNaN(size)) return { error: 400 };

        this.buf = this.buf.slice(crlf + 2); // consume size line + CRLF
        this.chunkSize = size;

        if (size === 0) {
          // Last-chunk: expect final CRLF (trailer section not supported)
          this.chunkSub = 'trailer';
        } else {
          this.chunkSub = 'data';
        }
      } else if (this.chunkSub === 'data') {
        // chunk-data followed by CRLF
        const needed = this.chunkSize + 2;
        if (this.buf.length < needed) return null;
        this.bodyChunks.push(this.buf.slice(0, this.chunkSize));
        this.buf = this.buf.slice(needed); // consume data + CRLF
        this.chunkSub = 'size';
      } else {
        // trailer state: consume the closing CRLF after "0\r\n"
        if (this.buf.length < 2) return null;
        // Consume the empty trailer terminator \r\n
        if (this.buf[0] === 0x0d && this.buf[1] === 0x0a) {
          this.buf = this.buf.slice(2);
        }
        return this._complete(Buffer.concat(this.bodyChunks));
      }
    }
  }

  private _complete(body: Buffer): ParseResult {
    this.state = 'done';
    return {
      request: {
        method: this.method,
        path: this.path,
        version: this.version,
        headers: this.headers,
        body,
      },
    };
  }

  // Find the index of the first \r\n\r\n in buf within [0, limit).
  // Returns -1 if not found.
  private _findCRLFCRLF(buf: Buffer, start: number, limit: number): number {
    const end = Math.min(limit, buf.length) - 3;
    for (let i = start; i <= end; i++) {
      if (buf[i] === 0x0d && buf[i + 1] === 0x0a && buf[i + 2] === 0x0d && buf[i + 3] === 0x0a) {
        return i;
      }
    }
    return -1;
  }

  // Find index of first \r\n in buf.  Returns -1 if not found.
  private _findCRLF(buf: Buffer): number {
    for (let i = 0; i < buf.length - 1; i++) {
      if (buf[i] === 0x0d && buf[i + 1] === 0x0a) return i;
    }
    return -1;
  }
}
