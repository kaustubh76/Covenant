import { type Address, type Hex, RawContractError, encodeErrorResult, parseEther, zeroAddress } from "viem";
import { describe, expect, it } from "vitest";
import type { ChainCtx } from "./client";
import { type Pool, paidIn0, swap } from "./market";

/** A BalanceDelta as the router returns it: amount0 in the high 128 bits, amount1 in the low, both signed. */
const delta = (amount0: bigint, amount1: bigint) => (BigInt.asUintN(128, amount0) << 128n) | BigInt.asUintN(128, amount1);

describe("paidIn0", () => {
  it("reads what the caller paid in currency0 (native ETH) from a swap's BalanceDelta", () => {
    // Paid 0.0123 ETH (owed: negative), received 41 tokens.
    expect(paidIn0(delta(-12_300_000_000_000_000n, 41n * 10n ** 18n))).toBe(12_300_000_000_000_000n);
    // A sell: received ETH, so nothing paid in it.
    expect(paidIn0(delta(5n * 10n ** 15n, -(10n ** 18n)))).toBe(-(5n * 10n ** 15n));
  });
});

const ME = "0x00000000000000000000000000000000000000a1" as Address;
const ROUTER = "0x00000000000000000000000000000000000000b2" as Address;
const TOKEN = "0x00000000000000000000000000000000000000c3" as Address;
const HASH = `0x${"11".repeat(32)}` as Hex;
const POOL: Pool = { key: { currency0: zeroAddress, currency1: TOKEN, fee: 3000, tickSpacing: 60, hooks: zeroAddress }, poolId: `0x${"22".repeat(32)}`, quoteIs0: true, token: TOKEN };
const PRICE_LIMIT = encodeErrorResult({
  abi: [{ type: "error", name: "PriceLimitAlreadyExceeded", inputs: [{ name: "sqrtPriceCurrentX96", type: "uint160" }, { name: "sqrtPriceLimitX96", type: "uint160" }] }],
  errorName: "PriceLimitAlreadyExceeded",
  args: [2n ** 96n, 2n ** 97n],
});

/**
 * A public chain with a connected wallet holding 10 tokens, the router approved for `allowance`. Its node simulates the
 * sale after an approval as `refusal` says; `sent` keeps every transaction the wallet signs, `checked` every block
 * simulation.
 */
function walletChain(allowance: bigint, refusal?: Hex) {
  const sent: { functionName: string; args: readonly unknown[] }[] = [];
  const checked: unknown[] = [];
  const ctx = {
    net: { key: "base-sepolia", name: "Base Sepolia", caps: { devChain: false }, manifest: { swapRouter: ROUTER } },
    signer: ME,
    walletChainId: null,
    address: () => ME,
    pub: {
      readContract: async ({ functionName }: { functionName: string }) => (functionName === "balanceOf" ? parseEther("10") : allowance),
      getBlock: async () => ({ number: 100n, timestamp: 1_000n }),
      simulateBlocks: async (args: unknown) => {
        checked.push(args);
        return [{ calls: [{ status: "success" }, refusal ? { status: "failure", error: new RawContractError({ data: refusal }) } : { status: "success", result: 0n }] }];
      },
      simulateContract: async () => ({ result: 0n }),
      estimateContractGas: async () => 100_000n,
      waitForTransactionReceipt: async () => ({ status: "success", transactionHash: HASH, blockNumber: 1n }),
    },
    wallet: () => ({
      account: { address: ME },
      writeContract: async (tx: { functionName: string; args: readonly unknown[] }) => {
        sent.push(tx);
        if (tx.functionName === "approve") allowance = tx.args[1] as bigint;
        return HASH;
      },
    }),
  } as unknown as ChainCtx;
  return { ctx, sent, checked };
}

describe("a sale from a wallet on a public chain", () => {
  it("is refused before its approval when the swap would be: the wallet signs nothing", async () => {
    const { ctx, sent } = walletChain(0n, PRICE_LIMIT);
    const o = await swap(ctx, POOL, "market", false, parseEther("1"), 50);
    expect(o.ok).toBe(false);
    expect(o.error?.name).toBe("PriceLimitAlreadyExceeded");
    expect(sent).toHaveLength(0);
  });

  it("approves the router for this sale only, then sells, once the pair would pass", async () => {
    const { ctx, sent, checked } = walletChain(0n);
    const o = await swap(ctx, POOL, "market", false, parseEther("1"));
    expect(o.ok).toBe(true);
    expect(sent.map((t) => t.functionName)).toEqual(["approve", "swap"]);
    expect(sent[0].args).toEqual([ROUTER, parseEther("1")]);
    expect(checked).toHaveLength(1);
  });

  it("does not approve again, or simulate the pair, when the allowance is already there", async () => {
    const { ctx, sent, checked } = walletChain(parseEther("5"));
    const o = await swap(ctx, POOL, "market", false, parseEther("1"));
    expect(o.ok).toBe(true);
    expect(sent.map((t) => t.functionName)).toEqual(["swap"]);
    expect(checked).toHaveLength(0);
  });
});
