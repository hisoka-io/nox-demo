import { describe, expect, it, vi } from "vitest";
import { NoxClientError, NoxClientErrorCode } from "@hisoka-io/nox-client";
import { retryUpstreamRateLimit, upstreamRateLimit, UpstreamThrottled } from "../upstream";

// The texts below are what nox-client raises for an exit reply: rpcCall prefixes
// "RPC error: " to the exit's error, and the exit formats an upstream JSON-RPC
// error object as "RPC call failed: (code: C, message: M, data: D)".
const rpcError = (exitText: string) => new NoxClientError(`RPC error: ${exitText}`, NoxClientErrorCode.TransportFailed);
const DRPC_LIMIT = rpcError(
  "RPC call failed: (code: 15, message: You reached Public endpoint rate limit, please upgrade to paid plan, data: None)",
);

describe("upstreamRateLimit", () => {
  it("recognises the drpc public endpoint limit seen on 2026-12-04", () => {
    expect(upstreamRateLimit(DRPC_LIMIT)).toEqual({
      code: 15,
      message: "You reached Public endpoint rate limit, please upgrade to paid plan",
    });
  });

  it("recognises code 429 and a Too Many Requests message", () => {
    expect(upstreamRateLimit(rpcError("RPC call failed: (code: 429, message: slow down, data: None)"))?.code).toBe(429);
    expect(upstreamRateLimit(rpcError(
      'RPC call failed: (code: -32000, message: Too Many Requests, data: Some(String("retry later")))',
    ))?.code).toBe(-32000);
  });

  it("treats other upstream JSON-RPC errors as failures", () => {
    expect(upstreamRateLimit(rpcError("RPC call failed: (code: -32000, message: header not found, data: None)"))).toBeNull();
    expect(upstreamRateLimit(rpcError("RPC call failed: (code: -32005, message: query returned more than 10000 results, data: None)"))).toBeNull();
  });

  it("treats the exit's own errors as failures, its rate limit included", () => {
    expect(upstreamRateLimit(rpcError(
      "exit rate limit for this destination reached (60 per minute, burst 20); retry in 1000 ms",
    ))).toBeNull();
    expect(upstreamRateLimit(rpcError("RPC call failed: upstream RPC request failed"))).toBeNull();
    expect(upstreamRateLimit(rpcError("RPC call failed: upstream RPC request timed out"))).toBeNull();
    expect(upstreamRateLimit(rpcError("RPC call failed: upstream RPC reply exceeds the exit's size limit"))).toBeNull();
  });

  it("treats mixnet and transport faults as failures", () => {
    for (const code of [
      NoxClientErrorCode.ResponseTimeout,
      NoxClientErrorCode.NoNodesAvailable,
      NoxClientErrorCode.DecryptionFailed,
      NoxClientErrorCode.TopologyFetchFailed,
      NoxClientErrorCode.KpsUnavailable,
    ]) {
      expect(upstreamRateLimit(new NoxClientError(DRPC_LIMIT.message, code))).toBeNull();
    }
    expect(upstreamRateLimit(new NoxClientError("rate limit on the KPS entry", NoxClientErrorCode.TransportFailed))).toBeNull();
    expect(upstreamRateLimit(new Error(DRPC_LIMIT.message))).toBeNull();
    expect(upstreamRateLimit(DRPC_LIMIT.message)).toBeNull();
    expect(upstreamRateLimit(undefined)).toBeNull();
  });
});

describe("retryUpstreamRateLimit", () => {
  const options = (sleep: (ms: number) => Promise<void>) => ({ attempts: 3, baseDelayMs: 5_000, sleep });

  it("retries a rate-limited call with doubling waits until it succeeds", async () => {
    const sleep = vi.fn(async () => {});
    const call = vi.fn()
      .mockRejectedValueOnce(DRPC_LIMIT)
      .mockRejectedValueOnce(DRPC_LIMIT)
      .mockResolvedValueOnce("0x10");
    await expect(retryUpstreamRateLimit(call, options(sleep))).resolves.toBe("0x10");
    expect(call).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[5_000], [10_000]]);
  });

  it("gives up with UpstreamThrottled after the last attempt", async () => {
    const sleep = vi.fn(async () => {});
    const call = vi.fn().mockRejectedValue(DRPC_LIMIT);
    const err = await retryUpstreamRateLimit(call, options(sleep)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamThrottled);
    expect((err as UpstreamThrottled).attempts).toBe(3);
    expect((err as UpstreamThrottled).last.code).toBe(15);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("rethrows a mixnet fault at once, without retrying", async () => {
    const sleep = vi.fn(async () => {});
    const timeout = new NoxClientError("no reply within 60000 ms", NoxClientErrorCode.ResponseTimeout);
    const call = vi.fn().mockRejectedValue(timeout);
    await expect(retryUpstreamRateLimit(call, options(sleep))).rejects.toBe(timeout);
    expect(call).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("rethrows a mixnet fault that follows a rate limit", async () => {
    const sleep = vi.fn(async () => {});
    const lost = new NoxClientError("SURB reply lost", NoxClientErrorCode.TransportFailed);
    const call = vi.fn().mockRejectedValueOnce(DRPC_LIMIT).mockRejectedValueOnce(lost);
    await expect(retryUpstreamRateLimit(call, options(sleep))).rejects.toBe(lost);
    expect(call).toHaveBeenCalledTimes(2);
  });
});
