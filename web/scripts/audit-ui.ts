// npm run audit:ui [-- --url https://covenant-uhi11.vercel.app] [--vaults CVNT,CVLP,CVQ] [--pages /keep,/ledger] [--rpc <url>] [--tamper <key>]
//
// Read-only. Opens the app's pages on Base Sepolia and checks every figure they mark with `data-fact` (lib/fact.ts)
// against a direct read of the contracts at the block the page read it at:
//   - for each recorded vault: /vault, /govern, /provide (as the issuer), /keep and /curate (as the curator);
//   - for each recorded vault, /launch: with an address-only wallet for the vault's issuer, which can sign nothing, and
//     the launch's saved progress rebuilt from the chain and the deployment records, as the launch desk keeps it;
//   - /ledger once: the record's figures recounted from deployments/84532.ledger.json (`verify:records` proves that
//     file against the chain), and the backend feed's rows checked against their transactions and receipts.
// Also fails on placeholder text ("TOKEN", "NaN", "undefined"), on page errors, and on a page that shows fewer marked
// figures than it should. Relay and Playground POSTs are blocked: the audit never sends anything. Uses the system Chrome
// (playwright-core).
//
// Figures the app works out in floats (prices from ticks, a range's holdings, shares as fractions) are compared within
// a stated relative tolerance: the audit works them out its own way, from the vault's getters and the pool's slot0.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Page, chromium } from "playwright-core";
import {
  type Abi,
  type Address,
  type Hex,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  createPublicClient,
  decodeAbiParameters,
  encodePacked,
  formatEther,
  http,
  keccak256,
  pad,
  zeroAddress,
} from "viem";
import { baseSepolia } from "viem/chains";
import { ccaAbi, covenantHookAbi, covenantVaultAbi, lbpStrategyAbi, poolManagerAbi, testTokenAbi } from "../src/chain/abi.generated";
import { PRESETS } from "../src/chain/terms";

const argv = process.argv.slice(2);
const opt = (name: string, dflt: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const URL_BASE = opt("url", "https://covenant-uhi11.vercel.app").replace(/\/$/, "");
const RPC = opt("rpc", process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org");
const DEPLOYMENTS = join(process.cwd(), "..", "deployments");
const manifest = JSON.parse(readFileSync(join(DEPLOYMENTS, "84532.json"), "utf8")) as Record<string, string>;
const runtime = JSON.parse(readFileSync(join(DEPLOYMENTS, "84532.runtime.json"), "utf8")) as { launches: { vault: Address; symbol: string; auction: Address }[] };
const ledger = JSON.parse(readFileSync(join(DEPLOYMENTS, "84532.ledger.json"), "utf8")) as {
  generatedAtBlock: number;
  txs: { status: string }[];
  coverage: { contract: string; fn: string; settled: unknown[]; refused: unknown[] }[];
  cards: { id: string }[];
  attacks: Record<string, unknown[] | undefined>;
};
const wanted = opt("vaults", runtime.launches.map((l) => l.symbol).join(",")).split(",");
const VAULTS = runtime.launches.filter((l) => wanted.includes(l.symbol));
/**
 * Self-test: `--tamper <key>[,<key>…]` alters what the page shows for those keys before they are checked, and each must
 * then fail. A key ending in ":" alters every key it starts (`--tamper tx.status:`).
 */
const TAMPERS = opt("tamper", "").split(",").filter(Boolean);
const tampered = (key: string) => TAMPERS.some((t) => key === t || (t.endsWith(":") && key.startsWith(t)));

const pub = createPublicClient({ chain: baseSepolia, transport: http(RPC, { retryCount: 4, retryDelay: 600, batch: { batchSize: 20, wait: 20 } }) });

/**
 * A page to open: as which role (the role decides which panels show), whether with the issuer's address-only wallet,
 * once rather than per vault, the fewest marked figures it must show, and the keys it reads late (after the vault): the
 * audit waits for those before it collects.
 */
type PageSpec = { path: string; role?: string; min: number; wallet?: boolean; once?: boolean; waitFor?: string[] };
const PAGES: PageSpec[] = [
  { path: "/vault", min: 40 },
  { path: "/govern", min: 10 },
  { path: "/provide", role: "issuer", min: 4 },
  // CVQ's lock has run its course: its Lock card says "Released", with no figure
  { path: "/keep", min: 18 },
  { path: "/curate", role: "curator", min: 12 },
  { path: "/launch", wallet: true, min: 25, waitFor: ["auction.totalSupply", "auction.bidCount", "launch.lpShare", "auction.totalCleared", "vault.spotPrice"] },
  { path: "/ledger", once: true, min: 30, waitFor: ["record.txCount", "tx.status:"] },
];

const onlyPages = opt("pages", "").split(",").filter(Boolean);
const AUDITED = onlyPages.length ? PAGES.filter((x) => onlyPages.includes(x.path)) : PAGES;

type Fact = { key: string; raw: string; block: string | null };
/** What a figure is checked against: the vault on screen, and its launch's auction. */
type Subject = { vault: Address | null; auction: Address | null; symbol: string };
const f = (x: bigint) => Number(formatEther(x));
const priceOfTick = (tick: number) => Math.pow(1.0001, tick);
/** A pool tick as a price tick (one that rises with the token's price), as Covenant's Orient.toPrice does. */
const oriented = (q0: boolean, tick: number) => (q0 ? -tick : tick);
const PENDING = Symbol("pending");

// Reads at a block do not change: each is asked once however many figures need it.
const reads = new Map<string, Promise<unknown>>();
function read<T>(address: Address, abi: Abi, functionName: string, args: readonly unknown[], block?: bigint): Promise<T> {
  const id = `${address.toLowerCase()}:${functionName}:${JSON.stringify(args, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}:${block ?? "latest"}`;
  let p = reads.get(id);
  if (!p) {
    p = pub.readContract({ address, abi, functionName, args, ...(block === undefined ? {} : { blockNumber: block }) } as never);
    // a failed read is not kept: the next figure that needs it asks again
    p.catch(() => reads.delete(id));
    reads.set(id, p);
  }
  return p as Promise<T>;
}

/** The pool's slot0 at `block`, from the PoolManager's own storage: the sqrt price and the tick. */
async function slot0(poolId: Hex, block: bigint) {
  const slot = keccak256(encodePacked(["bytes32", "bytes32"], [poolId, pad("0x06", { size: 32 })]));
  const word = BigInt(await read<Hex>(manifest.poolManager as Address, poolManagerAbi as Abi, "extsload", [slot], block));
  const raw24 = Number((word >> 160n) & 0xffffffn);
  return { sqrtP: word & ((1n << 160n) - 1n), tick: raw24 >= 0x800000 ? raw24 - 0x1000000 : raw24 };
}

/** What a range holds at `sqrtP`, in token units of currency0 and currency1: Uniswap's range maths, in floats. */
function holdings(sqrtPX96: bigint, tickLower: number, tickUpper: number, liquidity: bigint): [number, number] {
  const sp = Number(sqrtPX96) / 2 ** 96;
  const sa = Math.pow(1.0001, tickLower / 2);
  const sb = Math.pow(1.0001, tickUpper / 2);
  const L = Number(liquidity);
  if (sp <= sa) return [(L * (sb - sa)) / (sa * sb) / 1e18, 0];
  if (sp >= sb) return [0, (L * (sb - sa)) / 1e18];
  return [(L * (sb - sp)) / (sp * sb) / 1e18, (L * (sp - sa)) / 1e18];
}

type Range = { tickLower: number; tickUpper: number; liquidity: bigint };
type TermsRead = Record<string, number | bigint>;

/** The expected raw value of each fact key, read at `block` (null: a key with no verifier; PENDING: not mined yet). */
async function expected(s: Subject, key: string, block: bigint | null): Promise<string | null | typeof PENDING> {
  const sep = key.indexOf(":");
  const base = sep < 0 ? key : key.slice(0, sep);
  const sub = sep < 0 ? "" : key.slice(sep + 1);

  // the record, as the page was built from it
  if (base.startsWith("record.")) {
    const row = () => ledger.coverage.find((c) => `${c.contract}.${c.fn}` === sub);
    switch (base) {
      case "record.txCount":
        return String(ledger.txs.length);
      case "record.block":
        return String(ledger.generatedAtBlock);
      case "record.functions":
        return String(ledger.coverage.length);
      case "record.functionsSettled":
        return String(ledger.coverage.filter((c) => c.settled.length).length);
      case "record.attacks":
        return String(ledger.cards.length);
      case "record.attacksOnChain":
        return String(ledger.cards.filter((a) => ledger.attacks[a.id]?.length).length);
      case "record.refusals":
        return String(ledger.txs.filter((t) => t.status === "reverted").length);
      case "record.settled":
        return row() ? String(row()!.settled.length) : null;
      case "record.refused":
        return row() ? String(row()!.refused.length) : null;
    }
    return null;
  }

  // a transaction the backend's feed listed: its sender, and its outcome once mined
  if (base === "tx.status" || base === "tx.from") {
    const hash = sub as Hex;
    if (base === "tx.from") {
      const tx = await pub.getTransaction({ hash }).catch((e: unknown) => (e instanceof TransactionNotFoundError ? null : Promise.reject(e)));
      return tx ? tx.from.toLowerCase() : PENDING;
    }
    const receipt = await pub.getTransactionReceipt({ hash }).catch((e: unknown) => (e instanceof TransactionReceiptNotFoundError ? null : Promise.reject(e)));
    return receipt ? receipt.status : PENDING;
  }

  if (block === null) return null;

  if (base.startsWith("auction.") || base.startsWith("launch.")) {
    if (!s.auction) return null;
    const cca = <T>(fn: string) => read<T>(s.auction!, ccaAbi as Abi, fn, [], block);
    switch (base) {
      case "auction.totalSupply":
        return String(await cca<bigint>("totalSupply"));
      case "auction.floorPrice":
        return String(await cca<bigint>("floorPrice"));
      case "auction.gridOf":
        return String(Math.round(Number(await cca<bigint>("floorPrice")) / Number(await cca<bigint>("tickSpacing"))));
      case "auction.bidCount":
        return String(await cca<bigint>("nextBidId"));
      case "auction.totalCleared":
        return String(await cca<bigint>("totalCleared"));
      case "auction.remainingSupply":
        return String(await cca<bigint>("remainingSupply"));
      case "launch.lpShare":
      case "launch.reservedForLp": {
        const mp = await read<{ reservedTokenAmountForLP: bigint; lpAllocationSchedule: Hex }>(manifest.lbpStrategy as Address, lbpStrategyAbi as Abi, "initializers", [s.auction], block);
        if (base === "launch.reservedForLp") return String(mp.reservedTokenAmountForLP);
        const [schedule] = decodeAbiParameters([{ type: "tuple[]", components: [{ name: "lowerThreshold", type: "uint128" }, { name: "rate", type: "uint24" }] }], mp.lpAllocationSchedule);
        return String(Number((schedule as readonly { rate: number }[])[0]?.rate ?? 0) / 1e7);
      }
    }
    return null;
  }

  if (!s.vault) return null;
  const vault = s.vault;
  const r = <T>(functionName: string, args: readonly unknown[] = []) => read<T>(vault, covenantVaultAbi as Abi, functionName, args, block);
  const q0 = await r<boolean>("quoteIsCurrency0");
  const split = (a0: number, a1: number) => (q0 ? { quote: a0, token: a1 } : { quote: a1, token: a0 });
  const side = (name: string) => (name.endsWith("quote") ? "quote" : "token");
  const addr = (a: Address) => (a === zeroAddress ? "" : a.toLowerCase());
  const terms = () => r<TermsRead>("terms");
  const twapTick = async () => read<number>(manifest.hook as Address, covenantHookAbi as Abi, "consult", [await r<Hex>("poolId"), Number((await terms()).twapWindow)], block);
  const lifetime = async (...fields: string[]) => {
    const [adoptedAt, t] = await Promise.all([r<bigint>("adoptedAt"), terms()]);
    return adoptedAt === 0n ? "0" : String(Number(adoptedAt) + fields.reduce((sum, x) => sum + Number(t[x]), 0));
  };
  switch (base) {
    case "vault.supportBps":
      return String((await r<readonly [bigint, bigint]>("support"))[0]);
    case "vault.supportNeedBps":
      return String((await r<readonly [bigint, bigint]>("support"))[1]);
    case "vault.totalValue":
      return String(f(await r<bigint>("totalValue")));
    case "vault.totalShares":
      return String(await r<bigint>("totalShares"));
    case "vault.principalFraction":
    case "vault.outsideFraction": {
      const [total, principal] = await Promise.all([r<bigint>("totalShares"), r<bigint>("principalShares")]);
      const part = base === "vault.principalFraction" ? principal : total - principal;
      return String(Number(part) / 1e18 / Math.max(Number(total) / 1e18, 1e-18));
    }
    case "vault.bountyPool":
      return String(f(await r<bigint>("bountyPool")));
    case "vault.bountyCap":
      return String(Math.min(f(await r<bigint>("bountyPool")), f(BigInt((await terms()).bounty))));
    case "vault.feePot.quote":
    case "vault.feePot.token": {
      const [a0, a1] = await Promise.all([r<bigint>("feePot0"), r<bigint>("feePot1")]);
      return String(split(f(a0), f(a1))[side(base)]);
    }
    case "vault.principalOwed.quote":
    case "vault.principalOwed.token": {
      const [a0, a1] = await r<readonly [bigint, bigint]>("feesOwed", [zeroAddress]);
      return String(split(f(a0), f(a1))[side(base)]);
    }
    case "vault.curatorFees.quote":
    case "vault.curatorFees.token": {
      const curator = await r<Address>("curator");
      const [a0, a1] = await Promise.all([r<bigint>("curatorFees0", [curator]), r<bigint>("curatorFees1", [curator])]);
      return String(split(f(a0), f(a1))[side(base)]);
    }
    case "vault.curator":
    case "vault.issuer":
    case "vault.treasury":
      return (await r<Address>(base.slice("vault.".length))).toLowerCase();
    // a pending role that is empty is shown as none: the zero address reads as ""
    case "vault.pendingCurator":
    case "vault.pendingIssuer":
      return addr(await r<Address>(base.slice("vault.".length)));
    case "vault.address":
      return vault.toLowerCase();
    case "vault.poolId":
      return (await r<Hex>("poolId")).toLowerCase();
    case "vault.tokenAddress": {
      const k = await r<{ currency0: Address; currency1: Address }>("poolKey");
      return (q0 ? k.currency1 : k.currency0).toLowerCase();
    }
    case "vault.principalWithdrawable":
      return String(await r<bigint>("principalWithdrawable"));
    case "vault.vested": {
      const [w, done] = await Promise.all([r<bigint>("principalWithdrawable"), r<bigint>("principalWithdrawn")]);
      return String(Number(w + done) / 1e18);
    }
    case "vault.adoptedAt":
      return String(await r<bigint>("adoptedAt"));
    case "vault.unlockStartsAt":
      return lifetime("lockDuration");
    case "vault.setupEndsAt":
      return lifetime("epochLength");
    case "vault.fullyVestedAt":
      return lifetime("lockDuration", "vestDuration");
    case "vault.anchor":
      return String(await r<number>("anchor"));
    case "vault.ceilingPrice":
      return String(priceOfTick(Number(await r<number>("anchor")) + Number((await terms()).guardTicks)));
    case "vault.paceAvailable":
      return String(await r<bigint>("paceAvailable"));
    case "vault.rangeCount":
      return String(await r<bigint>("rangeCount"));
    case "vault.sharesOf":
      return String(await r<bigint>("sharesOf", [sub as Address]));
    case "vault.spotPrice": {
      // from the pool's sqrt price, as a quote-per-token price: the pool's own price is currency1 per currency0
      const p = (Number((await slot0(await r<Hex>("poolId"), block)).sqrtP) / 2 ** 96) ** 2;
      return String(q0 ? 1 / p : p);
    }
    case "vault.twapPrice":
      return String(priceOfTick(oriented(q0, await twapTick())));
    case "vault.guardGap":
    case "vault.guardPasses": {
      const gap = Math.abs((await slot0(await r<Hex>("poolId"), block)).tick - (await twapTick()));
      return base === "vault.guardGap" ? String(gap) : String(gap <= Number((await terms()).guardTicks));
    }
    case "vault.principal.quote":
    case "vault.principal.token": {
      const [ranges, idle0, idle1, { sqrtP }] = await Promise.all([r<readonly Range[]>("ranges"), r<bigint>("idle0"), r<bigint>("idle1"), slot0(await r<Hex>("poolId"), block)]);
      let a0 = f(idle0);
      let a1 = f(idle1);
      for (const x of ranges) {
        const [h0, h1] = holdings(sqrtP, x.tickLower, x.tickUpper, x.liquidity);
        a0 += h0;
        a1 += h1;
      }
      return String(split(a0, a1)[side(base)]);
    }
    case "vault.range": {
      // vault.range:<index>.<priceLower|priceUpper|quote|token>
      const [index, field] = sub.split(".");
      const x = await r<Range>("rangeAt", [BigInt(index)]);
      if (field === "priceLower" || field === "priceUpper") {
        const ticks = [oriented(q0, x.tickLower), oriented(q0, x.tickUpper)].sort((a, b) => a - b);
        return String(priceOfTick(field === "priceLower" ? ticks[0] : ticks[1]));
      }
      if (field === "quote" || field === "token") {
        const [h0, h1] = holdings((await slot0(await r<Hex>("poolId"), block)).sqrtP, x.tickLower, x.tickUpper, x.liquidity);
        return String(split(h0, h1)[field]);
      }
      return null;
    }
    case "token.symbol": {
      const k = await r<{ currency0: Address; currency1: Address }>("poolKey");
      return await read<string>(q0 ? k.currency1 : k.currency0, testTokenAbi as Abi, "symbol", [], block);
    }
    default:
      if (base.startsWith("vault.terms.")) {
        const t = await terms();
        const field = base.slice("vault.terms.".length);
        return field in t ? String(t[field]) : null;
      }
      return null;
  }
}

/** How closely a shown value must match: exact for counts and wei, a relative tolerance for figures worked out in floats. */
function tolerance(key: string): { rel: number; abs: number } {
  // a range's or the vault's holdings: float maths on both sides, and the lens rounds each to the wei
  if (/^vault\.(range:\d+\.(quote|token)|principal\.(quote|token)|bountyCap)$/.test(key)) return { rel: 1e-9, abs: 1e-15 };
  // prices from ticks and sqrt prices, and shares as fractions
  if (/^vault\.(spotPrice|twapPrice|ceilingPrice|range:\d+\.price(Lower|Upper)|principalFraction|outsideFraction)$/.test(key)) return { rel: 1e-9, abs: 0 };
  return { rel: 1e-12, abs: 1e-12 };
}

/** Raw values match when equal as text, or, as numbers, within the key's tolerance. */
function same(key: string, raw: string, want: string): boolean {
  if (raw.toLowerCase() === want.toLowerCase()) return true;
  const a = Number(raw);
  const b = Number(want);
  const { rel, abs } = tolerance(key);
  return raw !== "" && want !== "" && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= rel * Math.abs(b) + abs;
}

/** An RPC that did not answer is asked again before a figure is reported as unreadable. */
async function expectedWithRetry(s: Subject, key: string, block: bigint | null) {
  for (let i = 0; ; i++) {
    try {
      return await expected(s, key, block);
    } catch (e) {
      if (i >= 3) throw e;
      await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
    }
  }
}

/**
 * A wallet in the page that holds no key: it answers with `address` and the chain, passes reads to the RPC, and refuses
 * every signature and send. A plain script, not a function: tsx would compile a function's names into helpers the page
 * does not have.
 */
const walletScript = (address: string) => `(() => {
  const listeners = {};
  const provider = {
    request: async (args) => {
      const out = await window.__auditWallet(args);
      if (out && out.error) throw Object.assign(new Error(out.error.message), { code: out.error.code });
      return out ? out.result : undefined;
    },
    on: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); return provider; },
    removeListener: (ev, fn) => { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); return provider; },
  };
  const info = { uuid: "covenant-audit-ui-${address.toLowerCase()}", name: "Covenant audit wallet", icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E", rdns: "dev.covenant.audit" };
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
})();`;

async function walletAnswer(address: Address, req: { method: string; params?: unknown[] }): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
  switch (req.method) {
    case "eth_requestAccounts":
    case "eth_accounts":
      return { result: [address] };
    case "eth_chainId":
      return { result: "0x14a34" };
    case "net_version":
      return { result: "84532" };
    case "wallet_switchEthereumChain":
    case "wallet_addEthereumChain":
      return { result: null };
  }
  if (/^(eth_send|eth_sign|personal_sign|wallet_)/.test(req.method)) return { error: { code: 4001, message: "The audit's wallet signs nothing" } };
  try {
    return { result: await pub.request({ method: req.method, params: req.params } as never) };
  } catch (e) {
    return { error: { code: -32000, message: (e as Error).message.split("\n")[0] } };
  }
}

/**
 * The launch desk's saved progress for a recorded vault, as the Launch page keeps it after the seed: the launch rebuilt
 * from the vault, its auction (named in the deployment records) and the auction's own getters. Its stored results (the
 * clearing price and the raise, which the page does not read again) are the auction's; the page's outbid figure is not.
 */
async function savedLaunch(l: { vault: Address; auction: Address }) {
  const block = await pub.getBlockNumber();
  const r = <T>(functionName: string) => read<T>(l.vault, covenantVaultAbi as Abi, functionName, [], block);
  const cca = <T>(functionName: string) => read<T>(l.auction, ccaAbi as Abi, functionName, [], block);
  const [key, poolId, issuer, q0] = await Promise.all([r<{ currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }>("poolKey"), r<Hex>("poolId"), r<Address>("issuer"), r<boolean>("quoteIsCurrency0")]);
  const token = q0 ? key.currency1 : key.currency0;
  const [startBlock, endBlock, floorPrice, tickSpacing, clearing, raised, symbol] = await Promise.all([
    cca<bigint>("startBlock"),
    cca<bigint>("endBlock"),
    cca<bigint>("floorPrice"),
    cca<bigint>("tickSpacing"),
    cca<bigint>("clearingPrice"),
    cca<bigint>("currencyRaised"),
    read<string>(token, testTokenAbi as Abi, "symbol", [], block),
  ]);
  const desk = {
    launch: { vault: l.vault, token, symbol, auction: l.auction, key: { currency0: key.currency0, currency1: key.currency1, fee: key.fee, tickSpacing: key.tickSpacing, hooks: key.hooks }, poolId, startBlock, endBlock, floorPrice, auctionTick: tickSpacing },
    creating: null,
    phase: "seeded",
    check: null,
    result: { clearing: Number(clearing) / 2 ** 96, raised: f(raised), outbid: 0 },
    supportBefore: null,
    settled: null,
    bids: [],
    placed: [],
    draft: PRESETS.standard,
    symbol,
  };
  return { issuer, json: JSON.stringify(desk, (_k, v) => (typeof v === "bigint" ? { $bigint: v.toString() } : v)) };
}

/** Until the page's marked figures stop changing in number, and every late key it reads has arrived. */
async function settle(p: Page, waitFor: string[] = []) {
  let last = -1;
  let steady = 0;
  for (let i = 0; i < 150; i++) {
    await p.waitForTimeout(1000);
    const keys = await p.$$eval("[data-fact]", (els) => els.map((e) => e.getAttribute("data-fact") ?? ""));
    const missing = waitFor.filter((w) => !keys.some((k) => k === w || (w.endsWith(":") && k.startsWith(w))));
    steady = keys.length === last && keys.length > 0 && !missing.length ? steady + 1 : 0;
    last = keys.length;
    if (steady >= 3) return [];
    if (i >= 120) return missing;
  }
  return waitFor;
}

async function main() {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const failures: string[] = [];
  const notes: string[] = [];
  let checkedFacts = 0;
  let pendingFacts = 0;
  let relayBlocked = 0;
  const visits: { subject: Subject; page: PageSpec }[] = [];
  for (const page of AUDITED.filter((x) => !x.once)) for (const v of VAULTS) visits.push({ subject: { vault: v.vault, auction: v.auction, symbol: v.symbol }, page });
  for (const page of AUDITED.filter((x) => x.once)) visits.push({ subject: { vault: null, auction: null, symbol: "" }, page });

  for (const { subject: s, page } of visits) {
    const where = `${s.symbol ? `${s.symbol} ` : ""}${page.path}${page.role ? ` as ${page.role}` : ""}${page.wallet ? " with the issuer's address" : ""}`;
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      const store: [string, string][] = [];
      if (s.vault) store.push(["covenant.vault.base-sepolia", s.vault]);
      if (page.role) store.push(["covenant.role", page.role]);
      if (page.wallet && s.vault && s.auction) {
        const saved = await savedLaunch({ vault: s.vault, auction: s.auction });
        await ctx.exposeBinding("__auditWallet", (_src, req: { method: string; params?: unknown[] }) => walletAnswer(saved.issuer, req));
        await ctx.addInitScript({ content: walletScript(saved.issuer) });
        store.push(["covenant.wallet", "dev.covenant.audit"], [`covenant.launch:base-sepolia:${saved.issuer.toLowerCase()}`, saved.json]);
      }
      await ctx.addInitScript((entries) => {
        try {
          for (const [k, v] of entries) localStorage.setItem(k, v);
        } catch {
          /* storage blocked */
        }
      }, store);
      // never anything sent from an audit: the relayer's and the Playground's POSTs are stopped here
      await ctx.route(/\/v1\/(relay|playground)\//, (route) => {
        if (route.request().method() !== "POST") return route.continue();
        relayBlocked++;
        return route.abort();
      });
      const p = await ctx.newPage();
      const errors: string[] = [];
      p.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
      await p.goto(`${URL_BASE}${page.path}?net=base-sepolia`, { waitUntil: "domcontentloaded", timeout: 300_000 });
      const late = await settle(p, page.waitFor);
      if (late.length) {
        // the backend's feed sleeps when idle: its absence is said, not failed; anything else the page reads must arrive
        const soft = late.filter((k) => k.startsWith("tx."));
        for (const k of soft) notes.push(`${where}: no ${k} figures (the backend's feed did not answer)`);
        const hard = late.filter((k) => !k.startsWith("tx."));
        if (hard.length) failures.push(`${where}: ${hard.join(", ")} never appeared`);
      }
      const facts = (await p.$$eval("[data-fact]", (els) =>
        els.map((e) => ({ key: e.getAttribute("data-fact") ?? "", raw: e.getAttribute("data-raw") ?? "", block: e.getAttribute("data-block") })),
      )) as Fact[];
      for (const fct of facts) if (tampered(fct.key)) fct.raw = Number.isFinite(Number(fct.raw)) && fct.raw !== "" ? String(Number(fct.raw) * 2 + 1) : `${fct.raw}x`;
      if (facts.length < page.min) failures.push(`${where}: ${facts.length} marked figures, expected at least ${page.min}`);
      let pending = 0;
      for (const fct of facts) {
        // a transaction is checked by its hash, against what the chain says now; everything else at its block
        const blockless = fct.key.startsWith("tx.");
        if (!fct.block && !blockless) {
          failures.push(`${where}: ${fct.key} carries no block`);
          continue;
        }
        let want: string | null | typeof PENDING;
        try {
          want = await expectedWithRetry(s, fct.key, fct.block ? BigInt(fct.block) : null);
        } catch (e) {
          failures.push(`${where}: ${fct.key} could not be read from the chain: ${(e as Error).message.split("\n")[0]}`);
          continue;
        }
        checkedFacts++;
        if (want === PENDING) {
          // not mined, or not seen yet by this node: a page that said "pending" agrees, anything else cannot be checked yet
          pending++;
          if (fct.raw !== "pending" && fct.key.startsWith("tx.status:")) notes.push(`${where}: ${fct.key} shows ${fct.raw}; this node has no receipt yet`);
          continue;
        }
        if (want === null) failures.push(`${where}: no verifier for ${fct.key}`);
        // pending when the backend read it, mined since: Base Sepolia mines every 200 ms, so the page was right at its time
        else if (fct.key.startsWith("tx.status:") && fct.raw === "pending" && want !== "pending") notes.push(`${where}: ${fct.key} was pending when the page read it, ${want} since`);
        else if (!same(fct.key, fct.raw, want)) failures.push(`${where}: ${fct.key} shows ${fct.raw}, the chain has ${want}${fct.block ? ` at block ${fct.block}` : ""}`);
      }
      pendingFacts += pending;
      const text = await p.evaluate(() => document.body.innerText);
      for (const bad of [/\bTOKEN\b/, /\bNaN\b/, /\bundefined\b/, /\bInfinity\b/]) if (bad.test(text)) failures.push(`${where}: placeholder text ${bad} on the page`);
      if (errors.length) failures.push(`${where}: page errors: ${errors.join(" | ")}`);
      console.log(`  ${where}: ${facts.length} figures checked${pending ? ` (${pending} not mined yet)` : ""}`);
    } catch (e) {
      failures.push(`${where}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    } finally {
      await ctx.close();
    }
  }
  await browser.close();
  const perVault = AUDITED.filter((x) => !x.once).length;
  console.log(
    `audit:ui of ${URL_BASE} against ${RPC}: ${checkedFacts} figures, ${VAULTS.length} vaults, ${perVault} pages each and ${AUDITED.length - perVault} once, ${relayBlocked} relay POSTs blocked`,
  );
  for (const n of notes) console.log(`  · ${n}`);
  if (failures.length) {
    console.log(`\n${failures.length} problem${failures.length === 1 ? "" : "s"}:`);
    for (const x of failures) console.log(`  ✗ ${x}`);
    process.exit(1);
  }
  console.log(`  ✓ every marked figure equals the contracts' own state at its block${pendingFacts ? ` (${pendingFacts} not mined yet, so not checked)` : ""}; no placeholders, no page errors`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
