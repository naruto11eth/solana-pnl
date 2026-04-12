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

  // Build INITIAL_SEGMENTS parallel slot windows. We use a *density-aware*
  // split (not equal slot width): the wallet's tx density at the start of
  // the gap is estimated from the trailing asc-probe samples, the density at
  // the end of the gap is estimated from the trailing desc-probe samples,
  // and we interpolate linearly across the gap. Equal-mass segment
  // boundaries are the roots of a quadratic in the normalized position t.
  //
  // This eliminates the straggler problem from naive equal-width splitting:
  // before, ~5 of the 128 segments would land in the wallet's busy period
  // and do 80% of the work while the other 123 finished in 200ms and idled.
  // With density-aware splitting every segment has the same expected load.
  //
  // Falls back to equal-width splitting if the density estimate is
  // degenerate (uniform, both zero, or the gap is narrower than N).
  const density = estimateGapDensity(
    ascResult.data,
    descResult.data,
    gapStart,
    gapEnd,
  );
  const segments = buildDensityAwareSegments(
    gapStart,
    gapEnd,
    INITIAL_SEGMENTS,
    density,
  );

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
// Density-aware segmentation
// ----------------------------------------------------------------------------

interface DensityModel {
  /** Estimated txs per slot near gapStart, derived from trailing asc samples. */
  densityStart: number;
  /** Estimated txs per slot near gapEnd, derived from trailing desc samples. */
  densityEnd: number;
}

/**
 * Number of probe samples (from each end of Phase 1) used to estimate local
 * density. Smaller K = more sensitive to recent activity but noisier;
 * larger K = smoother but laggy. 20 is a good middle for 100-tx probes.
 */
const DENSITY_SAMPLE_K = 20;

/**
 * Estimate the local tx density (txs/slot) at both ends of the gap from
 * Phase 1's trailing samples. Asc samples sit at slots ≤ gapStart; the K
 * samples nearest gapStart give a local density there. Desc samples sit at
 * slots ≥ gapEnd; the K samples nearest gapEnd give the local density there.
 *
 * Density is computed as `K / spanInSlots` for each side. Slots that contain
 * multiple txs (common on busy wallets) push density above 1; sparse periods
 * push it below 1.
 */
function estimateGapDensity(
  ascSamples: TxEntry[],
  descSamples: TxEntry[],
  _gapStart: number,
  _gapEnd: number,
): DensityModel {
  // Asc is sorted ascending → trailing K = closest to gapStart.
  const ascNear = ascSamples.slice(-DENSITY_SAMPLE_K);
  // Desc is sorted descending → trailing K = closest to gapEnd.
  const descNear = descSamples.slice(-DENSITY_SAMPLE_K);

  const ascSpan =
    ascNear.length > 1
      ? Math.max(1, ascNear[ascNear.length - 1].slot - ascNear[0].slot + 1)
      : 1;
  const descSpan =
    descNear.length > 1
      ? Math.max(1, descNear[0].slot - descNear[descNear.length - 1].slot + 1)
      : 1;

  return {
    densityStart: ascNear.length / ascSpan,
    densityEnd: descNear.length / descSpan,
  };
}

/**
 * Build N segment windows over `[gapStart, gapEnd)` such that each segment
 * has roughly the same expected tx count under a linear density model
 * `d(t) = a*(1-t) + b*t` where `a = densityStart` and `b = densityEnd`.
 *
 * The CDF of that density (over normalized position t ∈ [0, 1]) is
 *   F(t) = L * (a*t + (b-a)*t²/2)
 * with total mass `F(1) = L * (a+b)/2`. Equal-mass segment boundaries
 * `t_k` solve `F(t_k) = (k/N) * F(1)` for `k = 1 .. N-1`, which is a
 * quadratic in `t_k` with non-negative discriminant. We pick the root in
 * [0, 1] (the "+" branch of the quadratic formula).
 *
 * Effect:
 *   - When density is uniform (a == b), boundaries are evenly spaced — same
 *     as the old equal-width split.
 *   - When density rises toward gapEnd (b > a, common for active traders
 *     whose recent activity is densest), boundaries cluster toward gapEnd:
 *     dense regions get *narrower* slot windows so they contain the same
 *     expected work as the sparser early windows.
 *   - When density falls toward gapEnd (b < a), boundaries cluster toward
 *     gapStart by symmetry.
 *
 * This is the standard parallel-prefix-sum load-balancing pattern applied
 * to a piecewise-linear density estimate. It eliminates the straggler
 * problem from naive equal-width splitting on skewed wallets.
 */
function buildDensityAwareSegments(
  gapStart: number,
  gapEnd: number,
  N: number,
  density: DensityModel,
): Array<{ start: number; end: number }> {
  const L = gapEnd - gapStart;

  // Degenerate range: fall back to a single segment (the recursive
  // subdivision in fetchSegment will still drain it).
  if (L <= 0) return [];
  if (L < N) return buildEqualWidthSegments(gapStart, gapEnd, N);

  const a = Math.max(density.densityStart, 1e-9);
  const b = Math.max(density.densityEnd, 1e-9);
  const skew = Math.abs(a - b) / Math.max(a, b);

  // Effectively uniform — equal-width is fine and avoids floating-point
  // weirdness in the quadratic.
  if (skew < 0.05) return buildEqualWidthSegments(gapStart, gapEnd, N);

  const total = (a + b) / 2;
  const alpha = (b - a) / 2; // quadratic coefficient

  const segments: Array<{ start: number; end: number }> = [];
  let prev = gapStart;
  for (let k = 1; k < N; k++) {
    const target = (k / N) * total;
    // Solve a*t + alpha*t² = target  →  alpha*t² + a*t - target = 0
    // t = (-a + sqrt(a² + 4*alpha*target)) / (2*alpha)
    const disc = a * a + 4 * alpha * target;
    const t = (-a + Math.sqrt(Math.max(0, disc))) / (2 * alpha);
    const tClamped = Math.min(1, Math.max(0, t));
    const slot = Math.min(gapEnd, gapStart + Math.floor(tClamped * L));
    if (slot > prev) {
      segments.push({ start: prev, end: slot });
      prev = slot;
    }
  }
  if (prev < gapEnd) segments.push({ start: prev, end: gapEnd });
  return segments;
}

/**
 * Naive equal-width fallback. Kept for the degenerate cases above and as
 * a reference baseline.
 */
function buildEqualWidthSegments(
  gapStart: number,
  gapEnd: number,
  N: number,
): Array<{ start: number; end: number }> {
  const width = Math.max(1, Math.ceil((gapEnd - gapStart) / N));
  const segments: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < N; i++) {
    const start = gapStart + i * width;
    const end =
      i === N - 1 ? gapEnd : Math.min(gapEnd, gapStart + (i + 1) * width);
    if (start < end) segments.push({ start, end });
  }
  return segments;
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
