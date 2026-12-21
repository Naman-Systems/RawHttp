# RawHttp

**An HTTP/1.1 server, DNS resolver and streaming reverse proxy, built from raw sockets up.**

No `http`. No `dns`. No third-party protocol libraries. Just `net`, `dgram` and bytes.

I built this to understand what actually happens at the byte level when a client sends an HTTP request.

> **Note:** This is a learning project. Don't run it in production.

---

## Contents

- [Highlights](#highlights)
- [How a request flows](#how-a-request-flows)
- [Quickstart](#quickstart)
- [CLI reference](#cli-reference)
- [Testing](#testing)
- [Project layout](#project-layout)
- [Limitations](#limitations)
- [Why no `http` module?](#why-no-http-module)

---

## Highlights

### HTTP/1.1 server
- Parses the request line, headers and body by hand, on top of `net.createServer`
- Handles both `Content-Length` and chunked bodies
- Treats TCP fragmentation as the normal case: requests split across several `data` events are reassembled
- Rejects oversized headers (`431`) and malformed request lines (`400`)

### DNS resolver
- Builds A-record query packets and parses the responses over `dgram`
- Follows name compression pointers (the `0xC0` bytes real servers send)
- Caches results by TTL, with a 3-second timeout and one retry

### Reverse proxy
- Resolves the upstream hostname through the custom resolver
- Opens a plain TCP connection and rewrites the `Host` header
- Streams the response back chunk by chunk, without buffering the whole body
- Returns `502` when the upstream fails

---

## How a request flows

In proxy mode:

```mermaid
sequenceDiagram
    participant C as Client
    participant P as RawHttp proxy
    participant D as DNS server (8.8.8.8)
    participant U as Upstream

    C->>P: HTTP request (TCP)
    Note over P: Parse bytes, reassemble fragments
    opt Not in TTL cache
        P->>D: A-record query (UDP)
        D-->>P: IP address + TTL
    end
    P->>U: Connect and forward (Host rewritten)
    loop As data arrives
        U-->>P: Response chunk
        P-->>C: Response chunk
    end
```

---

## Quickstart

```bash
git clone <repo-url>
cd <repo-folder>
npm install
```

### Run the server

```bash
npx ts-node src/cli.ts server --listen-port 8080
```

In another terminal:

```bash
curl http://localhost:8080/
curl http://localhost:8080/headers
curl -X POST -d "hello" http://localhost:8080/echo
```

| Method | Path       | What it does                     |
|--------|------------|----------------------------------|
| `GET`  | `/`        | Returns a greeting               |
| `GET`  | `/headers` | Returns received headers as JSON |
| `GET`  | `/echo`    | Echoes the request body back     |
| `POST` | `/echo`    | Echoes the request body back     |

### Run the reverse proxy

Stop the server first, since both use port 8080 here.

```bash
npx ts-node src/cli.ts proxy \
  --listen-port 8080 \
  --upstream-host example.com \
  --upstream-port 80
```

```bash
curl -v http://localhost:8080/
```

### Build and run compiled output

```bash
npm run build        # tsc → dist/
node dist/cli.js server --listen-port 8080
node dist/cli.js proxy --upstream-host example.com
```

---

## CLI reference

### `server`

| Option                    | Default | Description    |
|---------------------------|---------|----------------|
| `-p, --listen-port <port>` | `8080`  | Port to listen on |

### `proxy`

| Option                           | Default      | Description |
|----------------------------------|--------------|-------------|
| `--upstream-host <hostname>`     | *(required)* | Host to forward requests to |
| `--upstream-port <port>`         | `80`         | Upstream port |
| `-p, --listen-port <port>`       | `8080`       | Port to listen on |
| `--dns-server <ip>`              | `8.8.8.8`    | DNS server to query |
| `--dns-port <port>`              | `53`         | DNS server port |
| `--cache-ttl-override <seconds>` | record's TTL | Override the DNS TTL (handy for watching re-resolution) |

---

## Testing

```bash
npm test             # run all 50 tests
npm run test:watch   # re-run on file changes
```

| Area   | How it's tested |
|--------|-----------------|
| Parser | Real request bytes as `Buffer` fixtures: fragmentation, chunked bodies, `431` and `400` paths |
| Server | Live server on an ephemeral port, real socket requests |
| DNS    | Byte-by-byte query checks, compressed responses, and a fake UDP server (no real network) |
| Proxy  | A real fake upstream: forwarding, streaming and `502` on failure |

---

## Project layout

```
src/
  http/
    parser.ts          stateful HTTP/1.1 parser, accumulates across TCP data events
    responseWriter.ts  builds raw response buffers
    router.ts          method + path → handler function
    server.ts          net.createServer connection handling

  dns/
    packet.ts          encode query / decode response (including compression pointers)
    cache.ts           in-memory TTL cache
    resolver.ts        dgram socket, 3s timeout, one retry

  proxy/
    reverseProxy.ts    resolve → connect → forward → stream back

  cli.ts               commander entry point for server and proxy modes

tests/
  http/
    parser.test.ts
    server.test.ts
  dns/
    packet.test.ts
    resolver.test.ts
  proxy/
    reverseProxy.test.ts
```

**Start reading at** `src/http/parser.ts` and `src/dns/packet.ts`. That's where most of the protocol detail lives.

---

## Limitations

| Limitation | Detail |
|------------|--------|
| No TLS | Plain HTTP only. Put nginx or Cloudflare in front if you need HTTPS. |
| HTTP/1.1 only | No HTTP/2, WebSockets or upgrade handling. |
| A records only | The resolver doesn't follow CNAME chains or query AAAA. |
| No own recursion | Queries set `RD=1` and let the upstream DNS server recurse. |
| Single upstream | No host-based routing or load balancing. |
| Not hardened | No graceful shutdown, connection pooling, or per-request timeouts beyond DNS. |

---

## Why no `http` module?

The `http` module, like every HTTP library, abstracts away the framing. That framing is exactly what this project is meant to expose. Reading `parser.ts` and `packet.ts` should tell you more about how HTTP and DNS work than most blog posts.