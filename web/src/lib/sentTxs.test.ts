import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Beat } from "@/chain/beat";
import { NETWORKS } from "@/chain/network";
import { keepsSent, readSent, rememberSent, rememberSentTx, stepName } from "./sentTxs";

describe("keepsSent", () => {
  it("keeps Base Sepolia's sends, and not the rehearsal fork's, which share its chain id, nor a dev chain's", () => {
    expect(keepsSent(NETWORKS["base-sepolia"].caps)).toBe(true);
    expect(NETWORKS["base-sepolia-fork"].chainId).toBe(NETWORKS["base-sepolia"].chainId);
    expect(keepsSent(NETWORKS["base-sepolia-fork"].caps)).toBe(false);
    expect(keepsSent(NETWORKS.local.caps)).toBe(false);
    expect(keepsSent(NETWORKS.playground.caps)).toBe(false);
  });
});

describe("what the ledger's \"Yours\" keeps: every transaction this browser sent", () => {
  let store: Map<string, string>;
  const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
    vi.stubGlobal("window", { dispatchEvent: () => true });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps an action's steps (an approval, a launch's token), once each", () => {
    rememberSentTx(84532, { hash: h(1), title: "Deposit for 1% new shares · approval", ok: true, by: "You", at: 1 });
    rememberSentTx(84532, { hash: h(1), title: "again", ok: true, at: 2 });
    rememberSentTx(84532, { hash: h(2), title: "Creating the vault · token deployed", ok: true, at: 3 });
    expect(readSent(84532).map((t) => t.title)).toEqual(["Creating the vault · token deployed", "Deposit for 1% new shares · approval"]);
  });

  it("lets the action's own line name its transaction, in place, and adds the ones it has not seen", () => {
    rememberSentTx(84532, { hash: h(1), title: "Deposit for 1% new shares · approval", ok: true, at: 1 });
    rememberSentTx(84532, { hash: h(2), title: "Deposit for 1% new shares · deposit", ok: true, at: 2 });
    const beat = (hash: `0x${string}`, title: string) => ({ source: "app", hash, title, ok: true, by: "You" }) as unknown as Beat;
    rememberSent(84532, [beat(h(2), "Deposit for 1% new shares"), beat(h(3), "Withdraw 100% of position")]);
    const list = readSent(84532);
    expect(list.map((t) => [t.hash, t.title])).toEqual([
      [h(3), "Withdraw 100% of position"],
      [h(2), "Deposit for 1% new shares"],
      [h(1), "Deposit for 1% new shares · approval"],
    ]);
    expect(list[1].at).toBe(2);
  });

  it("says what a step was in words, and falls back to its function's name", () => {
    expect(stepName("approve")).toBe("approval");
    expect(stepName("exitBid")).toBe("bid exited");
    expect(stepName("poke")).toBe("poke");
  });
});
