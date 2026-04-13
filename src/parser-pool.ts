/**
 * Worker-thread JSON parser pool.
 *
 * Lazily spawns N=availableParallelism()-1 worker threads (leaving one core
 * for the main event loop) the first time a parse request crosses the
 * inline threshold. Smaller payloads parse on the main thread because the
 * postMessage marshaling overhead exceeds the parse cost.
 *
 * Round-robin dispatch across workers — JSON.parse is roughly
 * size-proportional and the pool is small, so a smarter scheduler buys
 * nothing on the typical workload.
 */

import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';

/**
 * Threshold above which parsing is dispatched to a worker thread.
 *
 * Empirically, the round-trip cost of `postMessage(text) → worker parses
 * → worker postMessage(result) → main receives` is dominated by the
 * structured-clone serialization of the *parsed result object* on the way
 * back. For a Helius gTFA full-mode response (~480 KB JSON, parses to a
 * tree of ~6000 nested objects), that structured-clone walk is
 * comparable in cost to the JSON.parse itself — so the worker pool
 * marshals as much work as it saves.
 *
 * The threshold is set to `Infinity` so the pool effectively never fires
 * on real workloads; the inline path is the fast path here. The pool is
 * left in place behind the threshold so that a future per-tx field
 * extractor (inside the worker, returning just `{slot, pre, post, …}`)
 * can be wired in without re-implementing the dispatch glue.
 */
const WORKER_THRESHOLD_BYTES = Number.POSITIVE_INFINITY;

const POOL_SIZE = Math.max(1, availableParallelism() - 1);

interface PendingRequest {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

interface ParseResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

class ParserPool {
  private workers: Worker[] = [];
  private nextId = 0;
  private nextWorker = 0;
  private pending = new Map<number, PendingRequest>();
  private started = false;

  private start(): void {
    if (this.started) return;
    this.started = true;

    // Resolve the worker source path. tsx loads .ts files via its own
    // hook, so the worker has to be spawned with `--import tsx/esm` in
    // execArgv to pick up the same loader. In a compiled distribution
    // this would point at parser-worker.js instead and need no execArgv.
    const workerUrl = new URL('./parser-worker.ts', import.meta.url);
    const workerPath = fileURLToPath(workerUrl);
    const isTs = workerPath.endsWith('.ts');

    for (let i = 0; i < POOL_SIZE; i++) {
      const worker = new Worker(workerPath, {
        execArgv: isTs ? ['--import', 'tsx/esm'] : [],
      });
      worker.on('message', (msg: ParseResponse) => {
        const req = this.pending.get(msg.id);
        if (!req) return;
        this.pending.delete(msg.id);
        if (msg.ok) req.resolve(msg.result);
        else req.reject(new Error(msg.error ?? 'worker parse failed'));
      });
      worker.on('error', (err) => {
        // Unrecoverable: drain pending with the same error.
        for (const [id, req] of this.pending) {
          req.reject(err);
          this.pending.delete(id);
        }
      });
      // Don't keep the process alive on the worker — main exit kills them.
      worker.unref();
      this.workers.push(worker);
    }
  }

  parse<T>(text: string): Promise<T> {
    if (text.length < WORKER_THRESHOLD_BYTES) {
      try {
        return Promise.resolve(JSON.parse(text) as T);
      } catch (err) {
        return Promise.reject(
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    }

    this.start();
    const id = this.nextId++;
    const worker = this.workers[this.nextWorker];
    this.nextWorker = (this.nextWorker + 1) % this.workers.length;

    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      worker.postMessage({ id, text });
    });
  }

  /**
   * Terminate all workers. Idempotent. Useful for tests / clean shutdown
   * in long-running daemons; the CLI doesn't need to call this because
   * the workers are unref()'d and exit with the main process.
   */
  async shutdown(): Promise<void> {
    const ws = this.workers;
    this.workers = [];
    this.started = false;
    this.pending.clear();
    await Promise.all(ws.map((w) => w.terminate()));
  }
}

export const parserPool = new ParserPool();
