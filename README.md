# solana-pnl

Lowest-latency SOL balance-over-time solver using Helius `getTransactionsForAddress`. Returns the full balance curve for a wallet — every pre/post balance change from every transaction that touched it — with no indexing, only RPC.

Zero runtime dependencies. TypeScript. Works in Node 20+.

## Algorithm: Bidirectional Pincer + Fabricated Slot Tokens + Recursive Subdivision

The challenge is that you don't know in advance how many transactions a wallet has. Sparse wallets should finish in one round-trip; busy wallets need massive parallelism. The algorithm adapts to both without a probe phase.

**RTT 1 — Bidirectional probe (2 parallel calls).** Fire `asc` and `desc` `getTransactionsForAddress` simultaneously, each asking for the first 100 transactions. This discovers both boundaries of the wallet's history in parallel and, for any wallet with ≤ 200 transactions or any wallet whose activity is tightly clustered, finishes the whole job in the same RTT.

Short-circuit conditions (all handled in RTT 1):
- Either side returns `< 100` txs → we've seen everything in that direction.
- `asc[-1].slot >= desc[-1].slot` → the two ends overlap, nothing in between.

**RTT 2 — Segmented gap fill (N=16 parallel calls).** If there's a gap between `asc[-1].slot` and `desc[-1].slot`, split it into 16 equal slot-width segments. For each segment, fire `getTransactionsForAddress` with a fabricated `paginationToken` of `"<segmentStartSlot>:0"` — this lets us start the query at an arbitrary slot without a prior probe.

The `paginationToken` format (`"slot:position"`) is exposed by Helius but not heavily documented; the trick is that you can fabricate one with `position=0` to enter at the start of any slot.

**RTT 3+ — Recursive subdivision of dense segments.** If a segment returned a full 100-tx page and its last-seen slot is still inside the segment's range, it's dense. Instead of linear pagination (which takes O(txs/100) RTTs), we binary-split the remaining range and fetch both halves in parallel. Each subdivision doubles parallelism while halving per-segment load, giving O(log(txs)) RTTs for dense segments.

Base case: below `SUBDIVISION_MIN_WIDTH` slots (default 10,000 ≈ 66 min of wall time), we fall back to linear continuation because the overhead of further subdivision outweighs the benefit.

**Balance extraction.** Every Solana transaction carries `meta.preBalances` and `meta.postBalances` — the SOL balance of every involved account before and after the tx. The balance curve is simply the sorted sequence of `(blockTime, postBalance[walletIdx])` across all collected transactions, where `walletIdx` is the wallet's position in the flat account-key list. **Importantly**, that flat list is:

```
[ ...message.accountKeys, ...meta.loadedAddresses.writable, ...meta.loadedAddresses.readonly ]
```

For versioned transactions (v0) that use an Address Lookup Table, the wallet might only appear in the `loadedAddresses` portion — so just looking at `message.accountKeys` is a silent correctness bug. This implementation handles both cases.

## Project layout

```
solana-pnl/
├── package.json
├── tsconfig.json
├── .env.example
├── .gitignore
├── README.md
├── src/
│   ├── rpc.ts      # fetch wrapper: retry, timeout, call counter
│   ├── pnl.ts      # core algorithm
│   └── cli.ts      # CLI entry
└── bench/
    └── run.ts      # benchmark harness
```

## Usage

```bash
# 1. Install dev dependencies (tsx + TypeScript)
npm install

# 2. Set your Helius key
export HELIUS_API_KEY=...
# or: export HELIUS_RPC_URL=https://mainnet.helius-rpc.com/?api-key=...

# 3. Run against a single wallet
npm run pnl -- 9ogeCJhwdQ3hLbhSqTterv5nWeetnu9Z2LxjWuN6krhq

# 4. JSON output (pipe to jq, etc.)
npm run pnl -- <addr> --json --no-timeline

# 5. Run the benchmark
npm run bench
RUNS=5 npm run bench
npm run bench -- <addr1> <addr2> <addr3>
```

## Output

Human-readable mode:

```
──────────────────────────────────────────────────────────────────
  9ogeCJhwdQ3hLbhSqTterv5nWeetnu9Z2LxjWuN6krhq
──────────────────────────────────────────────────────────────────
  Net PnL      +12.345678901 SOL
  Start        3.210000000 SOL
  End          15.555678901 SOL
  Peak         20.111111111 SOL @ slot 301234567
  Trough       0.500000000 SOL @ slot 300987654
  Txs          1247
  Timeline     1247 points
  Latency      187ms  (phases: 142ms + 45ms)
  RPC calls    18
  Segments     16
──────────────────────────────────────────────────────────────────
```

JSON mode (`--json`) returns the full timeline as an array of `{slot, blockTime, preSol, postSol, deltaSol, signature}` points, plus all summary stats. Use `--no-timeline` to omit the (potentially large) point array.

## Tunables

In `src/pnl.ts`:

- `PAGE_LIMIT = 100` — max page size for `transactionDetails: 'full'` queries. Fixed by Helius.
- `INITIAL_SEGMENTS = 16` — how many parallel segments to create in RTT 2. Higher values = better busy-wallet latency but more credit burn on sparse wallets.
- `MAX_SUBDIVISION_DEPTH = 8` — recursion depth limit for overflow subdivision. 8 gives you up to 256-way parallelism per original segment.
- `SUBDIVISION_MIN_WIDTH = 10_000` — stop subdividing below this slot-range width and fall back to linear continuation.

## Correctness notes

- **Commitment:** `confirmed` is used by default. Historical txs have no reorg risk, and confirmed is slightly faster than finalized on the server side.
- **Failed transactions:** filtered out at the RPC layer via `filters.status: 'succeeded'` AND in the balance extractor as a defensive backstop (`meta.err !== null` → skip).
- **Dedup:** transactions are deduplicated on their first signature using a `Set<string>` across all phases.
- **Sort key:** `(slot, transactionIndex)` for deterministic ordering when multiple txs land in the same slot.

## Limitations

- Only computes **native SOL** (lamport) balance. Token balances are not included.
- Covers the full history by default. A time-range version would add a `blockTime` filter to RTT 1 and prune the gap accordingly — straightforward extension.
- Assumes `getTransactionsForAddress` is available on your Helius plan (Developer tier and above).

## License

MIT.
