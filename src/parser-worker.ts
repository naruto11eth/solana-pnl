/**
 * Worker-thread JSON parser.
 *
 * The main thread postMessage's a {id, text} pair; the worker parses on its
 * own V8 isolate and posts back {id, ok, result | error}. Multiple workers
 * can be in flight at once, parallelizing the JSON.parse step across CPU
 * cores. JSON.parse is single-threaded inside V8, so without this every
 * gTFA response body parse stalls the main event loop.
 *
 * No imports beyond node:worker_threads — keeps the worker startup cost
 * minimal and the bundle dep-free.
 */

import { parentPort } from 'node:worker_threads';

if (!parentPort) {
  throw new Error('parser-worker.ts must be loaded as a worker thread');
}

interface ParseRequest {
  id: number;
  text: string;
}

interface ParseResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

parentPort.on('message', (msg: ParseRequest) => {
  let response: ParseResponse;
  try {
    response = { id: msg.id, ok: true, result: JSON.parse(msg.text) };
  } catch (err) {
    response = {
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  parentPort!.postMessage(response);
});
