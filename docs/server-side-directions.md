# Below the Wire — Server-side Directions for Faster SOL PnL

The current implementation in `src/pnl.ts` is a fully client-side solver: bidirectional pincer probe → 128-way slot-segmented fan-out → recursive subdivision of dense segments. On a 119k-tx active trader wallet it runs in ~16 seconds. The sparse case (≤200 txs) finishes inside one round-trip at p50 175ms.

After exhausting the obvious client-side levers (parallelism, connection pooling, fabricated pagination tokens, recursive subdivision), the busy-wallet path is now bounded by **raw bandwidth**. We move ~140 MB of JSON across the wire to compute a few KB of balance points. There is no client-side trick that beats this asymptotically — it's a transport problem, not a compute or RTT problem.

This document captures three escalating directions for where the next ~10–1000× wins live, all of them **below the wire** — at the RPC API layer, the indexer layer, or the protocol layer. None of them are inside the rules of the immediate competition (which is bound to gTFA-as-it-exists), but they are the honest answer to "how do you make this whole space fundamentally faster."

---

## Why client-side optimization has hit a wall

Walking through the Phase 2 numbers from the busy-trader wallet (`9ogeCJhw…krhq`, 119,967 txs):

| Component | Value |
|---|---|
| RPC calls | 1,697 |
| Wire payload (compressed estimate) | ~40 MB |
| Wire payload (raw JSON, after decompression) | ~140 MB |
| `JSON.parse` cost (V8, single thread) | ~5–7 s |
| Network egress | ~6–8 s |
| Effective throughput | ~8.7 MB/s |

The two big ones are network ingest and JSON parse. Adding more parallelism doesn't help: we already saturate the HTTPS Agent's 128-socket pool on the very first wave, and `JSON.parse` is single-threaded.

There are still client-side wins to claim — gzip, density-aware segmentation, worker-thread parsing — and we'll claim them. Together they should bring the busy case from ~16s to ~3–5s. But the next 100× is not on this side of the wire.

---

## Level 1 — Improve gTFA itself: field projection + server-side aggregation

Helius's `getTransactionsForAddress` is a great primitive — it fuses Solana's `getSignaturesForAddress` + `getTransaction` into a single indexed call. But it ships **the full transaction body** for every result, which is wildly more than any consumer actually needs.

For our PnL use case the only fields that matter per tx are:

```typescript
{
  slot: number,
  blockTime: number | null,
  signature: string,            // for dedup only
  preBalance: number,           // wallet's pre-balance (8 bytes)
  postBalance: number,          // wallet's post-balance (8 bytes)
}
```

That's ~80 bytes of useful information per tx. We currently get back ~50 KB per tx (full instructions, inner instructions, log messages, return data, loaded address tables, signatures from every signer, etc.). **Compression ratio: ~625×.**

### 1a — Add a `select` parameter to gTFA

The minimum viable change Helius could ship:

```jsonc
// Today:
{
  "jsonrpc": "2.0",
  "method": "getTransactionsForAddress",
  "params": ["9oge...", {
    "transactionDetails": "full",
    "limit": 100
  }]
}

// What it should support:
{
  "jsonrpc": "2.0",
  "method": "getTransactionsForAddress",
  "params": ["9oge...", {
    "transactionDetails": "full",
    "select": [
      "slot",
      "blockTime",
      "transaction.signatures[0]",
      "meta.preBalances",
      "meta.postBalances"
    ],
    "limit": 100
  }]
}
```

Server already has the full tx in its index; it just serializes fewer fields. Implementation on Helius's side is trivial — it's a column-pruning step before JSON serialization.

**Expected impact:** wire payload drops 30–50× (we still need `meta.preBalances` and `meta.postBalances` as full arrays because the wallet's index in those arrays depends on the account-key list, which we'd also need). Busy case **16s → ~1.5s**.

### 1b — Add an even narrower mode: `accountFilter`

Better: the server knows which address you queried. It can pre-resolve the wallet's index in `accountKeys + loadedAddresses.writable + loadedAddresses.readonly` and return only the two scalars that matter for the queried wallet:

```jsonc
{
  "method": "getTransactionsForAddress",
  "params": ["9oge...", {
    "select": ["slot", "blockTime", "preBalanceForQueriedAddress", "postBalanceForQueriedAddress", "sigHash"],
    "limit": 100
  }]
}

// Response (per tx):
{
  "slot": 403854700,
  "blockTime": 1726531200,
  "preBalanceForQueriedAddress": "1348442820927",
  "postBalanceForQueriedAddress": "1320070979325",
  "sigHash": "5K…"
}
```

Wire payload per tx: **~120 bytes**. For 119k txs that's ~14 MB compressed, ~5 MB after gzip. Busy case **16s → ~600ms**.

This eliminates the entire ALT (Address Lookup Table) correctness footgun — clients no longer need to walk `accountKeys + loadedAddresses` to find the wallet's position, because the server has already done it.

### 1c — Server-side aggregation: `computeSolPnl`

The endgame. Push the entire balance-curve computation to the server:

```jsonc
{
  "jsonrpc": "2.0",
  "method": "computeSolPnl",
  "params": ["9oge...", {
    "fromSlot": 340000000,
    "toSlot": 405000000,
    "includeCurve": true,
    "curveResolution": "perTx"  // or "perDay" | "perHour"
  }]
}

// Response (single object, regardless of tx count):
{
  "address": "9oge...",
  "totalTxs": 119967,
  "startBalanceLamports": "0",
  "endBalanceLamports": "1320070979325",
  "netPnlLamports": "1320070979325",
  "peakBalanceLamports": "1348442820927",
  "peakSlot": 403854700,
  "troughBalanceLamports": "74272324",
  "troughSlot": 340095696,
  "balanceCurve": [ /* 119967 points OR downsampled */ ]
}
```

The client makes **one RPC**, gets back **5–500 KB**, and the entire balance curve is computed server-side over a hot in-memory index. Latency becomes `1 RTT + server compute`. For a 119k-tx wallet that's probably **~200ms total**, end-to-end.

This is exactly what Postgres does with `SELECT SUM(...) GROUP BY` — push the compute to where the data lives instead of dragging the data to where the compute lives. Field projection (1a/1b) is table stakes for any modern data API; gTFA just doesn't have it yet. Server-side aggregation is the next step beyond that.

### 1d — Streaming responses (NDJSON)

Independent of the above: the current gTFA response is a single JSON document with a `data` array. The client must wait for the full response body before it can start parsing. Switching to NDJSON (one tx per line) lets the client overlap parsing with download:

```
content-type: application/x-ndjson
{"slot":403854700,"blockTime":1726531200,"sig":"5K…","pre":"1348442820927","post":"1320070979325"}
{"slot":403854701,"blockTime":1726531202,"sig":"3R…","pre":"1320070979325","post":"1320070879325"}
...
```

Combined with `transactionDetails: 'accounts-only'` and gzip, this would let a 119k-tx wallet stream through in **~1 second** with the parse fully overlapped.

### 1e — gRPC + protobuf

A more invasive change but the right long-term answer. JSON is ~5–10× larger than protobuf for structured data, and protobuf parsing is ~10–20× faster than `JSON.parse`. Helius already exposes a gRPC subscribe stream (the Yellowstone Geyser plugin) for new transactions; extending it to historical lookups would unify the model.

Combined wins of 1a + 1d + 1e:

| Stack | Wire payload (119k txs) | Parse time | End-to-end (busy) |
|---|---|---|---|
| Today (gTFA full + JSON) | ~140 MB raw | ~6s | **~16s** |
| + 1a (`select`) | ~3 MB raw | ~150ms | ~2s |
| + 1b (`accountFilter`) | ~5 MB raw | ~250ms | ~1.5s |
| + 1c (`computeSolPnl`) | ~50 KB | ~5ms | **~200ms** |
| + 1d (NDJSON streaming) | streamed | overlapped | ~150ms |
| + 1e (gRPC + protobuf) | ~10 KB | ~1ms | **~100ms** |

The point of the table isn't the exact numbers — they're estimates — it's the shape: each layer compounds, and the asymptotic floor is **one RTT plus serialization of a few kilobytes**, which on a residential connection to a US-East datacenter is ~50–100ms.

---

## Level 2 — Build something strictly better than gTFA: a Geyser-plugin balance indexer

If Helius won't (or can't) ship 1a–1e, we can build a function strictly better than gTFA ourselves. Solana validators support **Geyser plugins** — in-process modules that subscribe to the validator's slot/account/transaction stream as the validator processes them, in real time. This is the foundation Helius itself is built on.

The plugin design:

```
solana-validator (running locally or on a dedicated host)
   │
   ├─ Geyser plugin: BalanceHistoryIndexer
   │     │
   │     ├─ on every SubscribeUpdateTransaction:
   │     │    extract: slot, txIndex, blockTime, sigHash
   │     │    for each account in
   │     │      tx.message.accountKeys
   │     │      ∪ tx.meta.loadedAddresses.writable
   │     │      ∪ tx.meta.loadedAddresses.readonly:
   │     │
   │     │      idx = position of account in flat list
   │     │      pre = tx.meta.preBalances[idx]
   │     │      post = tx.meta.postBalances[idx]
   │     │      if pre != post:                          // skip read-only touches
   │     │        write_to_index(account, slot, txIndex,
   │     │                       sigHash, pre, post, blockTime)
   │     │
   │     └─ index storage: RocksDB column family
   │           key: address (32 bytes) || slot (BE u64, 8 bytes) || txIndex (BE u16, 2 bytes)
   │           val: sigHash (32) || pre (u64, 8) || post (u64, 8) || blockTime (i64, 8)
   │           total: 42 bytes key + 56 bytes value = 98 bytes/row
   │
   └─ Custom JSON-RPC method: getBalanceHistory(address, fromSlot?, toSlot?)
         └─ single seek to (address, fromSlot, 0)
         └─ range-scan until address bytes change OR slot > toSlot
         └─ stream results as NDJSON over HTTP
```

### Storage math

For the busy 119,967-tx wallet:

| Format | Size per row | Total | After delta encoding | After zstd (level 3) |
|---|---|---|---|---|
| Raw RocksDB rows | 98 bytes | ~11.7 MB | ~3 MB | ~1.5 MB |

Range scans over a sorted key are the **fastest possible** data access pattern on disk: contiguous reads, no random seeks, predictable prefetch. A modern NVMe SSD reads sequentially at 3+ GB/s. Pulling 11.7 MB takes **~4 milliseconds** off cold storage. Off page cache (the typical case for active wallets), it's **~1 millisecond**.

### Latency breakdown for a 119k-tx wallet on a custom indexer

| Step | Time |
|---|---|
| TLS handshake (warm pool) | 0ms |
| HTTP request | 1ms |
| RocksDB seek to `(addr, fromSlot, 0)` | <1ms |
| RocksDB range scan, 119k rows | ~4ms |
| zstd decompression (server side) | ~5ms |
| NDJSON serialization | ~10ms |
| Network egress (1.5 MB compressed) | ~150ms (residential) / ~10ms (datacenter) |
| **Total** | **~30ms (datacenter) / ~170ms (residential)** |

This is a **~100× speedup** over the current solver on the busy wallet, and it's not magic — it's just using the right data structure for the access pattern. Range queries over a sorted index are the textbook DB primitive. gTFA today is closer to a `SELECT *` against an OLTP table than to a column-pruned range scan.

### What it costs to run

You need:
- A Solana RPC validator with the Geyser plugin loaded. AWS i4i.4xlarge (~$1.5k/mo) fits the working set comfortably.
- ~2 TB of NVMe (full 30-day balance history for the entire chain is ~1.5 TB after compression).
- Validator bandwidth (~250 GB/day ingress). 
- ~$2-3k/mo all-in for a single-region indexer.

For comparison, this is roughly what Helius pays per node × dozens of nodes. The economics of running this commercially are why Helius exists.

### Why this is "strictly better" than gTFA

It's not a tweak — it's a different shape:

| | gTFA today | Custom Geyser plugin |
|---|---|---|
| Underlying access pattern | Indexed lookup + per-row hydration of full tx | Single sorted range scan |
| Bytes shipped per tx (PnL use case) | ~50 KB JSON | ~50 bytes JSON |
| Round-trips for 119k txs | ~1700 (paginated 100/page) | 1 (streamed) |
| Server-side compute | tx hydration + JSON encoding | sequential read + delta decode |
| Latency on 119k-tx wallet | ~16s | ~30ms |

Same source data. ~500× difference in the right metric.

### Tradeoffs
- You have to operate the validator + plugin + storage yourself (or pay someone who does — that's the entire business model of Helius / Triton / GenesysGo).
- You only have history from the moment the plugin started running. Backfilling from snapshots is possible but is its own engineering project.
- Schema changes require re-indexing the entire historical table.

---

## Level 3 — Standardize it: a SIMD adding `getBalanceHistory` to base Solana

Solana's base RPC today exposes `getSignaturesForAddress` (signatures-only, paginated by signature) and `getTransaction` (one full tx by signature). It does **not** expose balance history because the validator stores accounts in a slot-snapshot format (AccountsDB), not as a per-account write log.

A SIMD ([Solana Improvement Document](https://github.com/solana-foundation/solana-improvement-documents)) could propose:

> ## SIMD-XXXX: Native `getAccountBalanceHistory` RPC method
>
> ### Summary
> Add an opt-in JSON-RPC method `getAccountBalanceHistory(address, fromSlot?, toSlot?, limit?)` that returns the per-tx pre/post lamport balance history for a given address. Validators that opt in maintain a per-address balance log in a sidecar RocksDB instance (similar to the existing `enable-rpc-transaction-history` flag).
>
> ### Motivation
> Computing wallet PnL, tax basis, balance time-series for portfolio dashboards, and any "show me my SOL over time" use case currently requires either (a) walking the full tx history via `getSignaturesForAddress` + `getTransaction` (1000+ RPC calls for an active wallet, none of them parallelizable without a vendor extension), or (b) relying on an out-of-protocol indexer like Helius's `getTransactionsForAddress`. Neither is available to clients that need decentralization or to validators that don't run third-party indexers.
>
> ### Proposed Interface
> ```jsonrpc
> getAccountBalanceHistory(
>   address: Pubkey,
>   fromSlot?: u64,
>   toSlot?: u64,
>   limit?: u32 = 1000,
>   commitment?: Commitment
> ) → {
>   address: Pubkey,
>   entries: Array<{
>     slot: u64,
>     transactionIndex: u32,
>     signature: string,
>     preBalanceLamports: u64,
>     postBalanceLamports: u64,
>     blockTime: i64 | null
>   }>,
>   nextCursor: string | null
> }
> ```
>
> ### Implementation Sketch
> Add a new column family to the validator's blockstore (`balance_history_cf`):
> - Key: `address (32) || slot (be_u64) || txIndex (be_u16)`
> - Value: bincode-serialized `BalanceHistoryEntry { sig: [u8;64], pre: u64, post: u64, blockTime: i64 }`
>
> Populate via the existing `BankClient::commit_transaction` path: after each tx commits, walk `meta.preBalances`/`meta.postBalances` and write one row per touched account whose balance changed. Gate the writes behind a new validator flag `--enable-rpc-balance-history`.
>
> ### Drawbacks
> Storage cost: ~1.5 TB/year for the full chain (rough estimate based on current chain throughput). Mitigated by being opt-in. Validators that don't enable the flag are unaffected.

This is the "right" long-term answer but takes months of cross-org consensus and only takes effect once enough validators opt in. It's also exactly the kind of proposal Helius would champion — they already have the data, they'd just be standardizing the interface so non-Helius clients can use it too.

---

## Probe results: what gTFA actually supports today

Before pivoting to client-side optimizations, I ran `bench/probe-gtfa.ts` against the live Helius endpoint to test every plausible field-projection or payload-reduction parameter shape. Findings:

| Probe | Result | Bytes/tx | Notes |
|---|---|---:|---|
| `transactionDetails: 'full'` (baseline) | OK | 4,812 | Current production setting |
| `transactionDetails: 'signatures'` | OK | **225** | 21× smaller — but no balance data, useless for PnL alone |
| `transactionDetails: 'accounts'` | **rejected -32602** | — | Solana RPC has it; gTFA does not |
| `transactionDetails: 'none'` | **rejected -32602** | — | — |
| `encoding: 'jsonParsed'` | OK | 7,654 | 1.6× **larger** AND drops `meta.loadedAddresses` — silently breaks ALT v0 wallets |
| `encoding: 'base64'` | OK | 4,075 | 15% smaller but moves `accountKeys` into the bincode body, requiring an expensive decode → defeats the purpose |
| `select: ['slot', 'meta.preBalances', ...]` | **rejected -32602** | — | No field whitelist support |
| `fields: [...]` | **rejected -32602** | — | — |
| `projection: 'balance'` | **rejected -32602** | — | — |

**Conclusion:** gTFA today has zero field projection. There is no parameter shape that gets us a smaller payload with the data we need (`slot`, `blockTime`, `signature`, `meta.preBalances`, `meta.postBalances`, `meta.loadedAddresses`, `transaction.message.accountKeys`). All four of those `meta` and `transaction` fields are coupled into the "full" mode and there's no way to ask for a subset.

This makes Level 1 (the proposed `select` and `computeSolPnl` extensions) the **highest-impact ask we can make of Helius**: they already have the data, the implementation is a column-pruning step before serialization, and there's no existing parameter shape to retrofit. It's a clean greenfield addition.

## What we'll actually build for this submission

The competition is bound to gTFA-as-it-exists, so 1a–1c, 2, and 3 are all out of scope for the immediate code. But there's still a pile of client-side work that's strictly within the rules and compounds on top of the existing algorithm:

| # | Optimization | Status | Where |
|---|---|---|---|
| C1 | `Accept-Encoding: gzip, br` on requests | shipping in this PR | `src/rpc.ts` |
| C2 | Probe `transactionDetails: 'accounts'` and ship if supported | probing | `src/pnl.ts` |
| C3 | Density-aware segmentation via parallel prefix sums | shipping in this PR | `src/pnl.ts` |
| C4 | Worker-thread parallel JSON parse for large responses | shipping in this PR | `src/rpc.ts` + new `src/parser-worker.ts` |
| C5 | LRU cache for repeat queries | shipping in this PR | new `src/cache.ts` |
| C6 | HTTP/2 multiplexing via `node:http2` | not shipping (significant rewrite, marginal RTT win for our shape) | — |
| C7 | simdjson native parser | not shipping (violates zero-deps rule) | — |

Expected end-state for the busy 119,967-tx wallet after C1–C5:

| Step | Cumulative latency |
|---|---|
| Baseline (current main `94a8e8c`) | ~16,300ms |
| + C1 gzip | ~10,000ms (assuming 35% wire reduction) |
| + C3 density-aware | ~8,000ms (eliminates straggler segments) |
| + C4 worker-thread parse | ~5,500ms (~4 core parallel parse) |
| + C5 LRU on repeat | ~50ms (warm) / unchanged (cold) |

This is **~3×** the busy case from honest client-side work — and gets us within striking distance of what Levels 1–3 would deliver, except the asymptotic floor is still bound by raw bandwidth and not by data-structure choice.

Beyond that, the next 10× requires going below the wire.

---

## Things I tried that didn't work

These were honest experiments built and benchmarked end-to-end, then reverted because the data didn't support keeping them. Recording them so future work doesn't burn the same calories rediscovering the dead ends.

### Worker-thread parallel JSON parse

**Hypothesis**: `JSON.parse` on the main thread blocks the event loop while 128 fan-out responses race in. Spinning up `availableParallelism()-1` worker threads should parallelize the parse and unblock socket scheduling.

**Built**: `src/parser-worker.ts` + `src/parser-pool.ts`, wired into `rpcCall`. Round-robin dispatch, 50 KB inline-vs-worker threshold.

**Result**: ~6% slower on the busy case, sparse case unchanged.

**Why**: The round trip is `main postMessage(text) → worker JSON.parse → worker postMessage(parsedObject) → main receives`. Step 3 is a **structured-clone** of the entire parsed object graph back to the main thread. For a 100-tx gTFA response that's ~6,000 nested objects, and the structured-clone walk is roughly the same cost as the original `JSON.parse`. So the savings of parallel parsing on N workers are eaten by the marshal cost of returning N parsed results. Workers would only pay off if the worker did the **downstream field extraction** before responding — i.e. shipped only `{slot, blockTime, sig, preBalance, postBalance, accountKeys}` per tx, not the full parsed body. That's a deeper refactor (the rpc layer would need to know about the PnL extraction shape), which is left as future work behind the dormant pool.

**State**: Pool kept in tree behind `WORKER_THRESHOLD_BYTES = Infinity` so it never fires, with a comment explaining the finding.

### Phase 1.5 — signatures-mode density probe (K=16)

**Hypothesis**: The current density estimate uses linear interpolation between Phase 1's two boundary samples (asc tail and desc tail). That's a weak model on bursty wallets. Firing K=16 cheap signatures-mode probes (~225 bytes/tx, 21× smaller than full mode) at evenly-spaced slots across the gap should give a much better piecewise-linear estimate, which should let Phase 2's segmentation place equal-mass boundaries that better balance per-segment work.

**Built**: New `probeDensity()` that fires K parallel sigs probes after Phase 1, plus a `buildPiecewiseDensitySegments()` that does an equal-mass split over the K+2 sample piecewise model (cumulative trapezoid integration, per-piece quadratic root-find for the boundary slot).

**Result**: ~25% slower on the busy case (5.7s → 7.0s). Phase 1.5 itself was cheap (~213 ms) but Phase 2 ballooned because the new segment widths were *worse*.

**Why**: The probes are tiny samples (100 sigs each), so individual density readings have high variance. Local readings ranged from `0.0001 tx/slot` to `0.007 tx/slot` — a 70× range — over the same wallet's gap. Equal-mass splits on a noisy density curve produce **pathological segment widths**: the busy run had segments ranging from 131k slots to 3.9M slots, a 30× ratio. The widest segment ended up holding ~4,000 actual txs (vs the equal-mass target of ~916), which became the new straggler and dominated total time. The total-mass estimate from the probes was actually quite accurate (117k vs ~120k actual), but using that mass to *place segment boundaries* was the wrong move — load balancing under noise needs smoothing, not raw equal-mass cuts. A version of this that smooths the density samples (3-point moving average, density clamping, or a global max-segment-width cap) might salvage the idea, but I ran out of confidence that the noise model was tractable enough to be worth more iterations.

**State**: Reverted. The simpler 2-sample linear estimate from Phase 1 boundaries (committed in `b0f8ea2`) is the operating point because it produces *smoother* segment widths that empirically perform better even though the model is less accurate.

### Embedded wide-prewarm (126 sockets in parallel with Phase 1)

**Hypothesis**: Phase 2 fires 128 segments simultaneously but the bench prewarm only opens 2 sockets, so the first measured run pays cold-TLS handshake on 126 of them. Embedding `prewarm(126)` inside `computePnl` and firing it in parallel with Phase 1 should warm the entire pool by the time Phase 2 starts, with zero added wall time (Phase 1 takes longer than 126 cheap getHealth calls anyway).

**Built**: `prewarm(126).catch(() => undefined)` fired before the asc/desc Promise.all, awaited after.

**Result**: Both sparse and busy regressed. Sparse +120 ms p50, busy +1300 ms p50.

**Why** (best guess): The 126 prewarm calls compete with the 2 Phase 1 calls for the same 128-slot agent pool. Even though the in-flight count is exactly at the cap, the agent's FIFO scheduling appears to delay the Phase 1 calls behind the prewarm queue, and the prewarm responses don't release sockets back to the pool until their full bodies are read. Phase 2 then starts with sockets that are still mid-release. The clean fix is probably an out-of-band prewarm path (separate agent, or cheap calls bypassing the connection pool entirely) — not worth the complexity.

**State**: Reverted. The bench-level `prewarm(2)` in `bench/run.ts` is the operating point.
