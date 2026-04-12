/**
 * One-off probe: hit Helius gTFA with a battery of speculative request
 * shapes to see which (if any) reduce the response payload size or expose
 * field projection.
 *
 * Goal: find whether gTFA accepts any of:
 *   - transactionDetails: 'accounts'  (Solana RPC has it for getTransaction)
 *   - transactionDetails: 'signatures' (cheaper than full)
 *   - encoding: 'jsonParsed'
 *   - select: ['slot', 'meta.preBalances', ...]   (long shot)
 *   - filters that prune output fields
 *
 * Reports per-request: payload bytes, tx count, sample tx shape.
 */

import { rpcCall } from '../src/rpc.js';

const ADDR = '9ogeCJhwdQ3hLbhSqTterv5nWeetnu9Z2LxjWuN6krhq';

interface ProbeCase {
  label: string;
  params: Record<string, unknown>;
}

const PROBES: ProbeCase[] = [
  {
    label: 'baseline: full + asc + 100',
    params: {
      transactionDetails: 'full',
      sortOrder: 'asc',
      limit: 100,
      commitment: 'confirmed',
      encoding: 'json',
      maxSupportedTransactionVersion: 0,
      filters: { status: 'any' },
    },
  },
  {
    label: 'transactionDetails: signatures',
    params: {
      transactionDetails: 'signatures',
      sortOrder: 'asc',
      limit: 100,
      commitment: 'confirmed',
      filters: { status: 'any' },
    },
  },
  {
    label: 'transactionDetails: accounts',
    params: {
      transactionDetails: 'accounts',
      sortOrder: 'asc',
      limit: 100,
      commitment: 'confirmed',
      encoding: 'json',
      maxSupportedTransactionVersion: 0,
      filters: { status: 'any' },
    },
  },
  {
    label: 'transactionDetails: none',
    params: {
      transactionDetails: 'none',
      sortOrder: 'asc',
      limit: 100,
      commitment: 'confirmed',
      filters: { status: 'any' },
    },
  },
  {
    label: 'encoding: jsonParsed',
    params: {
      transactionDetails: 'full',
      sortOrder: 'asc',
      limit: 100,
      commitment: 'confirmed',
      encoding: 'jsonParsed',
      maxSupportedTransactionVersion: 0,
      filters: { status: 'any' },
    },
  },
  {
    label: 'encoding: base64',
    params: {
      transactionDetails: 'full',
      sortOrder: 'asc',
      limit: 100,
      commitment: 'confirmed',
      encoding: 'base64',
      maxSupportedTransactionVersion: 0,
      filters: { status: 'any' },
    },
  },
  {
    label: 'select: speculative field whitelist',
    params: {
      transactionDetails: 'full',
      sortOrder: 'asc',
      limit: 100,
      commitment: 'confirmed',
      encoding: 'json',
      maxSupportedTransactionVersion: 0,
      filters: { status: 'any' },
      select: ['slot', 'blockTime', 'meta.preBalances', 'meta.postBalances'],
    },
  },
  {
    label: 'fields: alt projection key',
    params: {
      transactionDetails: 'full',
      sortOrder: 'asc',
      limit: 100,
      commitment: 'confirmed',
      encoding: 'json',
      maxSupportedTransactionVersion: 0,
      filters: { status: 'any' },
      fields: ['slot', 'blockTime', 'meta.preBalances', 'meta.postBalances'],
    },
  },
  {
    label: 'projection: alt projection key',
    params: {
      transactionDetails: 'full',
      sortOrder: 'asc',
      limit: 100,
      commitment: 'confirmed',
      encoding: 'json',
      maxSupportedTransactionVersion: 0,
      filters: { status: 'any' },
      projection: 'balance',
    },
  },
];

interface ProbeResult {
  label: string;
  ok: boolean;
  bytes: number;
  txCount: number;
  perTxBytes: number;
  sampleKeys: string[];
  metaKeys: string[];
  txKeys: string[];
  error?: string;
}

async function probe(p: ProbeCase): Promise<ProbeResult> {
  try {
    const result = await rpcCall<{ data: unknown[] }>(
      'getTransactionsForAddress',
      [ADDR, p.params],
    );
    const json = JSON.stringify(result);
    const bytes = Buffer.byteLength(json, 'utf8');
    const txCount = Array.isArray(result?.data) ? result.data.length : 0;
    const sample =
      txCount > 0 ? (result.data[0] as Record<string, unknown>) : null;
    const sampleKeys = sample ? Object.keys(sample).sort() : [];
    const metaKeys =
      sample && typeof sample.meta === 'object' && sample.meta !== null
        ? Object.keys(sample.meta as Record<string, unknown>).sort()
        : [];
    const txKeys =
      sample &&
      typeof sample.transaction === 'object' &&
      sample.transaction !== null
        ? Object.keys(sample.transaction as Record<string, unknown>).sort()
        : [];
    return {
      label: p.label,
      ok: true,
      bytes,
      txCount,
      perTxBytes: txCount > 0 ? Math.round(bytes / txCount) : 0,
      sampleKeys,
      metaKeys,
      txKeys,
    };
  } catch (err) {
    return {
      label: p.label,
      ok: false,
      bytes: 0,
      txCount: 0,
      perTxBytes: 0,
      sampleKeys: [],
      metaKeys: [],
      txKeys: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function main(): Promise<void> {
  console.log(`Probing gTFA against ${ADDR}\n`);

  const results: ProbeResult[] = [];
  for (const p of PROBES) {
    process.stdout.write(`  ${p.label.padEnd(48)} ... `);
    const r = await probe(p);
    if (r.ok) {
      console.log(
        `OK  ${r.bytes.toString().padStart(7)} bytes  ${r.txCount} txs  (${r.perTxBytes}/tx)`,
      );
    } else {
      console.log(`ERR ${r.error?.slice(0, 80)}`);
    }
    results.push(r);
  }

  console.log('\n=== Sample shapes ===');
  for (const r of results) {
    if (!r.ok || r.txCount === 0) continue;
    console.log(`\n${r.label}`);
    console.log(`  top-level keys: ${r.sampleKeys.join(', ')}`);
    console.log(`  transaction keys: ${r.txKeys.join(', ')}`);
    console.log(`  meta keys: ${r.metaKeys.join(', ')}`);
  }

  console.log('\n=== Ranking by per-tx bytes ===');
  const ok = results.filter((r) => r.ok && r.txCount > 0);
  ok.sort((a, b) => a.perTxBytes - b.perTxBytes);
  for (const r of ok) {
    console.log(`  ${r.perTxBytes.toString().padStart(6)} bytes/tx   ${r.label}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
