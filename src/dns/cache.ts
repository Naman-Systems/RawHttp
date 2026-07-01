// In-memory DNS cache keyed by lowercase hostname.
// TTL comes from the DNS response unless overridden at construction time.

interface CacheEntry {
  ips: string[];
  expiresAt: number; // Date.now() + ttl * 1000
}

export class DnsCache {
  private readonly entries: Map<string, CacheEntry> = new Map();
  // When set, overrides the TTL from DNS responses (useful for demos)
  private readonly ttlOverride: number | undefined;

  constructor(ttlOverrideSeconds?: number) {
    this.ttlOverride = ttlOverrideSeconds;
  }

  get(hostname: string): string[] | null {
    const entry = this.entries.get(hostname.toLowerCase());
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.entries.delete(hostname.toLowerCase());
      return null;
    }
    return entry.ips;
  }

  set(hostname: string, ips: string[], ttlSeconds: number): void {
    const effectiveTtl = this.ttlOverride ?? ttlSeconds;
    this.entries.set(hostname.toLowerCase(), {
      ips,
      expiresAt: Date.now() + effectiveTtl * 1000,
    });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    const now = Date.now();
    let count = 0;
    for (const entry of this.entries.values()) {
      if (now <= entry.expiresAt) count++;
    }
    return count;
  }
}
