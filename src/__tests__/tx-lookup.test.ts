import { describe, it, expect, beforeAll } from "vitest";
import { getTestClient, LIVE } from "./setup";
import { retryUpstreamRateLimit, UpstreamThrottled } from "./upstream";
import { CHAINS, rpcOptions } from "@/lib/chains";
import { formatEther, hexToDecimal } from "@/lib/format";
import { GOV_SAFE_CREATION_TX } from "@/lib/network";
import type { NoxClient } from "@hisoka-io/nox-client";

const ARB_SEPOLIA_TX = GOV_SAFE_CREATION_TX;
/** Blocks read at most when looking for one that holds a transaction. */
const EMPTY_BLOCK_WALK = 5;
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

describe.skipIf(!LIVE)("Transaction lookup via the mixnet", () => {
  let client: NoxClient;

  beforeAll(async () => {
    client = await getTestClient();
  });

  describe("Arb Sepolia (exit default provider)", () => {
    it("eth_getTransactionByHash returns transaction details", async () => {
      const tx = (await client.rpcCall("eth_getTransactionByHash", [ARB_SEPOLIA_TX])) as Record<string, string> | null;

      expect(tx).not.toBeNull();
      expect(tx!.hash.toLowerCase()).toBe(ARB_SEPOLIA_TX.toLowerCase());
      expect(tx!.from.startsWith("0x")).toBe(true);
      expect(tx!.value).toBeDefined();
      expect(tx!.nonce).toBeDefined();
      expect(tx!.blockNumber).toBeDefined();
    });

    it("parallel tx + receipt fetch agree", async () => {
      const [tx, receipt] = await Promise.all([
        client.rpcCall("eth_getTransactionByHash", [ARB_SEPOLIA_TX]) as Promise<Record<string, string> | null>,
        client.rpcCall("eth_getTransactionReceipt", [ARB_SEPOLIA_TX]) as Promise<Record<string, string> | null>,
      ]);

      expect(tx).not.toBeNull();
      expect(receipt).not.toBeNull();
      expect(receipt!.transactionHash.toLowerCase()).toBe(ARB_SEPOLIA_TX.toLowerCase());
      expect(["0x0", "0x1"]).toContain(receipt!.status);
      expect(tx!.blockNumber).toBe(receipt!.blockNumber);
      expect(parseFloat(formatEther(BigInt(tx!.value)))).toBeGreaterThanOrEqual(0);
      expect(parseInt(hexToDecimal(receipt!.gasUsed))).toBeGreaterThan(0);
    });

    it("returns null for a non-existent hash", async () => {
      const fakeHash = "0x0000000000000000000000000000000000000000000000000000000000000001";
      const tx = await client.rpcCall("eth_getTransactionByHash", [fakeHash]);
      expect(tx).toBeNull();
    });
  });

  for (const chain of CHAINS.filter((c) => c.rpcUrl)) {
    const host = new URL(chain.rpcUrl!).host;
    describe(`${chain.name} (${chain.id}, ${host})`, () => {
      // The public endpoint may rate-limit the exit. Such a call is retried with
      // backoff, and the test is skipped by name if the limit outlasts the
      // retries; any other error, a mixnet fault included, fails the test.
      const call = <T>(method: string, params: unknown[]) =>
        retryUpstreamRateLimit(() => client.rpcCall(method, params, rpcOptions(chain)) as Promise<T>);

      for (const [label, pick] of [
        ["a recent block", (latest: bigint) => latest],
        ["a block halfway back in the chain's history", (latest: bigint) => latest / 2n],
      ] as const) {
        it(`looks up a transaction from ${label}, with its receipt`, async (ctx) => {
          try {
            const latest = BigInt(await call<string>("eth_blockNumber", []));
            // Some blocks hold no transaction (common in older history): walk back
            // to the nearest one that does.
            let block: { number: string; transactions: string[] } | null = null;
            for (let n = pick(latest - 2n), left = EMPTY_BLOCK_WALK; left > 0; n--, left--) {
              block = await call<typeof block>("eth_getBlockByNumber", [`0x${n.toString(16)}`, false]);
              expect(block).not.toBeNull();
              if (block!.transactions.length > 0) break;
            }
            expect(block!.transactions.length).toBeGreaterThan(0);
            const hash = block!.transactions[0];

            const [tx, receipt] = await Promise.all([
              call<Record<string, string> | null>("eth_getTransactionByHash", [hash]),
              call<Record<string, string> | null>("eth_getTransactionReceipt", [hash]),
            ]);
            expect(tx!.hash.toLowerCase()).toBe(hash.toLowerCase());
            expect(tx!.blockNumber).toBe(block!.number);
            expect(["0x0", "0x1"]).toContain(receipt!.status);
          } catch (err) {
            if (!(err instanceof UpstreamThrottled)) throw err;
            const note = `${host} ${err.message}`;
            // A workflow warning, so a skipped lookup shows on the run's summary page.
            if (env.GITHUB_ACTIONS === "true") console.warn(`::warning title=Upstream rate limit::${note}`);
            ctx.skip(note);
          }
        });
      }
    });
  }
});
