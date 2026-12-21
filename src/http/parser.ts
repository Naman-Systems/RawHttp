// HTTP/1.1 message framing (RFC 9112):
//
//   request-line   = method SP request-target SP HTTP-version CRLF
//   header-field   = field-name ":" OWS field-value OWS CRLF
//   empty-line     = CRLF
//   body           = *OCTET
//
// Body length comes from headers:
//   Transfer-Encoding: chunked  → variable-size chunks until "0\r\n\r\n"
//   Content-Length: N           → exactly N bytes
//   (neither)                   → no body (typical for GET, HEAD)
//
// Chunked wire format:
//   <hex-size>\r\n<data>\r\n  ...repeated...  0\r\n\r\n
//
// TCP can split a single request across multiple data events, so the
// parser is stateful — it keeps a leftover buffer and picks up where it
// left off on the next feed() call.

export interface ParsedRequest {
  method: string;
  path: string;
  version: string;
  headers: Map<string, string>;
  body: Buffer;
}

// null means "still waiting for more bytes"
// { error: N } means send that HTTP status to the client and close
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

  feed(chunk: Buffer): ParseResult {
    this.buf = Buffer.concat([this.buf, chunk]);
    return this._process();
  }

  // Call after a complete request to reuse the parser on a keep-alive connection.
  // Any leftover bytes (pipelined next request) are kept and processed immediately.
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
    // Loop so a single feed() can advance through headers → body → done
    // when everything arrives in one segment.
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

  // Returns undefined on success (body state entered), ParseResult otherwise.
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
    const requestLineMatch = /^([A-Z]+) ([^ ]+) (HTTP\/1\.[01])$/.exec(requestLine);
    if (!requestLineMatch) return { error: 400 };

    this.method = requestLineMatch[1];
    this.path = requestLineMatch[2];
    this.version = requestLineMatch[3];

    // --- Header fields ---
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue; // skip empty trailing line
      const colon = line.indexOf(':');
      if (colon <= 0) return { error: 400 };
      const name = line.slice(0, colon).toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (!isValidHeaderName(name)) return { error: 400 };
      if (this.headers.has(name)) {
        if (name === 'content-length' || name === 'transfer-encoding' || name === 'host') {
          return { error: 400 };
        }
        this.headers.set(name, `${this.headers.get(name)}, ${value}`);
      } else {
        this.headers.set(name, value);
      }
    }

    // --- Decide body framing ---
    const te = this.headers.get('transfer-encoding');
    const cl = this.headers.get('content-length');

    if (te !== undefined && cl !== undefined) return { error: 400 };

    if (te !== undefined) {
      const encodings = te.split(',').map((encoding) => encoding.trim().toLowerCase());
      if (encodings.length !== 1 || encodings[0] !== 'chunked') return { error: 400 };
      this.state = 'body_chunked';
      this.bodyChunks = [];
      this.chunkSub = 'size';
      return undefined; // continue into body_chunked
    }

    if (cl !== undefined) {
      if (!/^\d+$/.test(cl)) return { error: 400 };
      const len = Number(cl);
      if (!Number.isSafeInteger(len)) return { error: 400 };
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

  private _parseBodyChunked(): ParseResult | undefined {
    while (true) {
      if (this.chunkSub === 'size') {
        // Read: <hex-size>[; extensions]\r\n
        const crlf = this._findCRLF(this.buf);
        if (crlf === -1) {
          return this.buf.length > MAX_HEADER_BYTES ? { error: 400 } : null;
        }

        const sizePart = this.buf.slice(0, crlf).toString('ascii').split(';', 1)[0];
        if (!/^[0-9a-fA-F]+$/.test(sizePart)) return { error: 400 };
        const size = Number.parseInt(sizePart, 16);
        if (!Number.isSafeInteger(size) || size > Number.MAX_SAFE_INTEGER - 2) {
          return { error: 400 };
        }

        this.buf = this.buf.slice(crlf + 2); // consume size line + CRLF
        this.chunkSize = size;

        if (size === 0) {
          // Last-chunk: consume the trailer section before completing.
          this.chunkSub = 'trailer';
        } else {
          this.chunkSub = 'data';
        }
      } else if (this.chunkSub === 'data') {
        // chunk-data followed by CRLF
        const needed = this.chunkSize + 2;
        if (this.buf.length < needed) return null;
        if (this.buf[this.chunkSize] !== 0x0d || this.buf[this.chunkSize + 1] !== 0x0a) {
          return { error: 400 };
        }
        this.bodyChunks.push(this.buf.slice(0, this.chunkSize));
        this.buf = this.buf.slice(needed); // consume data + CRLF
        this.chunkSub = 'size';
      } else {
        // An empty trailer section is just CRLF; otherwise it ends at CRLFCRLF.
        if (this.buf.length > MAX_HEADER_BYTES) return { error: 431 };
        if (this.buf.length < 2) return null;
        if (this.buf[0] === 0x0d && this.buf[1] === 0x0a) {
          this.buf = this.buf.slice(2);
        } else {
          const end = this._findCRLFCRLF(this.buf, 0, this.buf.length);
          if (end === -1) return null;

          const trailerLines = this.buf.slice(0, end).toString('latin1').split('\r\n');
          for (const line of trailerLines) {
            const colon = line.indexOf(':');
            if (colon <= 0 || !isValidHeaderName(line.slice(0, colon).toLowerCase())) {
              return { error: 400 };
            }
            const name = line.slice(0, colon).toLowerCase();
            if (name === 'content-length' || name === 'transfer-encoding') return { error: 400 };
          }
          this.buf = this.buf.slice(end + 4);
        }
        return this._complete(Buffer.concat(this.bodyChunks));
      }
    }
  }

  function isValidHeaderName(name: string): boolean {
    return /^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name);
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

  private _findCRLFCRLF(buf: Buffer, start: number, limit: number): number {
    const end = Math.min(limit, buf.length) - 3;
    for (let i = start; i <= end; i++) {
      if (buf[i] === 0x0d && buf[i + 1] === 0x0a && buf[i + 2] === 0x0d && buf[i + 3] === 0x0a) {
        return i;
      }
    }
    return -1;
  }

  private _findCRLF(buf: Buffer): number {
    for (let i = 0; i < buf.length - 1; i++) {
      if (buf[i] === 0x0d && buf[i + 1] === 0x0a) return i;
    }
    return -1;
  }
}
