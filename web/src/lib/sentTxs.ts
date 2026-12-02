// What this browser has sent on a public chain: each transaction's hash, what it was and how it ended, kept per chain in
// localStorage so a reload, or another page, can still link to it. Only a convenience: the chain itself is the record,
// and the /ledger page shows what the project's own keys and the relayer sent for everyone.

import type { Hex } from "viem";
import type { Beat } from "@/chain/beat";

export interface SentTx {
  hash: Hex;
  title: string;
  ok: boolean;
  /** Who sent it, as the activity feed says: "You", or "Covenant's relayer". */
  by?: string;
  error?: string;
  /** When it was recorded here, ms. */
  at: number;
}

const KEY = (chainId: number) => `covenant.sent.${chainId}`;
/** How many sends a browser keeps per chain, newest first: the ledger lists them all. */
export const SENT_KEPT = 50;
const LIMIT = SENT_KEPT;

/**
 * Whether a network's sends are kept: only where a public explorer can show them later. The rehearsal fork shares Base
 * Sepolia's chain id but mines only on this machine, so its sends would be listed as Base Sepolia's, linked to nothing.
 */
export function keepsSent(caps: { explorer?: string }): boolean {
  return !!caps.explorer;
}

export function readSent(chainId: number): SentTx[] {
  try {
    const raw = localStorage.getItem(KEY(chainId));
    const list = raw ? (JSON.parse(raw) as SentTx[]) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** What a step of an action was, for its line: the function it called, in words. */
const STEP: Record<string, string> = {
  approve: "approval",
  deploy: "token deployed",
  createVault: "vault created",
  initializeDistribution: "auction registered",
  submitBid: "bid",
  checkpoint: "auction closed",
  sweepUnsoldTokens: "unsold tokens swept",
  migrate: "migration",
  adopt: "adoption",
  exitBid: "bid exited",
  exitPartiallyFilledBid: "bid exited",
  claimTokens: "tokens claimed",
  swap: "swap",
};
export const stepName = (functionName: string) => STEP[functionName] ?? functionName;

function store(chainId: number, list: SentTx[]) {
  localStorage.setItem(KEY(chainId), JSON.stringify(list.slice(0, LIMIT)));
  window.dispatchEvent(new Event("covenant:sent"));
}

/**
 * Keep one transaction the app sent, as it is mined: every step of an action is one (an approval, a launch's token), so
 * each is listed, not only the step the action's own line names.
 */
export function rememberSentTx(chainId: number, tx: SentTx) {
  try {
    const list = readSent(chainId);
    if (list.some((t) => t.hash === tx.hash)) return;
    store(chainId, [tx, ...list]);
  } catch {
    /* private mode or storage full: the activity feed still has it for this visit */
  }
}

/**
 * Keep the beats that carry a transaction hash, newest first, once each. A beat for a transaction already kept as a
 * step names it better (what the action did, and how it ended), so it replaces that line in place.
 */
export function rememberSent(chainId: number, beats: Beat[]) {
  const fresh = beats.filter((b) => b.source === "app" && b.hash);
  if (!fresh.length) return;
  try {
    const list = readSent(chainId);
    const line = (b: Beat, at: number): SentTx => ({ hash: b.hash as Hex, title: b.title, ok: b.ok, ...(b.by ? { by: b.by } : {}), ...(b.error ? { error: b.error.signature } : {}), at });
    let changed = false;
    const known = new Map(list.map((t, i) => [t.hash, i]));
    for (const b of fresh) {
      const i = known.get(b.hash as Hex);
      if (i === undefined) continue;
      list[i] = line(b, list[i].at);
      changed = true;
    }
    const add = fresh.filter((b) => !known.has(b.hash as Hex)).map((b) => line(b, Date.now()));
    if (!add.length && !changed) return;
    store(chainId, [...add, ...list]);
  } catch {
    /* private mode or storage full: the activity feed still has it for this visit */
  }
}
