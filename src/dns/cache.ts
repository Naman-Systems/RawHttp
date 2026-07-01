// Simple in-memory DNS cache that respects TTL.
// Keys are lowercase hostnames; values are resolved IPv4 address arrays
// plus an expiry timestamp.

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

  // Returns cached IPs for hostname, or null if the entry is absent or expired.
  get(hostname: string): string[] | null {
    const entry = this.entries.get(hostname.toLowerCase());
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.entries.delete(hostname.toLowerCase());
      return null;
    }
    return entry.ips;
  }

  // Store IPs for hostname.  ttlSeconds comes from the DNS response; it is
  // overridden by ttlOverrideSeconds if one was given at construction time.
  set(hostname: string, ips: string[], ttlSeconds: number): void {
    const effectiveTtl = this.ttlOverride ?? ttlSeconds;
    this.entries.set(hostname.toLowerCase(), {
      ips,
      expiresAt: Date.now() + effectiveTtl * 1000,
    });
  }

  // Remove all entries (used in tests).
  clear(): void {
    this.entries.clear();
  }

  // Number of live (non-expired) entries.
  get size(): number {
    const now = Date.now();
    let count = 0;
    for (const entry of this.entries.values()) {
      if (now <= entry.expiresAt) count++;
    }
    return count;
  }
}
