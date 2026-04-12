/**
 * CLI entry for solana-pnl.
 *
 * Usage:
 *   tsx src/cli.ts <address>
 *   tsx src/cli.ts <address> --json
 *   tsx src/cli.ts <address> --json --no-timeline
 */

import { computePnl, type BalancePoint } from './pnl.js';
import { stats, resetStats } from './rpc.js';

const LAMPORTS_PER_SOL = 1_000_000_000n;

function fmtLamports(lamports: bigint): string {
  const negative = lamports < 0n;
  const abs = negative ? -lamports : lamports;
  const whole = abs / LAMPORTS_PER_SOL;
  const frac = abs % LAMPORTS_PER_SOL;
  // 9 decimal places → pad with leading zeros as needed.
  const fracStr = frac.toString().padStart(9, '0').replace(/0+$/, '') || '0';
  return `${negative ? '-' : ''}${whole}.${fracStr}`;
}

function fmtSolSigned(lamports: bigint): string {
  const sign = lamports >= 0n ? '+' : '';
  return `${sign}${fmtLamports(lamports)}`;
}

function pointToJson(p: BalancePoint) {
  return {
    signature: p.signature,
    slot: p.slot,
    blockTime: p.blockTime,
    preBalanceLamports: p.preBalance.toString(),
    postBalanceLamports: p.postBalance.toString(),
    deltaLamports: p.delta.toString(),
    preSol: Number(p.preBalance) / 1e9,
    postSol: Number(p.postBalance) / 1e9,
    deltaSol: Number(p.delta) / 1e9,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.error(
      'Usage: tsx src/cli.ts <address> [--json] [--no-timeline]\n' +
        '\n' +
        'Computes SOL balance-over-time for a Solana address using\n' +
        'Helius getTransactionsForAddress. Returns a time series of\n' +
        'pre/post lamport balances, plus peak, trough, and net PnL.',
    );
    process.exit(1);
  }

  const address = args[0];
  const asJson = args.includes('--json');
  const noTimeline = args.includes('--no-timeline');

  resetStats();

  try {
    const result = await computePnl(address);

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            address: result.address,
            totalTxs: result.totalTxs,
            timelinePoints: result.timeline.length,
            startBalanceLamports: result.startBalance.toString(),
            endBalanceLamports: result.endBalance.toString(),
            netPnlLamports: result.netPnl.toString(),
            startSol: Number(result.startBalance) / 1e9,
            endSol: Number(result.endBalance) / 1e9,
            netPnlSol: Number(result.netPnl) / 1e9,
            peakBalanceSol: Number(result.peakBalance) / 1e9,
            peakSlot: result.peakSlot,
            troughBalanceSol: Number(result.troughBalance) / 1e9,
            troughSlot: result.troughSlot,
            latencyMs: Math.round(result.latencyMs),
            rttPhasesMs: result.rttPhases.map((p) => Math.round(p)),
            initialSegments: result.initialSegments,
            rpcCalls: stats.calls,
            timeline: noTimeline ? undefined : result.timeline.map(pointToJson),
          },
          null,
          2,
        ),
      );
      return;
    }

    const rule = '─'.repeat(66);
    console.log(rule);
    console.log(`  ${result.address}`);
    console.log(rule);
    console.log(`  Net PnL      ${fmtSolSigned(result.netPnl)} SOL`);
    console.log(`  Start        ${fmtLamports(result.startBalance)} SOL`);
    console.log(`  End          ${fmtLamports(result.endBalance)} SOL`);
    console.log(
      `  Peak         ${fmtLamports(result.peakBalance)} SOL @ slot ${result.peakSlot}`,
    );
    console.log(
      `  Trough       ${fmtLamports(result.troughBalance)} SOL @ slot ${result.troughSlot}`,
    );
    console.log(`  Txs          ${result.totalTxs}`);
    console.log(`  Timeline     ${result.timeline.length} points`);
    console.log(
      `  Latency      ${Math.round(result.latencyMs)}ms  ` +
        `(phases: ${result.rttPhases
          .map((p) => `${Math.round(p)}ms`)
          .join(' + ')})`,
    );
    console.log(`  RPC calls    ${stats.calls}`);
    console.log(`  Segments     ${result.initialSegments}`);
    console.log(rule);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${message}`);
    process.exit(1);
  }
}

main();
