// Upstream throttling versus mixnet faults in the live suites.
//
// A lookup on a chain's public endpoint crosses the mixnet twice: the request
// to the exit, and the reply back on SURBs. When the endpoint refuses the call,
// the exit forwards the endpoint's JSON-RPC error object and nox-client raises
//
//   NoxClientError TRANSPORT_FAILED "RPC error: RPC call failed: (code: C, message: M, data: D)"
//
// so that error proves the mixnet round trip worked. Only that shape with a
// rate-limit code or message counts as upstream throttling. Everything else
// stays a failure: no reply, timeouts, route or SURB errors, the exit's own
// rate limit, and the exit's opaque "upstream RPC request failed".

export interface UpstreamRateLimit {
  code: number;
  message: string;
}

const UPSTREAM_JSON_RPC_ERROR = /^RPC error: RPC call failed: \(code: (-?\d+), message: ([\s\S]*), data: [\s\S]*\)$/;
const RATE_LIMIT_CODES = new Set([429]);
const RATE_LIMIT_MESSAGE = /rate[ -]?limit|too many requests/i;

/** The endpoint's rate-limit error when `err` is one, else null. */
export function upstreamRateLimit(err: unknown): UpstreamRateLimit | null {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== "TRANSPORT_FAILED") return null;
  const match = UPSTREAM_JSON_RPC_ERROR.exec(err.message);
  if (!match) return null;
  const code = Number(match[1]);
  const message = match[2];
  return RATE_LIMIT_CODES.has(code) || RATE_LIMIT_MESSAGE.test(message) ? { code, message } : null;
}

/** Thrown when the endpoint still rate-limits after every attempt. */
export class UpstreamThrottled extends Error {
  readonly attempts: number;
  readonly last: UpstreamRateLimit;

  constructor(attempts: number, last: UpstreamRateLimit) {
    super(`upstream rate limit after ${attempts} attempts (code ${last.code}: ${last.message})`);
    this.name = "UpstreamThrottled";
    this.attempts = attempts;
    this.last = last;
  }
}

export interface RetryOptions {
  /** Calls in total, the first one included. */
  attempts?: number;
  /** Wait before the second call; it doubles before each later one. */
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export const UPSTREAM_RETRY = { attempts: 3, baseDelayMs: 5_000 } as const;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `call`, retrying with backoff only while it fails with an upstream rate
 * limit. Any other error is rethrown at once; a rate limit on the last attempt
 * becomes `UpstreamThrottled`.
 */
export async function retryUpstreamRateLimit<T>(call: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? UPSTREAM_RETRY.attempts);
  const baseDelayMs = options.baseDelayMs ?? UPSTREAM_RETRY.baseDelayMs;
  const wait = options.sleep ?? sleep;
  let last: UpstreamRateLimit | null = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await wait(baseDelayMs * 2 ** (attempt - 1));
    try {
      return await call();
    } catch (err) {
      last = upstreamRateLimit(err);
      if (!last) throw err;
    }
  }
  throw new UpstreamThrottled(attempts, last!);
}
