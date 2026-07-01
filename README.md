# RawHttp

I built this to actually understand what happens at the byte level when a client sends an HTTP request. Everything is on raw sockets — the HTTP parser, the DNS resolver, the reverse proxy. No `http`, `dns`, or any third-party protocol library.

This is a learning project. Don't run it in production.

---

## What's here

**HTTP/1.1 server** on a raw TCP socket (`net.createServer`). Parses incoming bytes by hand — request line, headers, body. Handles both `Content-Length` and chunked bodies. TCP fragmentation is treated as the normal case; requests split across multiple `data` events are reassembled correctly.

**Custom DNS resolver** that builds A-record query packets and parses responses using `dgram`. Handles DNS name compression pointers (the `0xC0` pointer bytes that real servers send). Caches results by TTL.

**Reverse proxy** that chains the two together: accepts a client request, resolves the upstream hostname through the custom resolver, opens a plain TCP connection to the returned IP, and streams the response back chunk by chunk without buffering the whole body.

---

## Quickstart

```bash
npm install
```

### Standalone server

```bash
npx ts-node src/cli.ts server --listen-port 8080
```

```bash
curl http://localhost:8080/
curl http://localhost:8080/headers
curl -X POST -d "hello" http://localhost:8080/echo
```

### Reverse proxy

```bash
npx ts-node src/cli.ts proxy \
  --listen-port 8080 \
  --upstream-host example.com \
  --upstream-port 80
```

```bash
curl -v http://localhost:8080/
```

The proxy sends a hand-built DNS query to 8.8.8.8 over UDP, resolves `example.com` to an IP, opens a raw TCP connection, rewrites the `Host` header, and pipes the response back as it arrives.

---

## Tests

```bash
npm test
```

50 tests. The HTTP parser tests use real request bytes as `Buffer` fixtures and cover TCP fragmentation (request split across two chunks), chunked bodies, oversized headers (431), and malformed request lines (400). The DNS tests use a fake UDP server so nothing hits the network. The proxy tests spin up a real fake upstream and verify streaming.

```bash
npm run test:watch   # re-run on file changes
```

---

## Build

```bash
npm run build        # tsc → dist/
node dist/cli.js server --listen-port 8080
node dist/cli.js proxy --upstream-host example.com
```

---

## CLI

```
server
  -p, --listen-port <port>          default: 8080

proxy
  --upstream-host <hostname>        required
  --upstream-port <port>            default: 80
  -p, --listen-port <port>          default: 8080
  --dns-server <ip>                 default: 8.8.8.8
  --dns-port <port>                 default: 53
  --cache-ttl-override <seconds>    override DNS TTL (handy for watching re-resolution)
```

Demo routes (server mode):

| Method | Path      | What it does                     |
|--------|-----------|----------------------------------|
| GET    | /         | Returns a greeting               |
| GET    | /headers  | Returns received headers as JSON |
| GET    | /echo     | Echoes the request body back     |
| POST   | /echo     | Echoes the request body back     |

---

## Project layout

```
src/
  http/
    parser.ts          stateful HTTP/1.1 parser — accumulates across TCP data events
    responseWriter.ts  build raw response buffers
    router.ts          method + path → handler function
    server.ts          net.createServer connection handling

  dns/
    packet.ts          encode query / decode response (compression pointers included)
    cache.ts           in-memory TTL cache
    resolver.ts        dgram socket, 3s timeout, one retry, TTL cache

  proxy/
    reverseProxy.ts    resolve → connect → forward → stream back

  cli.ts               commander entry point for server and proxy modes

tests/
  http/
    parser.test.ts     byte-level fixtures, fragmentation, error paths
    server.test.ts     live server on ephemeral port, real socket requests
  dns/
    packet.test.ts     buildQuery byte-by-byte, parseResponse with compression
    resolver.test.ts   fake UDP DNS server, no real network
  proxy/
    reverseProxy.test.ts   fake upstream, forwarding, 502 on failure
```

---

## Limitations

- **No TLS.** Plain HTTP only. Put nginx or Cloudflare in front if you need HTTPS.
- **HTTP/1.1 only.** No HTTP/2, no WebSockets, no upgrade handling.
- **A records only.** The resolver doesn't follow CNAME chains or do AAAA.
- **Single upstream.** No host-based routing or load balancing.
- **No DNS recursion.** We set RD=1 and let 8.8.8.8 recurse for us.
- **Not hardened.** No graceful shutdown, connection pooling, or per-request timeouts beyond DNS.

---

## Why no `http` module?

The `http` module (and every HTTP library) abstracts away the framing. That's exactly what this project is meant to expose. Reading `parser.ts` and `packet.ts` should tell you more about how HTTP and DNS actually work than most blog posts.
