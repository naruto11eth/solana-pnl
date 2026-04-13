/**
 * Minimal Helius RPC client.
 *
 * Uses node:https directly (instead of native fetch) so we can attach a
 * shared, keep-alive HTTP Agent. Without an explicit Agent, Node's default
 * fetch dispatcher can serialize parallel requests to the same origin onto
 * a single underlying connection — silently destroying the parallelism wins
 * of Promise.all. With this in place, up to `maxSockets` sockets stay open
 * to Helius, each with a warm TLS session reused across calls.
 *
 * No external runtime deps — node:https and node:url are built in.
 */

import { Agent, request, type RequestOptions } from 'node:https';
import { URL } from 'node:url';
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
} from 'node:zlib';
import type { Readable } from 'node:stream';
import { parserPool } from './parser-pool.js';

// Shared HTTPS Agent. The two settings that matter most:
//
//   keepAlive=true        → reuse the underlying TCP/TLS socket across
//                           sequential requests instead of tearing it down
//                           after every response. Cuts ~50–200ms per call
//                           after the first one (TLS handshake reuse).
//
//   maxSockets=128        → allow up to 128 concurrent in-flight requests
//                           to the same origin. Sized to match the upper
//                           bound on adaptive segment count in pnl.ts so
//                           the very first RTT-2 wave can fully saturate
//                           the pool without queueing on itself. Default
//                           is `Infinity` for the global agent but the
//                           actual concurrency you get depends on the
//                           implementation; pinning it explicitly removes
//                           any doubt.
//
// keepAliveMsecs and maxFreeSockets keep the pool warm for follow-up calls.
const httpsAgent = new Agent({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  maxSockets: 128,
  maxFreeSockets: 32,
  scheduling: 'fifo',
});

const HELIUS_RPC_URL =
  process.env.HELIUS_RPC_URL ??
  (process.env.HELIUS_API_KEY
    ? `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`
    : undefined);

if (!HELIUS_RPC_URL) {
  throw new Error(
    'Set HELIUS_API_KEY or HELIUS_RPC_URL in the environment before running.',
  );
}

// Parse the URL once at module load. Reused on every request.
const RPC_URL_OBJECT = new URL(HELIUS_RPC_URL);

export const stats = { calls: 0 };

export function resetStats(): void {
  stats.calls = 0;
}

interface JsonRpcResponse<T> {
  jsonrpc: '2.0';
  id: string | number;
  result?: T;
  error?: { code: number; message: string };
}

export interface RpcOptions {
  /** Per-attempt timeout in milliseconds. Defaults to 10000. */
  timeout?: number;
  /** Number of retry attempts on 429/5xx/network errors. Defaults to 2. */
  retries?: number;
}

interface HttpResponse {
  status: number;
  text: string;
}

/**
 * POST a JSON payload to the configured RPC endpoint and return the raw
 * response body as text. Uses the shared httpsAgent so concurrent calls
 * stay truly concurrent and warm sockets are reused across calls.
 *
 * Advertises gzip/brotli/deflate support via Accept-Encoding. Helius
 * responds with `Content-Encoding: gzip` (or br) for any payload over a
 * few KB, which on the busy-trader path drops wire bytes ~3-4× — this is
 * by far the largest single client-side win we have available.
 */
function httpsPostJson(
  payload: object,
  signal: AbortSignal,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const options: RequestOptions = {
      hostname: RPC_URL_OBJECT.hostname,
      port: RPC_URL_OBJECT.port || 443,
      path: RPC_URL_OBJECT.pathname + RPC_URL_OBJECT.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data).toString(),
        'Accept-Encoding': 'br, gzip, deflate',
      },
      agent: httpsAgent,
      signal,
    };

    const req = request(options, (res) => {
      const status = res.statusCode ?? 0;
      const encoding = (res.headers['content-encoding'] ?? '').toLowerCase();

      // Pick the matching decoder. Most responses come back gzip; brotli
      // is preferred for static endpoints but Helius typically uses gzip
      // for dynamic JSON. Identity (no header) means we read the body
      // straight off the socket.
      let stream: Readable;
      if (encoding === 'br') {
        stream = res.pipe(createBrotliDecompress());
      } else if (encoding === 'gzip') {
        stream = res.pipe(createGunzip());
      } else if (encoding === 'deflate') {
        stream = res.pipe(createInflate());
      } else {
        stream = res;
      }

      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        resolve({ status, text: Buffer.concat(chunks).toString('utf8') });
      });
      stream.on('error', reject);
    });

    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

/**
 * Make a single JSON-RPC call against the configured Helius endpoint.
 *
 * Retries on 429 and 5xx with exponential backoff + jitter. 4xx errors
 * other than 429 throw immediately (permanent failures).
 */
export async function rpcCall<T>(
  method: string,
  params: unknown,
  options: RpcOptions = {},
): Promise<T> {
  const { timeout = 10_000, retries = 2 } = options;
  stats.calls++;
  const id = stats.calls;
  const payload = { jsonrpc: '2.0', id, method, params };

  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);

    try {
      const { status, text } = await httpsPostJson(payload, controller.signal);

      if (status === 429 || status >= 500) {
        // Retriable HTTP error
        lastError = new Error(`RPC ${status}: ${text.slice(0, 200)}`);
      } else if (status >= 400) {
        // Non-retriable HTTP error — throw immediately
        throw new Error(`RPC HTTP ${status}: ${text.slice(0, 200)}`);
      } else {
        // Hand large payloads to a worker thread so JSON.parse doesn't
        // block the main event loop while 128 fan-out responses race in.
        // Small payloads parse inline (the pool falls through under its
        // size threshold).
        let body: JsonRpcResponse<T>;
        try {
          body = await parserPool.parse<JsonRpcResponse<T>>(text);
        } catch {
          throw new Error(`Invalid JSON response: ${text.slice(0, 200)}`);
        }
        if (body.error) {
          throw new Error(`RPC error ${body.error.code}: ${body.error.message}`);
        }
        if (body.result === undefined) {
          throw new Error('RPC response missing result field');
        }
        return body.result;
      }
    } catch (err) {
      lastError = err;
    } finally {
      clearTimeout(timer);
    }

    if (attempt < retries) {
      // Exponential backoff with a touch of jitter: 100ms, 250ms, 550ms, ...
      const backoff = 100 * 2 ** attempt + Math.random() * 50;
      await sleep(backoff);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Fire a few cheap throwaway calls in parallel to bring up TCP/TLS sockets
 * before timing-sensitive code runs. Subsequent calls reuse the warm sockets
 * via the shared Agent, avoiding handshake cost on the first measured wave.
 *
 * The default of 2 sockets matches the typical RTT 1 wave size in computePnl
 * (asc + desc bidirectional probe). Pass a higher number if you expect the
 * first measured wave to fan out wider — e.g. for the 16-segment RTT 2.
 *
 * Idempotent. Errors are swallowed — this is best-effort warmup, not a
 * connectivity check. Bypasses the rpcCall stats counter so prewarm calls
 * never show up in the per-run "RPC calls" total.
 */
export async function prewarm(sockets = 2): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    await Promise.all(
      Array.from({ length: sockets }, (_, i) =>
        httpsPostJson(
          { jsonrpc: '2.0', id: -1 - i, method: 'getHealth', params: [] },
          controller.signal,
        ).catch(() => undefined),
      ),
    );
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
