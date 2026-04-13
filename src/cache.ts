/**
 * Process-local LRU cache for `computePnl` results.
 *
 * Off by default — the CLI and bench never touch it, so the headline
 * latency numbers reflect cold work. The cache is intended for callers
 * that embed `computePnl` programmatically (a server, a long-running
 * batch job, etc.) and care about repeat queries on the same wallet.
 *
 * Semantics:
 *   - Keyed on lowercased `address`.
 *   - LRU eviction at `maxSize` (default 256). Insertion-order Map gives
 *     us LRU for free without dragging in a dep.
 *   - TTL eviction at `ttlMs` (default 30 s). Tunable via `setTtl()` /
 *     `setMaxSize()` for callers that want stricter freshness.
 *   - Hit re-inserts to bump recency; miss returns `undefined`.
 *
 * No on-disk persistence. Persisting an unbounded balance-curve array per
 * wallet to disk is the kind of feature that grows out of one user's needs;
 * not building it speculatively. The hooks are here (`get`/`set`) for any
 * caller that wants to wrap an external store on top.
 */

import type { PnlResult } from './pnl.js';

interface CacheEntry {
  result: PnlResult;
  insertedAt: number;
}

class PnlCache {
  private readonly map = new Map<string, CacheEntry>();
  private maxSize = 256;
  private ttlMs = 30_000;
  private hits = 0;
  private misses = 0;

  /** Look up a cached result. Returns `undefined` on miss or if expired. */
  get(address: string): PnlResult | undefined {
    const key = address.toLowerCase();
    const entry = this.map.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    if (Date.now() - entry.insertedAt > this.ttlMs) {
      this.map.delete(key);
      this.misses++;
      return undefined;
    }
    // LRU bump: re-insert to move to the back of the insertion order.
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits++;
    return entry.result;
  }

  /** Store a freshly-computed result. */
  set(address: string, result: PnlResult): void {
    const key = address.toLowerCase();
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { result, insertedAt: Date.now() });
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  /** Drop everything. Useful for tests. */
  clear(): void {
    this.map.clear();
    this.hits = 0;
    this.misses = 0;
  }

  /** Tunables — set before use; don't change while a workload is running. */
  setMaxSize(n: number): void {
    this.maxSize = Math.max(1, n);
  }

  setTtl(ms: number): void {
    this.ttlMs = Math.max(0, ms);
  }

  stats(): { size: number; hits: number; misses: number; hitRate: number } {
    const total = this.hits + this.misses;
    return {
      size: this.map.size,
      hits: this.hits,
      misses: this.misses,
      hitRate: total === 0 ? 0 : this.hits / total,
    };
  }
}

export const pnlCache = new PnlCache();
