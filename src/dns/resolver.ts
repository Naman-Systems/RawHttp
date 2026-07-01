import * as dgram from 'dgram';
import { buildQuery, parseResponse } from './packet';
import { DnsCache } from './cache';

export interface ResolverOptions {
  // IP address of the upstream DNS server (default 8.8.8.8)
  dnsServer: string;
  // UDP port of the DNS server (default 53)
  dnsPort: number;
  // Query timeout in milliseconds before we retry once (default 3000)
  timeoutMs: number;
  // If set, override DNS response TTL in the cache
  ttlOverride?: number;
}

const DEFAULT_OPTIONS: ResolverOptions = {
  dnsServer: '8.8.8.8',
  dnsPort: 53,
  timeoutMs: 3000,
};

export class DnsResolver {
  private readonly options: ResolverOptions;
  private readonly cache: DnsCache;

  constructor(options: Partial<ResolverOptions> = {}, cache?: DnsCache) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.cache = cache ?? new DnsCache(this.options.ttlOverride);
  }

  // Resolve hostname to a list of IPv4 addresses.
  // Checks the cache first, then sends a UDP A-record query.
  // Retries once on timeout before throwing.
  async resolve(hostname: string): Promise<string[]> {
    const cached = this.cache.get(hostname);
    if (cached) return cached;

    // Random 16-bit transaction ID
    const txId = Math.floor(Math.random() * 0xffff);
    const query = buildQuery(hostname, txId);

    let response;
    try {
      response = await this._sendQuery(query, txId);
    } catch (err) {
      if (err instanceof Error && err.message.includes('timed out')) {
        // One retry on timeout; UDP has no delivery guarantee
        response = await this._sendQuery(query, txId);
      } else {
        throw err;
      }
    }

    const ips = response.records.map((r) => r.ip);
    if (ips.length === 0) {
      throw new Error(`No A records found for ${hostname}`);
    }

    // Cache using the minimum TTL from all returned records
    const minTtl = response.records.reduce((m, r) => Math.min(m, r.ttl), Infinity);
    this.cache.set(hostname, ips, minTtl);

    return ips;
  }

  // Send a single UDP DNS query and return the parsed response.
  // Rejects after options.timeoutMs milliseconds.
  private _sendQuery(query: Buffer, expectedTxId: number): Promise<ReturnType<typeof parseResponse>> {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      let done = false;

      const cleanup = (err?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { socket.close(); } catch { /* already closed */ }
        if (err) reject(err);
      };

      const timer = setTimeout(() => {
        cleanup(new Error(`DNS query timed out after ${this.options.timeoutMs}ms`));
      }, this.options.timeoutMs);

      socket.on('error', (err) => cleanup(err));

      socket.on('message', (msg: Buffer) => {
        if (done) return;
        try {
          const parsed = parseResponse(msg);
          // Match transaction ID to ignore stray responses
          if (parsed.id !== expectedTxId) return;
          done = true;
          clearTimeout(timer);
          try { socket.close(); } catch { /* already closed */ }
          resolve(parsed);
        } catch (err) {
          cleanup(err instanceof Error ? err : new Error(String(err)));
        }
      });

      socket.send(
        query,
        0,
        query.length,
        this.options.dnsPort,
        this.options.dnsServer,
        (err) => {
          if (err) cleanup(err);
        },
      );
    });
  }

  // Expose the cache so the proxy can inspect it (used in tests and CLI)
  get cache_(): DnsCache {
    return this.cache;
  }
}
