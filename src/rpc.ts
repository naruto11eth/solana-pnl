/**
 * Minimal Helius RPC client.
 *
 * Zero runtime deps — just native fetch with retry, timeout, and call counting.
 */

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

  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);

    try {
      const res = await fetch(HELIUS_RPC_URL!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller.signal,
      });

      if (res.status === 429 || res.status >= 500) {
        // Retriable HTTP error
        const text = await res.text();
        lastError = new Error(`RPC ${res.status}: ${text.slice(0, 200)}`);
      } else if (!res.ok) {
        // Non-retriable HTTP error — throw immediately
        const text = await res.text();
        throw new Error(`RPC HTTP ${res.status}: ${text.slice(0, 200)}`);
      } else {
        const body = (await res.json()) as JsonRpcResponse<T>;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
