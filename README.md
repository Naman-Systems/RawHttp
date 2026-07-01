# BasicsRawHTTP

A minimal HTTP/1.1 server and reverse proxy built directly on raw TCP sockets
(`net`), with a custom DNS resolver built on raw UDP (`dgram`).  No `http`,
`https`, or `dns` Node modules.  No third-party HTTP or DNS parsing libraries.

The goal is protocol-level understanding: every byte of an HTTP message and
every field in a DNS packet is handled by hand.

**Not a production proxy.**  HTTP/1.1 only, no TLS, no HTTP/2, not tuned for
throughput.  The value is in reading the source.

---

## Quickstart

### Requirements

- Node.js >= 20
- npm

### Install

```bash
npm install
```

### Run the standalone HTTP server

```bash
npm run dev:server -- server --listen-port 8080
```

Then:

```bash
curl http://localhost:8080/
curl http://localhost:8080/headers
curl -X POST -d "hello" http://localhost:8080/echo
```

### Run the reverse proxy

```bash
npm run dev:proxy -- proxy \
  --listen-port 8080 \
  --upstream-host example.com \
  --upstream-port 80 \
  --dns-server 8.8.8.8
```

Then:

```bash
curl -v http://localhost:8080/
```

The proxy resolves `example.com` via a hand-built UDP DNS query, opens a raw
TCP socket to the result, forwards your HTTP request (rewriting the `Host`
header), and pipes the response back chunk by chunk.

### Build

```bash
npm run build     # compiles TypeScript → dist/
npm start:server  # runs compiled output
npm start:proxy
```

### Test

```bash
npm test          # run all tests once
npm run test:watch
```

---

## CLI reference

### `server` mode

```
node dist/cli.js server [options]

Options:
  -p, --listen-port <port>    Port to listen on (default: 8080)
  --dns-server <ip>           DNS server (default: 8.8.8.8, unused in server mode)
```

Demo routes:

| Method | Path      | Description                              |
|--------|-----------|------------------------------------------|
| GET    | /         | Returns a greeting string                |
| GET    | /headers  | Returns request headers as JSON          |
| GET    | /echo     | Echoes the request body                  |
| POST   | /echo     | Echoes the request body                  |

### `proxy` mode

```
node dist/cli.js proxy [options]

Required:
  --upstream-host <hostname>  Hostname to proxy requests to

Options:
  -p, --listen-port <port>    Listening port (default: 8080)
  --upstream-port <port>      Upstream port (default: 80)
  --dns-server <ip>           DNS resolver IP (default: 8.8.8.8)
  --dns-port <port>           DNS resolver port (default: 53)
  --cache-ttl-override <sec>  Override DNS TTL for demo purposes
```

---

## Project structure

```
src/
  http/
    parser.ts          Stateful HTTP/1.1 request parser (handles TCP fragmentation)
    responseWriter.ts  Builds raw HTTP/1.1 response buffers
    router.ts          Handler map (method + path → response)
    server.ts          net.createServer wiring
  dns/
    packet.ts          Pure encode/decode of DNS messages (A record + compression)
    cache.ts           In-memory TTL cache for resolved addresses
    resolver.ts        UDP socket + timeout/retry + cache integration
  proxy/
    reverseProxy.ts    Ties http + dns: accept → resolve → forward → stream back
  cli.ts               commander-based entry point

tests/
  http/
    parser.test.ts     Unit tests with byte-level fixtures and TCP fragmentation
    server.test.ts     Integration tests against a live server on an ephemeral port
  dns/
    packet.test.ts     Byte-by-byte tests for buildQuery and parseResponse
    resolver.test.ts   Tests against a fake UDP DNS server; no real network calls
  proxy/
    reverseProxy.test.ts  End-to-end tests with a fake upstream and the real proxy
```

---

## Limitations (documented explicitly)

- **No TLS.**  Plain HTTP only.  For HTTPS you need a terminator in front.
- **HTTP/1.1 only.**  No HTTP/2, no WebSockets.
- **A records only.**  The DNS resolver does not handle CNAME chains, AAAA,
  MX, or any other record types.
- **Single upstream.**  The proxy routes all traffic to one configured host.
- **No DNS recursion.**  The resolver sends a query with RD=1 and relies on
  the upstream DNS server (e.g. 8.8.8.8) to perform recursion.
- **Not production-ready.**  Missing: connection pooling, request timeouts,
  graceful shutdown, health checks, logging, metrics.
