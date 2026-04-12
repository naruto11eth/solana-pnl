/**
 * Lowest-latency SOL balance-over-time solver.
 *
 * Algorithm: Bidirectional Pincer + Fabricated Slot Tokens + Recursive Subdivision
 *
 *   RTT 1: asc + desc parallel probe (2 calls). Collect first/last 100 txs.
 *          Short-circuit if the two sets overlap or either side returns < 100.
 *
 *   RTT 2: For any remaining gap, fabricate paginationToken = "<slot>:0" for
 *          N=16 equal-width slot segments inside the gap and fire all in parallel.
 *
 *   RTT 3+: Any segment that is still dense (full page + last tx still inside its
 *           boundary) is binary-split and its remaining range fetched in parallel.
 *           This gives exponential parallelism for dense segments instead of
 *           linear pagination.
 *
 * The balance curve is reconstructed from `meta.preBalances` and `meta.postBalances`
 * indexed by the wallet's position in `accountKeys + loadedAddresses.writable +
 * loadedAddresses.readonly` — which is the correct index space for versioned
 * transactions using Address Lookup Tables.
 */

import { rpcCall } from './rpc.js';

// ----------------------------------------------------------------------------
// Tunables
// ----------------------------------------------------------------------------

const PAGE_LIMIT = 100;

/**
 * Number of parallel segments to fire for the RTT 2 fan-out.
 *
 * Sized to match the shared HTTP Agent's `maxSockets` so the very first wave
 * fully saturates the connection pool instead of ramping up gradually through
 * recursive subdivision. Higher = more parallelism on busy wallets, more
 * wasted (empty) calls on medium wallets that didn't short-circuit RTT 1.
 *
 * Tradeoff is intentionally biased toward latency over credit cost: a
 * competition-grade indexer should burn credits to win the latency race, and
 * any wallet sparse enough to make 128 segments wasteful will short-circuit
 * in RTT 1 anyway and never reach this code.
 */
const INITIAL_SEGMENTS = 128;

const MAX_SUBDIVISION_DEPTH = 8;
/**
 * Minimum slot-range width below which we stop subdividing and fall back to
 * linear pagination. Solana produces ~2.5 slots/sec, so 10_000 slots ≈ 66 min
 * of wall time — narrow enough that a single cursor walk is cheap.
 */
const SUBDIVISION_MIN_WIDTH = 10_000;

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

interface GtfaFilters {
  slot?: { gte?: number; gt?: number; lte?: number; lt?: number };
  blockTime?: { gte?: number; gt?: number; lte?: number; lt?: number };
  status?: 'succeeded' | 'failed' | 'any';
  tokenAccounts?: 'none' | 'balanceChanged' | 'all';
}

interface GtfaParams {
  transactionDetails: 'signatures' | 'full';
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  paginationToken?: string;
  commitment?: 'confirmed' | 'finalized';
  encoding?: 'json' | 'jsonParsed' | 'base58' | 'base64';
  maxSupportedTransactionVersion?: number;
  filters?: GtfaFilters;
}

interface TxEntry {
  slot: number;
  blockTime: number | null;
  transactionIndex?: number;
  transaction: {
    signatures: string[];
    message: {
      accountKeys: string[];
    };
  };
  meta: {
    err: unknown | null;
    preBalances: number[];
    postBalances: number[];
    loadedAddresses?: { writable: string[]; readonly: string[] };
  };
}

interface GtfaResult {
  data: TxEntry[];
  paginationToken: string | null;
}

export interface BalancePoint {
  signature: string;
  slot: number;
  blockTime: number;
  /** Lamports balance of the wallet before this tx. */
  preBalance: bigint;
  /** Lamports balance of the wallet after this tx. */
  postBalance: bigint;
  /** postBalance - preBalance, in lamports. */
  delta: bigint;
}

export interface PnlResult {
  address: string;
  /** Ordered by slot ascending. */
  timeline: BalancePoint[];
  /** Total raw transactions seen (before balance-point extraction). */
  totalTxs: number;
  /** Balance before the first tx in the timeline, in lamports. */
  startBalance: bigint;
  /** Balance after the last tx in the timeline, in lamports. */
  endBalance: bigint;
  /** endBalance - startBalance. */
  netPnl: bigint;
  peakBalance: bigint;
  peakSlot: number;
  troughBalance: bigint;
  troughSlot: number;
  /** Total end-to-end latency in milliseconds. */
  latencyMs: number;
  /** Per-phase RTT breakdown (ms). */
  rttPhases: number[];
  /** Initial segment count chosen for phase 2. */
  initialSegments: number;
}

// ----------------------------------------------------------------------------
// Core algorithm
// ----------------------------------------------------------------------------

const BASE_OPTS: GtfaParams = {
  transactionDetails: 'full',
  limit: PAGE_LIMIT,
  commitment: 'confirmed',
  encoding: 'json',
  maxSupportedTransactionVersion: 0,
  // status: 'any' so failed transactions are included in the result set.
  // A failed Solana transaction still pays the fee from the fee-payer's
  // balance, so its pre/post diff is the fee delta and counts toward PnL.
  // Filtering to 'succeeded' would silently miss every failed tx's fee.
  filters: { status: 'any' },
};

async function gtfa(address: string, opts: GtfaParams): Promise<GtfaResult> {
  return rpcCall<GtfaResult>('getTransactionsForAddress', [address, opts]);
}

export async function computePnl(address: string): Promise<PnlResult> {
  const t0 = performance.now();
  const rttPhases: number[] = [];

  // --- Phase 1: Bidirectional probe ------------------------------------------
  const [ascResult, descResult] = await Promise.all([
    gtfa(address, { ...BASE_OPTS, sortOrder: 'asc' }),
    gtfa(address, { ...BASE_OPTS, sortOrder: 'desc' }),
  ]);
  rttPhases.push(performance.now() - t0);

  const seen = new Set<string>();
  const collected: TxEntry[] = [];
  for (const tx of [...ascResult.data, ...descResult.data]) {
    const sig = tx.transaction.signatures[0];
    if (sig && !seen.has(sig)) {
      seen.add(sig);
      collected.push(tx);
    }
  }

  // Short-circuit: one side didn't fill a full page → we've seen everything
  if (
    ascResult.data.length < PAGE_LIMIT ||
    descResult.data.length < PAGE_LIMIT
  ) {
    return buildResult(address, collected, t0, rttPhases, 0);
  }

  // Short-circuit: the two ends overlap → we've covered the full span
  const ascLast = ascResult.data[ascResult.data.length - 1].slot;
  const descLast = descResult.data[descResult.data.length - 1].slot;
  if (ascLast >= descLast) {
    return buildResult(address, collected, t0, rttPhases, 0);
  }

  // --- Phase 2: Segment the gap ---------------------------------------------
  // Gap is (ascLast, descLast). We've already seen ascLast itself; start one
  // slot past it. We've also seen descLast; end there exclusively.
  const gapStart = ascLast + 1;
  const gapEnd = descLast;
  if (gapStart >= gapEnd) {
    return buildResult(address, collected, t0, rttPhases, 0);
  }

  // Fan out into INITIAL_SEGMENTS parallel slot windows, sized to fully
  // saturate the HTTP Agent's socket pool on the very first wave. We tried an
  // adaptive count based on RTT 1 density estimates and it under-segmented
  // busy wallets — the first/last 100 txs of an active wallet sample the
  // sparser edges of its history, not the denser middle, so any density read
  // from the edges is biased low. Hardcoding a high segment count is simpler
  // and reliably wins on busy wallets at modest credit cost on medium ones.
  // Sparse wallets short-circuit before this code runs.
  const segmentWidth = Math.max(
    1,
    Math.ceil((gapEnd - gapStart) / INITIAL_SEGMENTS),
  );
  const segments: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < INITIAL_SEGMENTS; i++) {
    const start = gapStart + i * segmentWidth;
    const end =
      i === INITIAL_SEGMENTS - 1
        ? gapEnd
        : Math.min(gapEnd, gapStart + (i + 1) * segmentWidth);
    if (start < end) segments.push({ start, end });
  }

  const phase2Start = performance.now();
  const segmentBatches = await Promise.all(
    segments.map((seg) => fetchSegment(address, seg.start, seg.end, 0)),
  );
  rttPhases.push(performance.now() - phase2Start);

  for (const batch of segmentBatches) {
    for (const tx of batch) {
      const sig = tx.transaction.signatures[0];
      if (sig && !seen.has(sig)) {
        seen.add(sig);
        collected.push(tx);
      }
    }
  }

  return buildResult(address, collected, t0, rttPhases, segments.length);
}

/**
 * Fetch every transaction with slot ∈ [startSlot, endSlot) for the address.
 *
 * Uses a fabricated `paginationToken` of `"<startSlot>:0"` to start at any
 * point without needing a prior probe call. If the returned page is full AND
 * the last-seen slot is still inside the segment, the remaining range is
 * binary-split and fetched recursively in parallel.
 */
async function fetchSegment(
  address: string,
  startSlot: number,
  endSlot: number,
  depth: number,
): Promise<TxEntry[]> {
  if (startSlot >= endSlot) return [];

  const result = await gtfa(address, {
    ...BASE_OPTS,
    sortOrder: 'asc',
    paginationToken: `${startSlot}:0`,
  });

  // Keep only txs that actually belong to this segment.
  const inRange: TxEntry[] = [];
  for (const tx of result.data) {
    if (tx.slot >= startSlot && tx.slot < endSlot) inRange.push(tx);
  }

  // Page under-filled → this entry point is fully drained for our segment.
  if (result.data.length < PAGE_LIMIT) return inRange;

  // Page full. Check if we already walked past our boundary.
  const lastSlot = result.data[result.data.length - 1].slot;
  if (lastSlot >= endSlot - 1) return inRange;

  // More data exists inside the segment. Decide: subdivide or linear continue.
  const nextStart = lastSlot + 1;
  const remaining = endSlot - nextStart;

  if (depth < MAX_SUBDIVISION_DEPTH && remaining > SUBDIVISION_MIN_WIDTH) {
    // Binary split: fetch the two halves in parallel.
    const mid = nextStart + Math.floor(remaining / 2);
    const [left, right] = await Promise.all([
      fetchSegment(address, nextStart, mid, depth + 1),
      fetchSegment(address, mid, endSlot, depth + 1),
    ]);
    return [...inRange, ...left, ...right];
  }

  // Fall back to linear continuation for narrow ranges.
  const rest = await fetchSegment(address, nextStart, endSlot, depth + 1);
  return [...inRange, ...rest];
}

// ----------------------------------------------------------------------------
// Balance extraction + result assembly
// ----------------------------------------------------------------------------

function extractBalancePoint(
  tx: TxEntry,
  address: string,
): BalancePoint | null {
  // NOTE: do not skip txs with `meta.err` set. A failed transaction still
  // debits the fee from the fee-payer's balance, so its pre/post diff is
  // the real fee delta and contributes to PnL. Skipping failed txs here
  // would produce a wrong total on any wallet that retries (bots,
  // arbitrage, anything routing through Jupiter that occasionally misses).

  // Solana's pre/postBalances arrays are indexed by
  //   [static_account_keys, loaded_writable, loaded_readonly]
  // in that order. For legacy txs `loadedAddresses` is absent; for v0 txs with
  // an Address Lookup Table, the wallet may only appear in the loaded section.
  const staticKeys = tx.transaction.message.accountKeys;
  const writable = tx.meta.loadedAddresses?.writable ?? [];
  const readonly = tx.meta.loadedAddresses?.readonly ?? [];
  const allKeys = [...staticKeys, ...writable, ...readonly];

  const idx = allKeys.indexOf(address);
  if (idx < 0) return null;
  if (idx >= tx.meta.preBalances.length || idx >= tx.meta.postBalances.length) {
    return null;
  }

  const pre = BigInt(tx.meta.preBalances[idx]);
  const post = BigInt(tx.meta.postBalances[idx]);

  return {
    signature: tx.transaction.signatures[0] ?? '',
    slot: tx.slot,
    blockTime: tx.blockTime ?? 0,
    preBalance: pre,
    postBalance: post,
    delta: post - pre,
  };
}

function buildResult(
  address: string,
  txs: TxEntry[],
  t0: number,
  rttPhases: number[],
  initialSegments: number,
): PnlResult {
  txs.sort(
    (a, b) =>
      a.slot - b.slot || (a.transactionIndex ?? 0) - (b.transactionIndex ?? 0),
  );

  const timeline: BalancePoint[] = [];
  for (const tx of txs) {
    const point = extractBalancePoint(tx, address);
    if (point) timeline.push(point);
  }

  const latencyMs = performance.now() - t0;

  if (timeline.length === 0) {
    return {
      address,
      timeline: [],
      totalTxs: txs.length,
      startBalance: 0n,
      endBalance: 0n,
      netPnl: 0n,
      peakBalance: 0n,
      peakSlot: 0,
      troughBalance: 0n,
      troughSlot: 0,
      latencyMs,
      rttPhases,
      initialSegments,
    };
  }

  const startBalance = timeline[0].preBalance;
  const endBalance = timeline[timeline.length - 1].postBalance;

  let peakBalance = timeline[0].postBalance;
  let peakSlot = timeline[0].slot;
  let troughBalance = timeline[0].postBalance;
  let troughSlot = timeline[0].slot;
  for (const p of timeline) {
    if (p.postBalance > peakBalance) {
      peakBalance = p.postBalance;
      peakSlot = p.slot;
    }
    if (p.postBalance < troughBalance) {
      troughBalance = p.postBalance;
      troughSlot = p.slot;
    }
  }

  return {
    address,
    timeline,
    totalTxs: txs.length,
    startBalance,
    endBalance,
    netPnl: endBalance - startBalance,
    peakBalance,
    peakSlot,
    troughBalance,
    troughSlot,
    latencyMs,
    rttPhases,
    initialSegments,
  };
}
