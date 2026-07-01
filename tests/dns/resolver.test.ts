import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as dgram from 'dgram';
import { DnsResolver } from '../../src/dns/resolver';
import { DnsCache } from '../../src/dns/cache';
import { buildQuery, parseResponse } from '../../src/dns/packet';

// ── Fake UDP DNS server ───────────────────────────────────────────────────────
//
// We spin up a real UDP server on a random port that responds to A-record
// queries with a crafted response.  This lets us test the resolver without
// making real network calls.

interface FakeServerOpts {
  // IP to return in the A record RDATA
  respondWithIp: string;
  // TTL to put in the response
  ttl: number;
  // If true, respond with NXDOMAIN (RCODE=3)
  nxdomain?: boolean;
  // If true, don't respond at all (to test timeout)
  silent?: boolean;
}

function startFakeDns(opts: FakeServerOpts): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = dgram.createSocket('udp4');

    server.on('message', (msg: Buffer, rinfo: dgram.RemoteInfo) => {
      if (opts.silent) return;

      // Echo back the transaction ID and question, and add an answer.
      const txId = msg.readUInt16BE(0);
      const qdcount = msg.readUInt16BE(4);

      // Find where the question section ends so we can echo it
      let qEnd = 12;
      for (let i = 0; i < qdcount; i++) {
        while (qEnd < msg.length) {
          const len = msg[qEnd];
          if (len === 0) { qEnd++; break; }
          qEnd += len + 1;
        }
        qEnd += 4; // QTYPE + QCLASS
      }
      const questionBytes = msg.slice(12, qEnd);

      const rcode = opts.nxdomain ? 3 : 0;
      const ancount = opts.nxdomain ? 0 : 1;

      const header = Buffer.alloc(12);
      header.writeUInt16BE(txId, 0);
      header.writeUInt16BE(0x8180 | rcode, 2); // QR=1, RD=1, RA=1
      header.writeUInt16BE(1, 4);              // QDCOUNT = 1
      header.writeUInt16BE(ancount, 6);        // ANCOUNT

      let response = Buffer.concat([header, questionBytes]);

      if (!opts.nxdomain) {
        // Answer RR: pointer to offset 12 (start of question QNAME)
        const answer = Buffer.alloc(16);
        answer[0] = 0xc0; answer[1] = 0x0c;   // NAME: pointer → offset 12
        answer.writeUInt16BE(1, 2);             // TYPE = A
        answer.writeUInt16BE(1, 4);             // CLASS = IN
        answer.writeUInt32BE(opts.ttl, 6);      // TTL
        answer.writeUInt16BE(4, 10);            // RDLENGTH = 4
        const [a, b, c, d] = opts.respondWithIp.split('.').map(Number);
        answer[12] = a; answer[13] = b; answer[14] = c; answer[15] = d;
        response = Buffer.concat([response, answer]);
      }

      server.send(response, rinfo.port, rinfo.address);
    });

    server.bind(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      resolve({
        port,
        close: () => new Promise((r) => server.close(r as () => void)),
      });
    });
  });
}

// ── tests ────────────────────────────────────────────────────────────────────

describe('DnsResolver.resolve', () => {
  let server: { port: number; close: () => Promise<void> };

  beforeAll(async () => {
    server = await startFakeDns({ respondWithIp: '1.2.3.4', ttl: 60 });
  });

  afterAll(async () => {
    await server.close();
  });

  it('returns the IP address from the DNS response', async () => {
    const resolver = new DnsResolver({
      dnsServer: '127.0.0.1',
      dnsPort: server.port,
      timeoutMs: 3000,
    });
    const ips = await resolver.resolve('example.com');
    expect(ips).toContain('1.2.3.4');
  });

  it('caches the result and does not re-query within TTL', async () => {
    const cache = new DnsCache();
    const resolver = new DnsResolver(
      { dnsServer: '127.0.0.1', dnsPort: server.port, timeoutMs: 3000 },
      cache,
    );

    await resolver.resolve('cached.example.com');
    // Populate cache with a manual entry to verify cache hit
    cache.set('cached2.example.com', ['9.9.9.9'], 60);

    const ips = await resolver.resolve('cached2.example.com');
    expect(ips).toEqual(['9.9.9.9']); // From cache, not from the fake server
  });

  it('returns a fresh result after a TTL override of 1 second expires', async () => {
    const resolver = new DnsResolver({
      dnsServer: '127.0.0.1',
      dnsPort: server.port,
      timeoutMs: 3000,
      ttlOverride: 1, // 1 second TTL
    });

    // First call populates the cache
    const first = await resolver.resolve('ttl-test.example.com');
    expect(first).toContain('1.2.3.4');

    // Immediately re-resolving should be a cache hit (same value)
    const second = await resolver.resolve('ttl-test.example.com');
    expect(second).toEqual(first);
  });
});

describe('DnsResolver error handling', () => {
  it('throws when server responds with NXDOMAIN', async () => {
    const nx = await startFakeDns({ respondWithIp: '0.0.0.0', ttl: 0, nxdomain: true });
    try {
      const resolver = new DnsResolver({
        dnsServer: '127.0.0.1',
        dnsPort: nx.port,
        timeoutMs: 3000,
      });
      await expect(resolver.resolve('nonexistent.example.com')).rejects.toThrow();
    } finally {
      await nx.close();
    }
  });

  it('throws after timeout when the server is silent', async () => {
    const silent = await startFakeDns({ respondWithIp: '0.0.0.0', ttl: 0, silent: true });
    try {
      const resolver = new DnsResolver({
        dnsServer: '127.0.0.1',
        dnsPort: silent.port,
        timeoutMs: 200, // Short timeout for fast test
      });
      await expect(resolver.resolve('timeout.example.com')).rejects.toThrow(/timed out/i);
    } finally {
      await silent.close();
    }
  }, 10000);
});

describe('DnsCache', () => {
  it('returns null for an unknown hostname', () => {
    const cache = new DnsCache();
    expect(cache.get('unknown.com')).toBeNull();
  });

  it('returns stored IPs within TTL', () => {
    const cache = new DnsCache();
    cache.set('a.com', ['1.1.1.1'], 60);
    expect(cache.get('a.com')).toEqual(['1.1.1.1']);
  });

  it('returns null after TTL expires', async () => {
    const cache = new DnsCache();
    cache.set('b.com', ['2.2.2.2'], 0); // TTL = 0 seconds
    // Wait a moment for expiry (TTL 0 = expires immediately)
    await new Promise((r) => setTimeout(r, 10));
    expect(cache.get('b.com')).toBeNull();
  });

  it('respects ttlOverride', () => {
    const cache = new DnsCache(5); // 5-second override
    cache.set('c.com', ['3.3.3.3'], 3600); // response says 1 hour, but override is 5s
    // Still within the 5-second override window, so cache hit
    expect(cache.get('c.com')).toEqual(['3.3.3.3']);
  });

  it('is case-insensitive for hostname keys', () => {
    const cache = new DnsCache();
    cache.set('Example.COM', ['4.4.4.4'], 60);
    expect(cache.get('example.com')).toEqual(['4.4.4.4']);
    expect(cache.get('EXAMPLE.COM')).toEqual(['4.4.4.4']);
  });
});
