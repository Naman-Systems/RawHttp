# Architecture

## System overview

```
  ┌──────────┐   raw TCP      ┌───────────────────────────────────┐
  │  Client  │ ─────────────► │           RawHTTP Process          │
  │ (curl /  │                │                                   │
  │ browser) │ ◄───────────── │  net.createServer (port 8080)     │
  └──────────┘   raw TCP      │                                   │
                              │  ┌────────────┐  ┌─────────────┐  │
                              │  │ HttpParser │  │   Router    │  │
                              │  │ (stateful) │  │  (handler   │  │
                              │  │            │  │    map)     │  │
                              │  └────────────┘  └─────────────┘  │
                              │                                   │
                              │  ── proxy mode only ──────────── │
                              │                                   │
                              │  ┌─────────────┐  ┌───────────┐  │
                              │  │ DnsResolver │  │  Upstream │  │
                              │  │ (dgram UDP) │  │  TCP conn │  │
                              │  └─────────────┘  └───────────┘  │
                              └───────────────────────────────────┘
                                        │  UDP              │ raw TCP
                                        ▼                   ▼
                                  ┌──────────┐       ┌──────────┐
                                  │ 8.8.8.8  │       │ Upstream │
                                  │ (DNS)    │       │  Server  │
                                  └──────────┘       └──────────┘
```

---

## HTTP/1.1 message framing

HTTP/1.1 uses a text-based line-delimited format over TCP.  A request looks
exactly like this at the byte level:

```
┌───────────────────────────────────────────────────────────────┐
│  Request line                                                 │
│  METHOD SP request-target SP HTTP-version CRLF               │
│  e.g. "GET /index.html HTTP/1.1\r\n"                         │
├───────────────────────────────────────────────────────────────┤
│  Header fields (one per line)                                 │
│  field-name ":" OWS field-value OWS CRLF                     │
│  e.g. "Host: example.com\r\n"                                 │
│       "Content-Length: 42\r\n"                                │
├───────────────────────────────────────────────────────────────┤
│  Empty line (signals end of headers)                          │
│  CRLF                                                         │
├───────────────────────────────────────────────────────────────┤
│  Message body (if any)                                        │
│  Framed by Content-Length or Transfer-Encoding: chunked       │
└───────────────────────────────────────────────────────────────┘
```

### Body framing modes

**Content-Length** (simple):

```
Content-Length: 12\r\n
\r\n
Hello World!          ← exactly 12 bytes, no delimiters
```

**Transfer-Encoding: chunked** (streaming):

```
Transfer-Encoding: chunked\r\n
\r\n
B\r\n                 ← chunk size in hex (11)
Hello World\r\n       ← chunk data + CRLF
0\r\n                 ← last-chunk (size = 0)
\r\n                  ← end of chunked body
```

### TCP fragmentation

TCP is a stream protocol.  A single HTTP request may arrive across many
`data` events.  The `HttpParser` class handles this by accumulating bytes in
an internal `Buffer` and advancing through the parse state machine only when
enough bytes are available for the current state:

```
State machine:

  ┌─────────┐  found \r\n\r\n  ┌──────────────┐  N bytes read  ┌──────┐
  │ headers │ ──────────────► │  body_cl     │ ─────────────► │ done │
  └─────────┘                  └──────────────┘                └──────┘
      │          found \r\n\r\n  ┌──────────────┐  saw 0-chunk  │
      └─────────────────────── ► │ body_chunked │ ─────────────►┘
                                 └──────────────┘
```

Each call to `feed(chunk)` either returns:
- `null`          – more data needed, call again with the next segment
- `{ request }`   – full request parsed, body is a reassembled `Buffer`
- `{ error: N }`  – send HTTP status N to the client (400 or 431)

---

## DNS packet structure

DNS uses a binary format over UDP (RFC 1035).  Packets are at most 512 bytes
for standard queries (before EDNS0 extension).

```
┌─────────────────────────────────────────────────────────────────┐
│                         Header (12 bytes)                       │
│                                                                 │
│  0               1               2               3             │
│  0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7
│  ├───────────────────────────────┤                             │
│  │     Transaction ID (16 bits) │                             │
│  ├─┬────────┬─┬─┬─┬─┬───┬──────┤                             │
│  │Q│OPCODE  │A│T│R│R│ Z │RCODE │  ← Flags (16 bits)          │
│  │R│(4 bits)│A│C│D│A│(3)│(4)   │                             │
│  ├───────────────────────────────┤                             │
│  │          QDCOUNT (16)        │  ← # questions              │
│  ├───────────────────────────────┤                             │
│  │          ANCOUNT (16)        │  ← # answer RRs             │
│  ├───────────────────────────────┤                             │
│  │          NSCOUNT (16)        │  ← # authority RRs          │
│  ├───────────────────────────────┤                             │
│  │          ARCOUNT (16)        │  ← # additional RRs         │
│  └─────────────────────────────────────────────────────────────┘
│
│  Flags used in our queries:
│    QR  = 0  (query)
│    RD  = 1  (recursion desired — let 8.8.8.8 recurse for us)
│    All others = 0
│
│  Flags in responses:
│    QR  = 1  (response)
│    RA  = 1  (recursion available, set by 8.8.8.8)
│    RCODE = 0 (no error) or 3 (NXDOMAIN)
└─────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────┐
│                     Question Section                            │
│                                                                 │
│  QNAME: length-prefixed labels, terminated by 0x00             │
│  ┌──┬─────────┬──┬─────┬──┐                                    │
│  │07│ example │03│ com │00│  = "example.com"                   │
│  └──┴─────────┴──┴─────┴──┘                                    │
│  Each label: 1-byte length + that many ASCII bytes.            │
│                                                                 │
│  QTYPE  (2 bytes): 0x0001 = A record                           │
│  QCLASS (2 bytes): 0x0001 = IN (internet)                      │
└─────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────┐
│               Answer Section (one RR per answer)                │
│                                                                 │
│  NAME     (variable): name or compression pointer              │
│  TYPE     (2 bytes):  0x0001 = A                               │
│  CLASS    (2 bytes):  0x0001 = IN                              │
│  TTL      (4 bytes):  cache lifetime in seconds                │
│  RDLENGTH (2 bytes):  length of RDATA                          │
│  RDATA    (variable): for A record = 4 bytes IPv4 address      │
└─────────────────────────────────────────────────────────────────┘
```

### Name compression (0xC0 pointers)

DNS responses frequently reuse names from the question section.  Instead of
repeating "example.com" in the answer, the response uses a 2-byte pointer:

```
  Byte n:   1 1 x x x x x x   ← top 2 bits = 11 → this is a pointer
  Byte n+1: y y y y y y y y

  Pointer target = ((byte[n] & 0x3F) << 8) | byte[n+1]
  = byte offset in the full packet where the name continues
```

`parseResponse` handles this by tracking whether a pointer has been followed,
stopping the byte-count for the original stream position at the 2-byte
pointer (the jump is invisible to the offset calculation).

### Resolver flow

```
  resolve("example.com")
       │
       ├─► cache hit? ──yes──► return cached IPs
       │
       └─► build UDP query (buildQuery)
               │
               └─► dgram.send to 8.8.8.8:53
                       │
                       ├── response received ──► parseResponse ──► cache ──► return IPs
                       │
                       └── timeout (3s) ──► retry once ──► timeout ──► throw
```

---

## Reverse proxy request flow

```
  Client                Proxy (this code)             Upstream
    │                         │                           │
    │── TCP connect ──────────►│                           │
    │── HTTP request bytes ───►│                           │
    │   (may be fragmented)    │ HttpParser.feed()         │
    │                         │── DnsResolver.resolve() ──┤
    │                         │   (cache or UDP query)    │
    │                         │── TCP connect ────────────►│
    │                         │── rewritten HTTP request ─►│
    │                         │   (Host header rewritten)  │
    │                         │◄─ response chunk 1 ────────│
    │◄─ response chunk 1 ─────│                           │
    │                         │◄─ response chunk 2 ────────│
    │◄─ response chunk 2 ─────│                           │
    │          ...             │          ...              │
    │◄─ EOF ──────────────────│◄─ EOF ────────────────────│
    │── TCP close ────────────►│── TCP close ──────────────►│
```

Key invariants:
- Response bytes flow from upstream to client as they arrive; the body is
  never accumulated in memory before forwarding.
- If the upstream connection fails (ECONNREFUSED, timeout), the proxy writes
  a `502 Bad Gateway` response and closes the client socket cleanly.
- Each client request opens a fresh upstream connection (no connection
  pooling in this implementation).
