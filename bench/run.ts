/**
 * Benchmark harness.
 *
 * Runs computePnl() N times against a set of wallets and prints per-wallet
 * and overall average latency. Mirrors the competition shape: busy, sparse,
 * periodic.
 *
 * Usage:
 *   tsx bench/run.ts                       # default address set, 3 runs each
 *   RUNS=5 tsx bench/run.ts                # 5 runs each
 *   tsx bench/run.ts <addr1> <addr2> ...   # custom addresses
 */

import { computePnl } from '../src/pnl.js';
import { stats, resetStats, prewarm } from '../src/rpc.js';

interface TestCase {
  label: string;
  address: string;
}

// Two real wallets that exercise the two ends of the algorithm. Avoid
// program IDs (e.g. JUP6Lkb…) — those have millions of txs and OOM the
// V8 heap before the run finishes; this tool measures *wallet* PnL, not
// program activity.
const DEFAULT_CASES: TestCase[] = [
  {
    label: 'Periodic wallet (sparse — RTT 1 short-circuit)',
    address: '8KfwxV1Bfx5uLHs7BAmMGucauhCDDF3MzSaZwUQ5CvFz',
  },
  {
    label: 'Active trader (busy — full RTT 2 fan-out)',
    address: '9ogeCJhwdQ3hLbhSqTterv5nWeetnu9Z2LxjWuN6krhq',
  },
];

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

async function runOne(
  address: string,
): Promise<{ latencyMs: number; txs: number; calls: number; rtts: number[] }> {
  resetStats();
  const start = performance.now();
  const result = await computePnl(address);
  const latencyMs = performance.now() - start;
  return {
    latencyMs,
    txs: result.totalTxs,
    calls: stats.calls,
    rtts: result.rttPhases.map((p) => Math.round(p)),
  };
}

async function main(): Promise<void> {
  const runs = Number(process.env.RUNS ?? '3');
  const extraAddresses = process.argv.slice(2);

  const cases: TestCase[] =
    extraAddresses.length > 0
      ? extraAddresses.map((address, i) => ({ label: `#${i + 1}`, address }))
      : DEFAULT_CASES;

  console.log('');
  console.log(
    `  Benchmarking ${cases.length} wallet(s) × ${runs} run(s) each`,
  );
  console.log('');

  // Pre-warm the connection pool so run 1 doesn't pay the cold-start TLS
  // handshake. Without this, the first measured run is consistently slower
  // than the rest and drags the average up. The 2 sockets we open match
  // the typical RTT 1 wave width (asc + desc bidirectional probe).
  await prewarm(2);

  const allLatencies: number[] = [];

  for (const { label, address } of cases) {
    console.log('─'.repeat(70));
    console.log(`  ${label}`);
    console.log(`  ${address}`);
    console.log('─'.repeat(70));

    const latencies: number[] = [];
    let lastTxCount = 0;

    for (let i = 1; i <= runs; i++) {
      try {
        const r = await runOne(address);
        latencies.push(r.latencyMs);
        lastTxCount = r.txs;
        console.log(
          `  run ${i}  ${Math.round(r.latencyMs)
            .toString()
            .padStart(5)}ms  ` +
            `txs=${r.txs.toString().padStart(6)}  ` +
            `calls=${r.calls.toString().padStart(3)}  ` +
            `phases=[${r.rtts.join('ms, ')}ms]`,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(`  run ${i}  ERROR  ${message}`);
      }
    }

    if (latencies.length > 0) {
      const sorted = [...latencies].sort((a, b) => a - b);
      const avg =
        sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
      const min = sorted[0];
      const max = sorted[sorted.length - 1];
      const p50 = percentile(sorted, 0.5);
      console.log('');
      console.log(
        `  avg ${Math.round(avg)}ms  ` +
          `min ${Math.round(min)}ms  ` +
          `p50 ${Math.round(p50)}ms  ` +
          `max ${Math.round(max)}ms  ` +
          `txs=${lastTxCount}`,
      );
      console.log('');
      allLatencies.push(...latencies);
    }
  }

  if (allLatencies.length > 0) {
    const sorted = [...allLatencies].sort((a, b) => a - b);
    const overallAvg =
      sorted.reduce((a, b) => a + b, 0) / sorted.length;
    console.log('═'.repeat(70));
    console.log(
      `  OVERALL AVG  ${Math.round(overallAvg)}ms  ` +
        `p50 ${Math.round(percentile(sorted, 0.5))}ms  ` +
        `p95 ${Math.round(percentile(sorted, 0.95))}ms  ` +
        `(${sorted.length} runs across ${cases.length} wallets)`,
    );
    console.log('═'.repeat(70));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
