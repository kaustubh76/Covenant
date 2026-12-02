import { type Address, type Hex, RawContractError, encodeErrorResult, zeroAddress } from "viem";
import { describe, expect, it } from "vitest";
import type { ChainCtx } from "./client";
import {
  AUCTION_FLOOR,
  AUCTION_TICK,
  DEFAULT_BIDS,
  WALLET_START_DELAY,
  auctionPrice,
  defaultLaunchSpec,
  launchRecordOf,
  poolIdOf,
  registerAuction,
  testnetBids,
  testnetLaunchSpec,
} from "./launch";
import { PRESETS } from "./terms";

describe("launch helpers", () => {
  it("computes the same PoolId as v4 (keccak of the abi-encoded key)", () => {
    // The local chain's default launch, read back with `cast call <vault> "poolId()"`.
    const key = {
      currency0: "0x0000000000000000000000000000000000000000",
      currency1: "0x8464135c8F25Da09e49BC8782676a84730C318bC",
      fee: 3000,
      tickSpacing: 60,
      hooks: "0xfdBDcFDd18B434EBDa90e46E367A20428690F040",
    } as const;
    expect(poolIdOf(key)).toBe("0x85e98dc6a7e1f4c84d24583ba53f524caca34de39c0b9789a6d60094526d9456");
  });

  it("prices auction levels like the Solidity suite", () => {
    expect(auctionPrice(0)).toBe(AUCTION_FLOOR);
    expect(Number(auctionPrice(19)) / 2 ** 96).toBeCloseTo(1.296875, 9);
  });

  it("defaults to the suite's launch", () => {
    const s = defaultLaunchSpec(PRESETS.standard);
    expect(s.auctionSupply).toBe(1000n * 10n ** 18n);
    expect(s.lpReserve).toBe(100n * 10n ** 18n);
    expect(s.lpRateMps).toBe(1_000_000);
    expect(1e7 % s.durationBlocks).toBe(0);
  });

  it("sizes a testnet launch as the suite's auction with every price and bid divided by 2^13", () => {
    const s = testnetLaunchSpec(PRESETS.standard);
    // The CCA's own rules (TickStorage, StepStorage): floor above 2^32 and on the tick grid, spacing at least 2,
    // and the steps split 1e7 mps evenly over two halves.
    expect(s.floorPrice).toBe(2n ** 83n);
    expect(s.auctionTick).toBe(2n ** 77n);
    expect(s.floorPrice > 2n ** 32n).toBe(true);
    expect(s.floorPrice % s.auctionTick).toBe(0n);
    expect(1e7 % s.durationBlocks).toBe(0);
    expect(s.durationBlocks % 2).toBe(0);
    expect(s.token).toBe("fixed");
    // Same supply and pool reserve as the suite, so the auction plays out the same way at 1/8192 of the price.
    expect(s.auctionSupply).toBe(defaultLaunchSpec(PRESETS.standard).auctionSupply);
    expect(Number(auctionPrice(19, s)) / Number(auctionPrice(19))).toBeCloseTo(1 / 8192, 12);
    expect(AUCTION_TICK / s.auctionTick).toBe(8192n);
  });

  it("scales the bids with the prices: 0.0366, 0.0366 and 0.1709 ETH", () => {
    const bids = testnetBids();
    expect(bids.map((b) => b.steps)).toEqual(DEFAULT_BIDS.map((b) => b.steps));
    expect(bids.map((b) => b.amount)).toEqual([36621093750000000n, 36621093750000000n, 170898437500000000n]);
    expect(testnetBids(14)[2].amount * 2n).toBe(bids[2].amount);
  });
});

describe("launchRecordOf: what a browser keeps for a launch it adopted from the Launch page", () => {
  it("starts the record at the registration, the start delay and one block before the auction opened", () => {
    const l = {
      vault: "0x00000000000000000000000000000000000000a1",
      token: "0x00000000000000000000000000000000000000b2",
      symbol: "AUDT",
      auction: "0x00000000000000000000000000000000000000c3",
      startBlock: 1_000_051n,
    } as const;
    expect(launchRecordOf(l)).toEqual({ vault: l.vault, token: l.token, symbol: "AUDT", auction: l.auction, createdAtBlock: 1_000_051 - WALLET_START_DELAY - 1, adopted: true });
    expect(launchRecordOf({ ...l, startBlock: 3n }).createdAtBlock).toBe(0);
  });
});

const ME = "0x00000000000000000000000000000000000000a1" as Address;
const LBP = "0x00000000000000000000000000000000000000d4" as Address;
const HOOK = "0x00000000000000000000000000000000000000e5" as Address;
const TOKEN = "0x00000000000000000000000000000000000000f6" as Address;
const VAULT = "0x0000000000000000000000000000000000000017" as Address;
const AUCTION = "0x0000000000000000000000000000000000000028" as Address;
const TX = `0x${"11".repeat(32)}` as Hex;
const INSUFFICIENT = encodeErrorResult({
  abi: [{ type: "error", name: "ERC20InsufficientBalance", inputs: [{ name: "sender", type: "address" }, { name: "balance", type: "uint256" }, { name: "needed", type: "uint256" }] }],
  errorName: "ERC20InsufficientBalance",
  args: [ME, 0n, 1n],
});

/**
 * A public chain with the issuer's wallet connected, where LBPStrategy holds `registered` for the launch's pool (zero if
 * none yet) and the issuer has approved it for `allowance`. The node simulates an approval and the registration after it
 * as `refusal` says; `sent` keeps every transaction the wallet signs.
 */
function issuerChain(o: { allowance: bigint; registered?: Address; refusal?: Hex }) {
  const sent: { functionName: string; args: readonly unknown[] }[] = [];
  let allowance = o.allowance;
  let registered = o.registered ?? zeroAddress;
  const ctx = {
    net: { key: "base-sepolia", name: "Base Sepolia", caps: { devChain: false }, manifest: { lbpStrategy: LBP, hook: HOOK } },
    signer: ME,
    walletChainId: null,
    address: () => ME,
    pub: {
      readContract: async ({ functionName }: { functionName: string }) => {
        const answers: Record<string, unknown> = { registeredPoolIds: registered, allowance, startBlock: 150n, endBlock: 1_150n, floorPrice: 7n, tickSpacing: 3n };
        if (!(functionName in answers)) throw new Error(`unexpected read: ${functionName}`);
        return answers[functionName];
      },
      getBlock: async () => ({ number: 100n, timestamp: 1_000n }),
      simulateBlocks: async () => [{ calls: [{ status: "success" }, o.refusal ? { status: "failure", error: new RawContractError({ data: o.refusal }) } : { status: "success" }] }],
      simulateContract: async () => ({ result: undefined }),
      estimateContractGas: async () => 100_000n,
      waitForTransactionReceipt: async () => ({ status: "success", transactionHash: TX, blockNumber: 101n }),
    },
    wallet: () => ({
      account: { address: ME },
      writeContract: async (tx: { functionName: string; args: readonly unknown[] }) => {
        sent.push(tx);
        if (tx.functionName === "approve") allowance = tx.args[1] as bigint;
        if (tx.functionName === "initializeDistribution") registered = AUCTION;
        return TX;
      },
    }),
  } as unknown as ChainCtx;
  return { ctx, sent };
}

describe("registerAuction from a wallet on a public chain", () => {
  const spec = testnetLaunchSpec(PRESETS.standard, { name: "Audit Launch", symbol: "AUD" });
  const total = spec.auctionSupply + spec.lpReserve;

  it("approves exactly the launch's tokens, then registers", async () => {
    const { ctx, sent } = issuerChain({ allowance: 0n });
    const l = await registerAuction(ctx, spec, TOKEN, VAULT);
    expect(sent.map((t) => t.functionName)).toEqual(["approve", "initializeDistribution"]);
    expect(sent[0].args).toEqual([LBP, total]);
    expect(l.auction).toBe(AUCTION);
    expect(l.startBlock).toBe(100n + 1n + BigInt(spec.startDelay));
  });

  it("is refused before its approval when the registration would be: the wallet signs nothing", async () => {
    const { ctx, sent } = issuerChain({ allowance: 0n, refusal: INSUFFICIENT });
    await expect(registerAuction(ctx, spec, TOKEN, VAULT)).rejects.toThrow(/initializeDistribution failed: ERC20InsufficientBalance/);
    expect(sent).toHaveLength(0);
  });

  it("on a resume after an approval, registers without approving again", async () => {
    const { ctx, sent } = issuerChain({ allowance: total });
    await registerAuction(ctx, spec, TOKEN, VAULT);
    expect(sent.map((t) => t.functionName)).toEqual(["initializeDistribution"]);
  });

  it("on a resume after a registration that was mined but not recorded, reads it back and sends nothing", async () => {
    const { ctx, sent } = issuerChain({ allowance: 0n, registered: AUCTION });
    const l = await registerAuction(ctx, spec, TOKEN, VAULT);
    expect(sent).toHaveLength(0);
    expect(l).toMatchObject({ auction: AUCTION, token: TOKEN, vault: VAULT, startBlock: 150n, endBlock: 1_150n, floorPrice: 7n, auctionTick: 3n });
  });
});
