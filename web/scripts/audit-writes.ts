// npm run audit:writes -- --send [--stages B,D,C,E,T,A,F1,K,H,R,F2,G,J] [--launcher deployer|launch] [--url https://covenant-uhi11.vercel.app] [--rpc <url>]
//                                [--out <dir>] [--env <path to .env>] [--headed]
//
// Real writes, with a wallet, on Base Sepolia: presses the app's own buttons in the system Chrome (playwright-core), one
// browser profile per wallet, with an EIP-6963 wallet in the page. The wallet's sends are signed here in Node with the
// keys derived from .env's PRIVATE_KEY (the deployer and covenant:<role>): a key is never printed and never enters the
// page, which sees only addresses and hashes. Every send is checked by its receipt and by reading the vault back.
//
// Nothing is sent without --send. Guards: chain 84532 only; a send must go to a contract of the deployment, a recorded
// vault or its token, or one this run's own launch created (a contract deploy only during that launch); at most 0.02 ETH
// a send and 0.06 ETH a run in what the page and the script send; gas top-ups from the deployer to the run's own keys
// counted apart, at most 0.025 ETH each and 0.1 ETH a run; at most 90 sends a run, top-ups included; one send at a time
// per key. Playground sessions are never opened.
//
// Two runs at once each need an --out of their own (a second run on one --out is refused: each would overwrite the
// other's state.json) and keys of their own: --launcher launch gives stage A a key apart from the deployer, whose only
// send in that run is the launch key's top-up at the start. Stages R and P act as the wallet that launched AUDT.
//
// Stages (inventory numbers from the Base Sepolia write audit):
//   B  CVQ curator change: propose the keeper key, cancel, propose again (900 s timelock starts)
//   D  CVQ curation: re-centre on TWAP, settled; park support far away, refused before sending; curator claims
//   C  CVQ liquidity: buy first, deposit 1%, a Buy +1% and a Sell 1 from the LP key, claim fees, withdraw 100%
//   E  CVQ, open to anyone (keeper key): poke, restore refused (nothing to restore), collect fees, fund 0.005
//   T  test funds: the top bar's offer to a wallet under 0.002 ETH (the helper key), sent by the relayer
//   A  Launch from the page: create AUDT, 4 bids, close, sweep, a reload 1,900 blocks after registration, migrate and
//      adopt, seed, exit and claim
//   F1 CVQ: accept the change after the timelock, the replaced curator's claim (K), propose the curator key back
//   K  CVQ: the replaced curator's claim alone (while the curator key is not the curator)
//   H  CVQ principal: withdraw 1% of what has vested (irreversible: it goes to the treasury)
//   R  AUDT restore the way the app's crash finder sets it up: guard passing, a deeper reserve if needed, the
//      shallowest stranding sell-off, then Call restore on the Keep page
//   F2 CVQ: accept the curator key back after the timelock
//   G  CVQ issuer: transfer to the issuer key, accept, transfer back, accept
//   J  /ledger "Yours" in every wallet's profile lists that wallet's sends
//   P  the picker keeps the launch: open Launch, then a fresh load lists AUDT (no new launch)
//   Y  a Sell 1 with its approval: "Yours" lists both transactions

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BrowserContext, type Locator, type Page, chromium } from "playwright-core";
import {
  type Abi,
  type Address,
  type Hex,
  concat,
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  formatEther,
  http,
  keccak256,
  maxUint256,
  nonceManager,
  parseEther,
  toHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import * as abis from "../src/chain/abi.generated";
import { createChainCtx } from "../src/chain/client";
import { findCrash } from "../src/chain/crashsim";
import { NEVER } from "../src/chain/launch";
import { paidIn0, swapCall } from "../src/chain/market";
import { toPrice } from "../src/chain/price";
import type { Network } from "../src/chain/network";
import { deepenReserve } from "../src/chain/plans";
import { readVaultView } from "../src/chain/view";

const argv = process.argv.slice(2);
const opt = (name: string, dflt: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const SEND = argv.includes("--send");
const URL_BASE = opt("url", "https://covenant-uhi11.vercel.app").replace(/\/$/, "");
const RPC = opt("rpc", process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org");
const STAGES = opt("stages", "B,D,C,E,T,A,F1,K,H,R,F2,G,J").split(",");
const OUT = opt("out", join(process.cwd(), ".audit-writes"));
const HEADED = argv.includes("--headed");
/** The wallet stage A launches from: the deployer, or `launch`, a key of its own (its nonces apart from the deployer's). */
const LAUNCHER = opt("launcher", "deployer");

const ROOT = join(process.cwd(), "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "deployments", "84532.json"), "utf8")) as Record<string, string>;
const runtime = JSON.parse(readFileSync(join(ROOT, "deployments", "84532.runtime.json"), "utf8")) as {
  launches: { vault: Address; token: Address; auction: Address; symbol: string }[];
};
const CVQ = runtime.launches.find((l) => l.symbol === "CVQ")!;

const CHAIN_ID = 84532;
const PER_SEND = parseEther("0.02");
const PER_RUN = parseEther("0.06");
const MAX_SENDS = 90;
const TOP_UP = parseEther("0.01");
// Gas for the run's own keys: it stays with keys derived from the same PRIVATE_KEY, so it has a budget of its own.
const TOP_UP_MAX = parseEther("0.025");
const TOP_UPS_PER_RUN = parseEther("0.1");

// ---------------------------------------------------------------- keys (never printed)

function readEnv(): Record<string, string> {
  return Object.fromEntries(
    readFileSync(opt("env", join(ROOT, ".env")), "utf8")
      .split("\n")
      .filter((l) => /^[A-Z_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim().replace(/^"|"$/g, "")]),
  );
}
const BASE_KEY = readEnv().PRIVATE_KEY?.replace(/^0x/i, "");
if (!BASE_KEY) throw new Error("No PRIVATE_KEY in .env");
const keyFor = (tag: string | null): Hex => (tag === null ? `0x${BASE_KEY}` : keccak256(concat([`0x${BASE_KEY}` as Hex, toHex(`covenant:${tag}`)])));
const LABELS = ["deployer", "curator", "lp", "keeper", "issuer", "helper", "launch"] as const;
type Label = (typeof LABELS)[number];
const accounts = Object.fromEntries(LABELS.map((l) => [l, privateKeyToAccount(keyFor(l === "deployer" ? null : l), { nonceManager })])) as Record<
  Label,
  ReturnType<typeof privateKeyToAccount>
>;
const addr = (l: Label) => accounts[l].address;

const pub = createPublicClient({ chain: baseSepolia, transport: http(RPC, { retryCount: 4, retryDelay: 700 }) });
const walletOf = (l: Label) => createWalletClient({ chain: baseSepolia, account: accounts[l], transport: http(RPC, { retryCount: 2 }) });
const wallets = Object.fromEntries(LABELS.map((l) => [l, walletOf(l)])) as unknown as Record<Label, ReturnType<typeof walletOf>>;

// ---------------------------------------------------------------- run state, kept between invocations

type Sent = { stage: string; step: string; wallet: Label; to: string | null; fn: string; value: string; hash: Hex; status?: string; block?: string };
type State = {
  sends: Sent[];
  spentWei: string;
  /** `by`: the wallet that launched it, its curator and the holder of its tokens (the deployer when not recorded) */
  audt?: { vault: Address; token: Address; auction: Address; registeredAt: string; by?: Label };
  proposedAt?: Record<string, number>;
  results: { stage: string; step: string; ok: boolean; note: string }[];
};
mkdirSync(join(OUT, "shots"), { recursive: true });
// One run per --out: two would each write state.json from their own memory, and one's sends would vanish from it.
const LOCK = join(OUT, "run.lock");
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
const holder = existsSync(LOCK) ? Number(readFileSync(LOCK, "utf8")) : 0;
if (holder && holder !== process.pid && alive(holder)) throw new Error(`Another audit:writes run (pid ${holder}) is using ${OUT}: give this one an --out of its own`);
writeFileSync(LOCK, String(process.pid));
process.on("exit", () => {
  try {
    if (readFileSync(LOCK, "utf8") === String(process.pid)) unlinkSync(LOCK);
  } catch {
    /* gone already */
  }
});
const STATE_FILE = join(OUT, "state.json");
const state: State = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : { sends: [], spentWei: "0", results: [] };
const save = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
let runSpent = 0n;
let runSends = 0;
let runToppedUp = 0n;
let runTopUps = 0;
let stage = "";
let step = "";

function result(ok: boolean, note: string) {
  state.results.push({ stage, step, ok, note });
  save();
  console.log(`${ok ? "PASS" : "FAIL"} [${stage}] ${step}: ${note}`);
}

// ---------------------------------------------------------------- the guarded sender

const allow = new Set<string>(
  [
    ...Object.values(manifest).filter((v) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v)),
    ...runtime.launches.flatMap((l) => [l.vault, l.token]),
  ].map((a) => a.toLowerCase()),
);
let allowDeploy = false;
const locks = new Map<Label, Promise<unknown>>();
async function serial<T>(who: Label, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(who) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  locks.set(
    who,
    prev.then(() => mine),
  );
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
  }
}

const ALL_ABIS = (Object.values(abis) as unknown[]).filter((a) => Array.isArray(a)) as Abi[];
function fnName(data: Hex | undefined): string {
  if (!data || data === "0x") return "transfer";
  for (const abi of ALL_ABIS) {
    try {
      return decodeFunctionData({ abi, data }).functionName;
    } catch {
      /* not this ABI */
    }
  }
  return data.length > 10 && !allowDeploy ? data.slice(0, 10) : "deploy";
}

type Tx = { from?: string; to?: string | null; data?: Hex; value?: Hex; gas?: Hex };
type WalletErr = { code: number; message: string };

async function guardedSend(who: Label, tx: Tx): Promise<{ result?: Hex; error?: WalletErr }> {
  if (!SEND) return { error: { code: 4001, message: "Declined: the audit was started without --send" } };
  if (tx.from && tx.from.toLowerCase() !== addr(who).toLowerCase()) return { error: { code: 4100, message: "From is not this wallet" } };
  const to = tx.to ? tx.to.toLowerCase() : null;
  if (to === null && !allowDeploy) return { error: { code: 4100, message: "Contract deploys are allowed only during the launch stage" } };
  if (to !== null && !allow.has(to)) return { error: { code: 4100, message: `${to} is not on the audit's allowlist` } };
  const value = tx.value ? BigInt(tx.value) : 0n;
  if (value > PER_SEND) return { error: { code: 4100, message: `A send of ${formatEther(value)} ETH is above the audit's 0.02 ETH cap` } };
  if (runSpent + value > PER_RUN) return { error: { code: 4100, message: "The audit's 0.06 ETH budget for this run is spent" } };
  if (runSends >= MAX_SENDS) return { error: { code: 4100, message: "The audit's send budget for this run is spent" } };
  return serial(who, async () => {
    try {
      const hash = await wallets[who].sendTransaction({
        account: accounts[who],
        chain: baseSepolia,
        to: tx.to ? (tx.to as Address) : undefined,
        data: tx.data,
        value,
        gas: tx.gas ? BigInt(tx.gas) : undefined,
      } as never);
      runSpent += value;
      runSends++;
      state.spentWei = (BigInt(state.spentWei) + value).toString();
      state.sends.push({ stage, step, wallet: who, to, fn: fnName(tx.data), value: formatEther(value), hash });
      save();
      // During the launch, what a send creates (the token, the vault, the auction) is allowed for the sends after it:
      // wait for its receipt before answering the page, so its next send finds the address on the list.
      if (allowDeploy) {
        const r = await pub.waitForTransactionReceipt({ hash, timeout: 240_000 });
        if (r.contractAddress) allow.add(r.contractAddress.toLowerCase());
        for (const l of r.logs) allow.add(l.address.toLowerCase());
      }
      return { result: hash };
    } catch (e) {
      return { error: { code: -32000, message: (e as Error).message.split("\n")[0] } };
    }
  });
}

/** A plain transfer from the deployer to one of the run's own keys, so it has gas (not through the page). */
async function topUp(who: Label, floor = parseEther("0.008"), amount = TOP_UP) {
  const bal = await pub.getBalance({ address: addr(who) });
  if (bal >= floor) return;
  if (!SEND) throw new Error("--send is needed to top up keys");
  if (amount > TOP_UP_MAX) throw new Error(`A top-up of ${formatEther(amount)} ETH is above the audit's ${formatEther(TOP_UP_MAX)} ETH cap`);
  if (runToppedUp + amount > TOP_UPS_PER_RUN) throw new Error(`The audit's ${formatEther(TOP_UPS_PER_RUN)} ETH of top-ups for this run is spent`);
  if (runSends >= MAX_SENDS) throw new Error("The audit's send budget for this run is spent");
  const hash = await serial("deployer", () => wallets.deployer.sendTransaction({ account: accounts.deployer, chain: baseSepolia, to: addr(who), value: amount } as never));
  runSends++;
  runTopUps++;
  runToppedUp += amount;
  await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  state.sends.push({ stage, step: `top up ${who}`, wallet: "deployer", to: addr(who).toLowerCase(), fn: "transfer", value: formatEther(amount), hash, status: "success" });
  save();
  console.log(`  topped up ${who} (${addr(who)}) with ${formatEther(amount)} ETH: ${hash}`);
}

// ---------------------------------------------------------------- the wallet in the page

type W = { label: Label; ctx: BrowserContext; page: Page };
const open: Partial<Record<Label, W>> = {};

async function handle(who: Label, req: { method: string; params?: unknown[] }): Promise<{ result?: unknown; error?: WalletErr }> {
  const me = addr(who);
  switch (req.method) {
    case "eth_requestAccounts":
    case "eth_accounts":
      return { result: [me] };
    case "eth_chainId":
      return { result: toHex(CHAIN_ID) };
    case "net_version":
      return { result: String(CHAIN_ID) };
    case "wallet_switchEthereumChain": {
      const want = (req.params?.[0] as { chainId?: string } | undefined)?.chainId?.toLowerCase();
      return want === toHex(CHAIN_ID) ? { result: null } : { error: { code: 4902, message: "The audit wallet is on Base Sepolia only" } };
    }
    case "wallet_addEthereumChain":
      return { result: null };
    case "wallet_requestPermissions":
    case "wallet_getPermissions":
      return { result: [{ parentCapability: "eth_accounts" }] };
    case "eth_sendTransaction":
    case "wallet_sendTransaction":
      return guardedSend(who, (req.params?.[0] ?? {}) as Tx);
    case "personal_sign":
    case "eth_sign":
    case "eth_signTypedData_v4":
      return { error: { code: 4200, message: "The audit wallet signs no messages" } };
    default:
      try {
        return { result: await pub.request({ method: req.method, params: req.params } as never) };
      } catch (e) {
        const err = e as { code?: number; message: string; data?: unknown };
        return { error: { code: err.code ?? -32603, message: err.message.split("\n")[0] } };
      }
  }
}

/** The EIP-6963 wallet the page sees: it asks Node for everything, through the `__covenantAudit` binding. */
const walletScript = (address: string) => `(() => {
  const listeners = {};
  const provider = {
    isCovenantAudit: true,
    request: async (args) => {
      const out = await window.__covenantAudit(args);
      if (out && out.error) throw Object.assign(new Error(out.error.message), { code: out.error.code });
      return out ? out.result : undefined;
    },
    on: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); return provider; },
    removeListener: (ev, fn) => { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); return provider; },
  };
  const info = { uuid: "covenant-audit-${address.toLowerCase()}", name: "Covenant audit wallet", icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E", rdns: "dev.covenant.audit" };
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
})();`;

async function wallet(who: Label): Promise<W> {
  if (open[who]) return open[who]!;
  const ctx = await chromium.launchPersistentContext(join(OUT, "profiles", who), { channel: "chrome", headless: !HEADED, viewport: { width: 1440, height: 1000 } });
  // never a Playground chain from an audit
  await ctx.route(/\/v1\/playground\//, (r) => (r.request().method() === "GET" ? r.continue() : r.abort()));
  await ctx.exposeBinding("__covenantAudit", (_src, req: { method: string; params?: unknown[] }) => handle(who, req));
  // A plain script, not a function: tsx would compile a function's names into helpers the page does not have.
  await ctx.addInitScript({ content: walletScript(addr(who)) });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("pageerror", (e) => console.log(`  [${who}] page error: ${String(e).split("\n")[0]}`));
  const w = { label: who, ctx, page };
  open[who] = w;
  return w;
}

/** Open a page as a wallet, with the vault and role chosen first (as the picker and the role menu would save them). */
async function go(w: W, path: string, o: { vault?: Address; role?: string; launches?: unknown[] } = {}) {
  if (!w.page.url().startsWith(URL_BASE)) await w.page.goto(`${URL_BASE}/ledger?net=base-sepolia`, { waitUntil: "domcontentloaded", timeout: 300_000 });
  await w.page.evaluate(
    ([vault, role, launches]) => {
      localStorage.setItem("covenant.wallet", "dev.covenant.audit");
      if (vault) localStorage.setItem("covenant.vault.base-sepolia", vault as string);
      if (role) localStorage.setItem("covenant.role", role as string);
      if (launches) {
        const had = JSON.parse(localStorage.getItem("covenant.launches.base-sepolia") ?? "[]") as { vault: string }[];
        const add = (launches as { vault: string }[]).filter((l) => !had.some((h) => h.vault.toLowerCase() === l.vault.toLowerCase()));
        localStorage.setItem("covenant.launches.base-sepolia", JSON.stringify([...had, ...add]));
      }
    },
    [o.vault ?? null, o.role ?? null, o.launches ?? null] as const,
  );
  await w.page.goto(`${URL_BASE}${path}?net=base-sepolia`, { waitUntil: "domcontentloaded", timeout: 300_000 });
  try {
    await w.page.locator(`header button[title*="${addr(w.label)}"]`).first().waitFor({ timeout: 90_000 });
  } catch (e) {
    await w.page.screenshot({ path: join(OUT, "shots", `no-wallet-${w.label}-${Date.now()}.png`) }).catch(() => undefined);
    throw e;
  }
}

const busy = (p: Page) => p.locator('header span[aria-live="polite"]');
async function idle(p: Page, timeout: number) {
  const until = Date.now() + timeout;
  let quiet = 0;
  while (Date.now() < until) {
    quiet = (await busy(p).count()) === 0 ? quiet + 1 : 0;
    if (quiet >= 3) return;
    await p.waitForTimeout(500);
  }
  throw new Error(`still busy after ${Math.round(timeout / 1000)} s: ${await busy(p).first().getAttribute("title").catch(() => "?")}`);
}
const toastText = async (p: Page) => (await p.locator('div.fixed[aria-live="polite"]').innerText().catch(() => "")).replace(/\s+/g, " ").trim();

/**
 * Press a button that sends, and wait for the app to finish: every send it made is mined and checked. `sends` is the
 * range of sends the press must make; the result says what the toast said.
 */
async function press(w: W, button: Locator, o: { sends: [number, number]; fns?: string[]; timeout?: number; label?: string; either?: boolean }) {
  const label = o.label ?? step;
  await button.waitFor({ timeout: 120_000 });
  const text = (await button.innerText()).trim();
  if (await button.isDisabled()) {
    result(false, `${label}: the button is disabled ("${text}")`);
    return null;
  }
  const before = state.sends.length;
  const nonce = await pub.getTransactionCount({ address: addr(w.label), blockTag: "pending" });
  await button.click();
  await w.page.waitForTimeout(1500);
  await idle(w.page, o.timeout ?? 240_000);
  const toast = await toastText(w.page);
  const mine = state.sends.slice(before).filter((s) => s.wallet === w.label);
  for (const s of mine) {
    const r = await pub.waitForTransactionReceipt({ hash: s.hash, timeout: 240_000 });
    s.status = r.status;
    s.block = r.blockNumber.toString();
  }
  save();
  await w.page.screenshot({ path: join(OUT, "shots", `${stage}-${step.replace(/[^a-z0-9]+/gi, "-")}.png`) });
  const n = mine.length;
  if (n === 0 && o.either) {
    // refused before sending: the page must say why, and the wallet's nonce must not have moved
    const after = await pub.getTransactionCount({ address: addr(w.label), blockTag: "pending" });
    result(after === nonce && toast.length > 0, `"${text}" → refused before sending (nonce ${nonce} → ${after}); toast: ${toast.slice(0, 200)}`);
    return { sends: mine, toast, ok: after === nonce };
  }
  const bad = mine.filter((s) => s.status !== "success");
  const fnsOk = !o.fns || o.fns.every((f) => mine.some((s) => s.fn === f));
  const ok = n >= o.sends[0] && n <= o.sends[1] && bad.length === 0 && fnsOk && !/Reverted|Failed|Not sent|Declined/.test(toast.slice(0, 120));
  result(ok, `"${text}" → ${n} send(s) [${mine.map((s) => `${s.fn} ${s.hash.slice(0, 10)}… ${s.status}`).join(", ")}]; toast: ${toast.slice(0, 160)}`);
  return { sends: mine, toast, ok };
}

/** A button that must refuse before sending: disabled, with the contract's reason, and the wallet's nonce unchanged. */
async function refused(w: W, button: Locator, want: RegExp) {
  await button.waitFor({ timeout: 120_000 });
  const nonce = await pub.getTransactionCount({ address: addr(w.label), blockTag: "pending" });
  const text = (await button.innerText()).trim();
  const disabled = await button.isDisabled();
  if (!disabled) await button.click().catch(() => undefined);
  await w.page.waitForTimeout(2000);
  const after = await pub.getTransactionCount({ address: addr(w.label), blockTag: "pending" });
  await w.page.screenshot({ path: join(OUT, "shots", `${stage}-${step.replace(/[^a-z0-9]+/gi, "-")}.png`) });
  result(after === nonce && want.test(text), `"${text}" (${disabled ? "disabled" : "enabled"}), nonce ${nonce} → ${after}`);
}

/** Set a range slider by its label, as a hand on it would (React sees the input event). */
async function slide(p: Page, label: string, value: number) {
  await p.getByLabel(label, { exact: true }).evaluate((el, v) => {
    const input = el as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, String(v));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
}

// ---------------------------------------------------------------- reads

const vaultRead = <T>(vault: Address, functionName: string, args: readonly unknown[] = []) =>
  pub.readContract({ address: vault, abi: abis.covenantVaultAbi, functionName, args } as never) as Promise<T>;
const same = (a: string | undefined | null, b: string | undefined | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const head = async () => Number(await pub.getBlockNumber());
async function untilBlock(n: number) {
  for (;;) {
    const h = await head();
    if (h >= n) return;
    await new Promise((r) => setTimeout(r, Math.min(30_000, Math.max(2_000, (n - h) * 200))));
  }
}
async function check(ok: boolean, note: string) {
  result(ok, note);
}

// ---------------------------------------------------------------- stages

async function stageB() {
  const dep = await wallet("deployer");
  await go(dep, "/govern", { vault: CVQ.vault, role: "issuer" });
  step = "state before";
  const [issuer, curator, pending] = await Promise.all(["issuer", "curator", "pendingCurator"].map((f) => vaultRead<Address>(CVQ.vault, f)));
  await check(same(issuer, addr("deployer")) && pending === zeroAddress, `CVQ issuer ${issuer}, curator ${curator}, pending ${pending}`);
  for (const [i, s] of (["propose the keeper key", "cancel", "propose the keeper key again"] as const).entries()) {
    step = s;
    if (i === 1) await press(dep, dep.page.getByRole("button", { name: "Cancel change" }), { sends: [1, 1], fns: ["cancelCuratorProposal"] });
    else {
      await dep.page.getByLabel("Curator to propose").fill(addr("keeper"));
      await press(dep, dep.page.getByRole("button", { name: /^Propose 0x/ }), { sends: [1, 1], fns: ["proposeCurator"] });
    }
    const p = await vaultRead<Address>(CVQ.vault, "pendingCurator");
    const shown = await dep.page.locator('[data-fact="vault.pendingCurator"]').first().getAttribute("data-raw");
    await check(i === 1 ? p === zeroAddress : same(p, addr("keeper")), `pending curator on chain ${p}, on the page ${shown || "none"}`);
  }
  state.proposedAt = { ...state.proposedAt, keeper: Date.now() };
  save();
}

async function stageD() {
  const cur = await wallet("curator");
  await topUp("curator");
  await go(cur, "/curate", { vault: CVQ.vault, role: "curator" });
  step = "re-centre on TWAP";
  await cur.page.getByRole("button", { name: /Re-centre on TWAP/ }).click();
  await cur.page.getByRole("button", { name: "Submit reshape" }).waitFor({ timeout: 120_000 });
  const before = await vaultRead<readonly [bigint, bigint]>(CVQ.vault, "support");
  await press(cur, cur.page.getByRole("button", { name: "Submit reshape" }), { sends: [1, 1], fns: ["reshape"] });
  const after = await vaultRead<readonly [bigint, bigint]>(CVQ.vault, "support");
  await check(after[0] >= after[1], `support ${before[0]} → ${after[0]} bps (minimum ${after[1]})`);
  step = "park support far away (soft rug)";
  await cur.page.getByRole("button", { name: /Park support far away/ }).click();
  await cur.page.waitForTimeout(6000);
  await refused(cur, cur.page.getByRole("button", { name: /The contract refuses this|Submit reshape/ }), /The contract refuses this/);
  step = "curator claims";
  await go(cur, "/govern", { vault: CVQ.vault, role: "curator" });
  await press(cur, cur.page.getByRole("button", { name: "Curator claims" }), { sends: [1, 1], fns: ["claimCuratorFees"], either: true });
}

async function stageC() {
  const lp = await wallet("issuer"); // holds no CVQ, so the page offers its buy first
  await topUp("issuer");
  await go(lp, "/provide", { vault: CVQ.vault, role: "lp" });
  await slide(lp.page, "New shares, as a share of the vault today", 1);
  await lp.page.waitForTimeout(4000);
  step = "buy first";
  const buy = lp.page.getByRole("button", { name: /^Buy .* from the pool first$/ });
  if (await buy.count()) await press(lp, buy, { sends: [1, 1], fns: ["swap"] });
  else result(false, "no buy-first offer although the wallet holds no CVQ");
  step = "deposit 1%";
  const dep = await press(lp, lp.page.getByRole("button", { name: "Deposit", exact: true }), { sends: [1, 2], fns: ["deposit"] });
  const shares = await vaultRead<bigint>(CVQ.vault, "sharesOf", [addr("issuer")]);
  await check(!!dep && shares > 0n, `shares on chain ${shares}`);
  // trades between deposit and claim, from the LP key, which holds CVQ
  const trader = await wallet("lp");
  await topUp("lp");
  await go(trader, "/vault", { vault: CVQ.vault, role: "holder" });
  step = "Buy +1%";
  await press(trader, trader.page.getByRole("button", { name: "Buy +1%" }), { sends: [1, 1], fns: ["swap"] });
  step = "Sell 1";
  await press(trader, trader.page.getByRole("button", { name: "Sell 1" }), { sends: [1, 2], fns: ["swap"] });
  step = "collect the pool's fees";
  await go(lp, "/govern", { vault: CVQ.vault, role: "lp" });
  await press(lp, lp.page.getByRole("button", { name: "Collect fees" }), { sends: [1, 1], fns: ["collectFees"], either: true });
  step = "claim fees";
  await go(lp, "/provide", { vault: CVQ.vault, role: "lp" });
  await press(lp, lp.page.getByRole("button", { name: "Claim fees" }), { sends: [1, 1], fns: ["claimFees"], either: true });
  step = "withdraw 100%";
  await slide(lp.page, "Withdraw", 100);
  await lp.page.waitForTimeout(3000);
  await press(lp, lp.page.getByRole("button", { name: "Withdraw", exact: true }), { sends: [1, 1], fns: ["withdraw"] });
  const left = await vaultRead<bigint>(CVQ.vault, "sharesOf", [addr("issuer")]);
  await check(left === 0n, `shares left ${left}`);
}

async function stageE() {
  const kp = await wallet("keeper");
  await topUp("keeper");
  await go(kp, "/keep", { vault: CVQ.vault, role: "keeper" });
  step = "poke";
  await press(kp, kp.page.getByRole("button", { name: "Call poke()" }), { sends: [1, 1], fns: ["poke"] });
  step = "restore refused while support holds";
  await refused(kp, kp.page.getByRole("button", { name: /restore|Restore/ }).first(), /Nothing to restore/);
  await go(kp, "/govern", { vault: CVQ.vault, role: "keeper" });
  step = "collect fees";
  await press(kp, kp.page.getByRole("button", { name: "Collect fees" }), { sends: [1, 1], fns: ["collectFees"], either: true });
  step = "fund the bounty 0.005";
  const pool0 = await vaultRead<bigint>(CVQ.vault, "bountyPool");
  await kp.page.getByLabel("ETH to fund the bounty pool with").fill("0.005");
  await press(kp, kp.page.getByRole("button", { name: /^Fund 0\.005/ }), { sends: [1, 1], fns: ["fundBounty"] });
  const pool1 = await vaultRead<bigint>(CVQ.vault, "bountyPool");
  await check(pool1 - pool0 === parseEther("0.005"), `bounty pool ${formatEther(pool0)} → ${formatEther(pool1)} ETH`);
}

/** Test funds (#26): the top bar's offer to a wallet under 0.002 ETH, sent by the backend's relayer, not the wallet. */
async function stageT() {
  const w = await wallet("helper");
  await go(w, "/keep", { vault: CVQ.vault, role: "keeper" });
  step = "test funds for a wallet that holds nothing";
  const bal0 = await pub.getBalance({ address: addr("helper") });
  const drip = w.page.getByRole("button", { name: "Get test funds" });
  // the page reads the wallet's balance and the relayer's status after it connects: give both time to answer
  const shown = await drip.waitFor({ timeout: 60_000 }).then(() => true, () => false);
  if (!shown) return result(false, `no test-funds button within 60 s (balance ${formatEther(bal0)} ETH)`);
  await drip.click();
  let bal = bal0;
  for (let i = 0; i < 40 && bal <= bal0; i++) {
    await w.page.waitForTimeout(3000);
    bal = await pub.getBalance({ address: addr("helper") });
  }
  await w.page.screenshot({ path: join(OUT, "shots", "T-test-funds.png") });
  // the offer goes once the action has finished (after the app reads the chain again, at most 10 s later)
  const gone = await drip.waitFor({ state: "detached", timeout: 30_000 }).then(() => true, () => false);
  await check(bal > bal0 && gone, `balance ${formatEther(bal0)} → ${formatEther(bal)} ETH, sent by the relayer; offer hidden after: ${gone}; toast: ${(await toastText(w.page)).slice(0, 160)}`);
}

/** The Launch page's step buttons, in the order a launch goes through them. */
const LAUNCH_STEPS = [
  ["create", /^(Create the vault and open the auction|Resume: finish the vault and the auction)$/],
  ["bids", /^Place the (bids|remaining \d+ bids?)$/],
  ["close", /^Close the auction$/],
  ["sweep", /^Sweep .* unsold/],
  ["migrate", /^(Migrate into Covenant|Adopt the launch's positions into the vault)$/],
  ["seed", /^Run the demand-shaped seed$/],
  ["settle", /Exit the bids and claim the tokens/],
] as const;
type LaunchStep = (typeof LAUNCH_STEPS)[number][0];

/** The steps the Launch page offers now, once it has read the launch back (it restores the saved one after loading). */
async function offered(p: Page, timeout = 90_000): Promise<Set<LaunchStep>> {
  const until = Date.now() + timeout;
  for (;;) {
    const found = new Set<LaunchStep>();
    for (const [name, re] of LAUNCH_STEPS) if (await p.getByRole("button", { name: re }).first().isVisible().catch(() => false)) found.add(name);
    if (found.size || Date.now() > until) return found;
    await p.waitForTimeout(1500);
  }
}
const stepButton = (p: Page, name: LaunchStep) => p.getByRole("button", { name: LAUNCH_STEPS.find(([n]) => n === name)![1] }).first();

function noteAudt(launch: { launch?: { vault?: string; token?: string; auction?: string } } | null) {
  const l = launch?.launch;
  const reg = state.sends.filter((s) => s.stage === "A" && s.fn === "initializeDistribution" && s.status === "success").at(-1);
  if (!l?.vault || !l.token || !l.auction || !reg?.block) return;
  state.audt = { vault: l.vault as Address, token: l.token as Address, auction: l.auction as Address, registeredAt: reg.block, by: LAUNCHER as Label };
  for (const a of [l.vault, l.token, l.auction]) allow.add(a.toLowerCase());
  save();
}

async function stageA() {
  const who = LAUNCHER as Label;
  if (!LABELS.includes(who)) throw new Error(`no wallet ${LAUNCHER}`);
  if (who !== "deployer") await topUp(who, parseEther("0.02"), parseEther("0.025"));
  const dep = await wallet(who);
  const savedKey = `covenant.launch:base-sepolia:${addr(who).toLowerCase()}`;
  const readSaved = () => dep.page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), savedKey);
  await go(dep, "/launch");
  allowDeploy = true;
  try {
    if (!(await readSaved())) {
      step = "terms";
      await dep.page.getByRole("button", { name: /^Standard/ }).click();
      await slide(dep.page, "Epoch length", 1);
      await slide(dep.page, "Averaging window", 5);
      await slide(dep.page, "Lock on issuer principal", 30);
      await slide(dep.page, "Vesting after the lock", 0);
      await slide(dep.page, "Curator change timelock", 1);
      await dep.page.getByLabel("Token symbol").fill("AUDT");
      await dep.page.waitForTimeout(1500);
    }
    const done = new Set<LaunchStep>();
    let reloaded = false;
    for (let turn = 0; turn < 14; turn++) {
      const now = await offered(dep.page);
      noteAudt(await readSaved());
      const next = (["create", "bids", "close", "sweep", "migrate", "seed", "settle"] as const).find((n) => now.has(n) && !(done.has(n) && (n === "sweep" || n === "settle")));
      if (!next) break;
      if (next === "create") {
        step = "create the vault and open the auction";
        await press(dep, stepButton(dep.page, "create"), { sends: [1, 4], timeout: 600_000 });
        noteAudt(await readSaved());
        await check(!!state.audt, `AUDT ${JSON.stringify(state.audt ?? null)}`);
      } else if (next === "bids") {
        step = "place 4 bids";
        for (let i = 0; i < 4; i++) if ((await dep.page.locator('input[aria-label$=": ETH"]').count()) < 4) await dep.page.getByRole("button", { name: "Add a bid" }).click();
        const amounts = ["0.004", "0.003", "0.003", "0.002"];
        const inputs = dep.page.locator('input[aria-label$=": ETH"]');
        for (let i = 0; i < 4; i++) if (await inputs.nth(i).isEnabled()) await inputs.nth(i).fill(amounts[i]);
        await dep.page.waitForTimeout(1500);
        await press(dep, stepButton(dep.page, "bids"), { sends: [1, 4], fns: ["submitBid"], timeout: 600_000 });
      } else if (next === "close") {
        step = "close the auction";
        await press(dep, stepButton(dep.page, "close"), { sends: [1, 1], fns: ["checkpoint"], timeout: 900_000 });
      } else if (next === "sweep") {
        step = "sweep the unsold tokens";
        await press(dep, stepButton(dep.page, "sweep"), { sends: [1, 1], fns: ["sweepUnsoldTokens"] });
      } else if (next === "migrate" && !reloaded && state.audt) {
        // as someone who closed the tab during the auction and came back: a reload once the registration log has left
        // the app's 1,800-block scan, before migrating
        step = "reload 1,900 blocks after registration";
        const target = Number(state.audt.registeredAt) + 1_900;
        console.log(`  waiting for block ${target} (head ${await head()})`);
        await untilBlock(target);
        await dep.page.reload({ waitUntil: "domcontentloaded" });
        await dep.page.locator(`header button[title*="${addr(who)}"]`).first().waitFor({ timeout: 90_000 });
        reloaded = true;
        result(true, `reloaded at block ${await head()}`);
        continue;
      } else if (next === "migrate") {
        step = "migrate and adopt";
        await press(dep, stepButton(dep.page, "migrate"), { sends: [1, 2], fns: ["adopt"], timeout: 600_000 });
        if (state.audt) await check((await vaultRead<bigint>(state.audt.vault, "adoptedAt")) > 0n, "AUDT adopted on chain");
        step = "the vault is selected and the seed offered (gap 2)";
        // the seed is offered once the new vault's numbers have loaded: wait for it rather than for any step
        const seedOffered = await stepButton(dep.page, "seed").waitFor({ timeout: 120_000 }).then(() => true, () => false);
        const selected = await dep.page.evaluate(() => localStorage.getItem("covenant.vault.base-sepolia"));
        await check(same(selected, state.audt?.vault) && seedOffered, `selected ${selected}; seed offered: ${seedOffered}`);
      } else if (next === "seed") {
        step = "seed";
        await press(dep, stepButton(dep.page, "seed"), { sends: [1, 1], fns: ["reshape"] });
      } else if (next === "settle") {
        step = "exit the bids and claim the tokens";
        await press(dep, stepButton(dep.page, "settle"), { sends: [1, 8], fns: ["claimTokens"], timeout: 600_000 });
      }
      done.add(next);
    }
    for (const must of ["close", "migrate", "seed", "settle"] as const) if (!done.has(must)) result(false, `the launch never offered "${must}" (offered now: ${[...(await offered(dep.page, 5_000))].join(", ") || "nothing"})`);
    step = "a later reload still lists AUDT (gap 2)";
    await go(dep, "/vault");
    await dep.page.waitForTimeout(10_000);
    const listed = (await dep.page.evaluate(() => localStorage.getItem("covenant.launches.base-sepolia") ?? "")).toLowerCase();
    const selected = await dep.page.evaluate(() => localStorage.getItem("covenant.vault.base-sepolia"));
    const picker = await dep.page.locator("main").innerText();
    await check(!!state.audt && listed.includes(state.audt.vault.toLowerCase()), `remembered: ${!!state.audt && listed.includes(state.audt.vault.toLowerCase())}; saved choice ${selected}; picker shows AUDT: ${picker.includes("AUDT")}`);
  } finally {
    allowDeploy = false;
  }
}

async function acceptAfterTimelock(target: Label, name: string) {
  const kp = await wallet("keeper");
  await topUp("keeper");
  await go(kp, "/govern", { vault: CVQ.vault, role: "keeper" });
  step = `accept ${name} after the timelock`;
  const ready = Number(await vaultRead<bigint>(CVQ.vault, "curatorReadyAt"));
  for (;;) {
    const now = Number((await pub.getBlock()).timestamp);
    if (now >= ready + 5) break;
    console.log(`  curator change ready in ${ready - now} s`);
    await new Promise((r) => setTimeout(r, Math.min(60_000, (ready - now + 6) * 1000)));
  }
  await go(kp, "/govern", { vault: CVQ.vault, role: "keeper" });
  await press(kp, kp.page.getByRole("button", { name: "Accept change" }), { sends: [1, 1], fns: ["acceptCurator"] });
  const c = await vaultRead<Address>(CVQ.vault, "curator");
  await check(same(c, addr(target)), `curator on chain ${c}`);
}

async function stageF1() {
  await acceptAfterTimelock("keeper", "the keeper key");
  await stageK();
  step = "propose the curator key back";
  const dep = await wallet("deployer");
  await go(dep, "/govern", { vault: CVQ.vault, role: "issuer" });
  await dep.page.getByLabel("Curator to propose").fill(addr("curator"));
  await press(dep, dep.page.getByRole("button", { name: /^Propose 0x/ }), { sends: [1, 1], fns: ["proposeCurator"] });
  const p = await vaultRead<Address>(CVQ.vault, "pendingCurator");
  await check(same(p, addr("curator")), `pending curator ${p}`);
}

/** The replaced curator's claim (#22): what it booked in office, from the "Earlier curators, still owed" list. */
async function stageK() {
  step = "the replaced curator's claim";
  const owed = async () => {
    const r = (f: string) => vaultRead<bigint>(CVQ.vault, f, [addr("curator")]);
    return [await r("curatorFees0"), await r("curatorFees1")] as const;
  };
  const before = await owed();
  const cur = await wallet("curator");
  await go(cur, "/govern", { vault: CVQ.vault, role: "holder" });
  // the list is read after the page connects: wait for it rather than look once
  const listed = await cur.page.getByText("Earlier curators, still owed").waitFor({ timeout: 60_000 }).then(() => true, () => false);
  if (before[0] === 0n && before[1] === 0n) return result(!listed, `owed nothing on chain; list shown: ${listed}`);
  if (!listed) return result(false, `owed ${before[0]} / ${before[1]} on chain, but no "Earlier curators, still owed" list`);
  await press(cur, cur.page.getByRole("button", { name: "Claim", exact: true }), { sends: [1, 1], fns: ["claimCuratorFees"] });
  const after = await owed();
  await check(after[0] === 0n && after[1] === 0n, `owed ${before[0]} / ${before[1]} → ${after[0]} / ${after[1]}`);
}

async function stageF2() {
  await acceptAfterTimelock("curator", "the curator key back");
}

async function stageH() {
  const dep = await wallet("deployer");
  await go(dep, "/provide", { vault: CVQ.vault, role: "issuer" });
  step = "withdraw 1% of the vested principal";
  const before = await vaultRead<bigint>(CVQ.vault, "principalShares");
  await slide(dep.page, "Withdraw of what has vested", 1);
  await dep.page.waitForTimeout(3000);
  await press(dep, dep.page.getByRole("button", { name: "Withdraw principal" }), { sends: [1, 1], fns: ["withdrawPrincipal"] });
  const after = await vaultRead<bigint>(CVQ.vault, "principalShares");
  await check(after < before, `principal shares ${before} → ${after}`);
}

/**
 * Restore (#9), set up the way the app's own crash finder sets it up (chain/crashsim.ts, the Keep page's "Simulate a
 * crash"), on AUDT only: the guard passing first, a reserve deeper than one band if the layout has none, then the
 * shallowest sell-off whose hold strands support while a restore still settles. The setup is sent by script; the
 * restore is pressed on the Keep page by the keeper's wallet.
 */
async function stageR() {
  if (!state.audt) return result(false, "no AUDT launch in the run state: run stage A first");
  const a = state.audt;
  // the wallet that launched AUDT: its curator (for a deeper reserve) and the holder of its tokens (for the sale)
  const by: Label = a.by ?? "deployer";
  if (by !== "deployer") await topUp(by, parseEther("0.02"), parseEther("0.025"));
  for (const x of [a.vault, a.token, a.auction]) allow.add(x.toLowerCase());
  const record = [{ vault: a.vault, token: a.token, symbol: "AUDT", auction: a.auction, createdAtBlock: Number(a.registeredAt), adopted: true, spans: [] }];
  const net = ((await (await fetch(`${URL_BASE}/api/chain?net=base-sepolia`, { cache: "no-store" })).json()) as { network: Network }).network;
  const ctx = createChainCtx(net);
  const send = async (label: string, to: Address, data: Hex, value = 0n) => {
    step = `script: ${label}`;
    const r = await guardedSend(by, { to, data, value: toHex(value) });
    if (!r.result) throw new Error(`${label}: ${r.error?.message}`);
    const rc = await pub.waitForTransactionReceipt({ hash: r.result, timeout: 240_000 });
    const s = state.sends.find((x) => x.hash === r.result);
    if (s) Object.assign(s, { status: rc.status, block: rc.blockNumber.toString() });
    save();
    if (rc.status !== "success") throw new Error(`${label} reverted: ${r.result}`);
  };
  const waitGuard = async (why: string) => {
    for (const until = Date.now() + 45 * 60_000; Date.now() < until; ) {
      const v = await readVaultView(ctx, a.vault);
      if (v.guard.ok) return v;
      console.log(`  ${why}: spot ${v.spotTick}, average ${v.twap}, gap ${v.guard.diff} (guard ${v.guard.limit})`);
      await new Promise((r) => setTimeout(r, 30_000));
    }
    throw new Error(`the guard still holds after 45 minutes (${why})`);
  };
  let v = await readVaultView(ctx, a.vault);
  if (v.support.have < v.support.need) {
    // Support already gone with no quote left to restore it (a crash sold it all): buy back through the vault's ranges to
    // the launch's price, so they hold quote again for the crash below to strand.
    step = "the vault's quote bought back";
    const info = (await pub.readContract({ address: manifest.hook as Address, abi: abis.covenantHookAbi, functionName: "poolInfo", args: [v.poolId] })) as readonly [boolean, number, number];
    const target = toPrice(v.quoteIs0, info[1]);
    for (let i = 0; i < 4 && v.spotTick < target - 1; i++) {
      const probe = swapCall(ctx, v, true, parseEther("0.019"), target);
      const sim = await pub.simulateContract({ account: addr(by), address: probe.address, abi: probe.abi, functionName: probe.functionName, args: probe.args, value: probe.value } as never);
      const paid = paidIn0(sim.result as bigint);
      const cost = paid >= parseEther("0.019") ? parseEther("0.019") : paid === 0n ? 1_000_000_000n : (paid * 1005n) / 1000n;
      const buy = swapCall(ctx, v, true, cost, target);
      await send(`buy back to the launch price for ${formatEther(cost)} ETH`, buy.address, encodeFunctionData({ abi: buy.abi, functionName: buy.functionName, args: buy.args } as never), buy.value);
      v = await readVaultView(ctx, a.vault);
    }
    result(true, `spot ${v.spotTick} (launch price ${target}), support ${v.support.have} (needs ${v.support.need})`);
  }
  step = "the price back within the guard";
  // A sale pushed spot far past the average (through empty ticks): buy back to the average in chunks under the per-send
  // cap, paying only what the simulation says each costs, so no spare ETH is left in the router.
  for (let i = 0; i < 4 && !v.guard.ok; i++) {
    // to the oracle's recorded tick: there it stops walking, and the average reaches it within one window
    const recorded = Number(await pub.readContract({ address: manifest.hook as Address, abi: abis.covenantHookAbi, functionName: "recordedTick", args: [v.poolId] }));
    const target = toPrice(v.quoteIs0, recorded);
    if (v.spotTick >= target - 1) break; // at or above it: only the average has to follow, and a buy only moves up
    const probe = swapCall(ctx, v, true, parseEther("0.019"), target);
    const sim = await pub.simulateContract({ account: addr(by), address: probe.address, abi: probe.abi, functionName: probe.functionName, args: probe.args, value: probe.value } as never);
    const paid = paidIn0(sim.result as bigint);
    // Through empty ticks the move costs nothing, yet it must still be sent: a token amount moves spot to the limit.
    const cost = paid >= parseEther("0.019") ? parseEther("0.019") : paid === 0n ? 1_000_000_000n : (paid * 1005n) / 1000n;
    const buy = swapCall(ctx, v, true, cost, target);
    await send(`buy back toward the average for ${formatEther(cost)} ETH`, buy.address, encodeFunctionData({ abi: buy.abi, functionName: buy.functionName, args: buy.args } as never), buy.value);
    v = await readVaultView(ctx, a.vault);
  }
  if (!v.guard.ok) v = await waitGuard("waiting for the average");
  await check(v.guard.ok, `spot ${v.spotTick}, average ${v.twap}, support ${v.support.have} (needs ${v.support.need})`);
  step = "a sell-off that strands support while a restore settles";
  let crash = await findCrash(ctx, v, addr(by), addr("keeper"));
  if (!crash) {
    // Every bid within one band of the price: give the reserve the depth restore exists for, as the curator would.
    const curator = await vaultRead<Address>(a.vault, "curator");
    if (!same(curator, addr(by))) return result(false, `the reserve needs a reshape, but AUDT's curator is ${curator}, not the ${by} key that launched it`);
    const d = deepenReserve(v);
    await send("the curator spreads half the reserve four bands deep", a.vault, encodeFunctionData({ abi: abis.covenantVaultAbi, functionName: "reshape", args: [d.cuts, d.legs, NEVER] } as never));
    v = await waitGuard("after the deeper reserve");
    crash = await findCrash(ctx, v, addr(by), addr("keeper"));
  }
  if (!crash) return result(false, "the crash finder found no sell-off that strands support with a restore that settles");
  result(true, `depth ${crash.depth} ticks: sells ${formatEther(crash.sold)} AUDT; support then ${crash.after.support.have} (needs ${crash.after.support.need}); restore → ${crash.restore?.supportAfter}`);
  const budget = (await pub.readContract({ address: a.token, abi: abis.testTokenAbi, functionName: "balanceOf", args: [addr(by)] })) as bigint;
  const sale = swapCall(ctx, v, false, budget, v.spotTick - crash.depth);
  const allowance = (await pub.readContract({ address: a.token, abi: abis.testTokenAbi, functionName: "allowance", args: [addr(by), sale.address] })) as bigint;
  if (allowance < budget) await send("approve the router for the sale", a.token, encodeFunctionData({ abi: abis.testTokenAbi, functionName: "approve", args: [sale.address, maxUint256] }));
  await send(`sell AUDT down ${crash.depth} ticks`, sale.address, encodeFunctionData({ abi: sale.abi, functionName: sale.functionName, args: sale.args } as never), sale.value);
  step = "restore from the Keep page once the crash has held";
  const kp = await wallet("keeper");
  await topUp("keeper");
  await go(kp, "/keep", { vault: a.vault, role: "keeper", launches: record });
  const restore = kp.page.getByRole("button", { name: "Call restore" });
  for (const until = Date.now() + 30 * 60_000; Date.now() < until; ) {
    if ((await restore.count()) && (await restore.isEnabled())) break;
    const label = await kp.page.locator("main button").filter({ hasText: /restore|Restore|guard|Checking/ }).first().innerText().catch(() => "?");
    console.log(`  waiting: "${label}"`);
    await kp.page.waitForTimeout(30_000);
  }
  const bal0 = await pub.getBalance({ address: addr("keeper") });
  const pool0 = await vaultRead<bigint>(a.vault, "bountyPool");
  await press(kp, restore, { sends: [1, 1], fns: ["restore"] });
  const [sup2, need2] = await vaultRead<readonly [bigint, bigint]>(a.vault, "support");
  const pool1 = await vaultRead<bigint>(a.vault, "bountyPool");
  const bal1 = await pub.getBalance({ address: addr("keeper") });
  await check(sup2 >= need2 && pool1 < pool0, `support after restore ${sup2} bps (needs ${need2}); bounty pool ${formatEther(pool0)} → ${formatEther(pool1)}; keeper ${formatEther(bal0)} → ${formatEther(bal1)} ETH`);
}

async function stageG() {
  const dep = await wallet("deployer");
  await go(dep, "/govern", { vault: CVQ.vault, role: "issuer" });
  step = "transfer the issuer role to the issuer key";
  // the panel draws once the vault's numbers have loaded: wait for it before deciding the control is missing
  await dep.page.getByText("The issuer role moves in two steps").waitFor({ timeout: 120_000 });
  const input = dep.page.getByLabel("Issuer to transfer to");
  if (!(await input.waitFor({ timeout: 15_000 }).then(() => true, () => false))) return result(false, "no issuer-transfer control on a public chain (gap 1)");
  await input.fill(addr("issuer"));
  await press(dep, dep.page.getByRole("button", { name: /^Transfer the issuer role to 0x/ }), { sends: [1, 1], fns: ["transferIssuer"] });
  await check(same(await vaultRead<Address>(CVQ.vault, "pendingIssuer"), addr("issuer")), "pending issuer is the issuer key");
  step = "the issuer key accepts";
  const iss = await wallet("issuer");
  await topUp("issuer");
  await go(iss, "/govern", { vault: CVQ.vault, role: "issuer" });
  await press(iss, iss.page.getByRole("button", { name: "Accept as the pending issuer" }), { sends: [1, 1], fns: ["acceptIssuer"] });
  await check(same(await vaultRead<Address>(CVQ.vault, "issuer"), addr("issuer")), "issuer is the issuer key");
  step = "transfer it back";
  await go(iss, "/govern", { vault: CVQ.vault, role: "issuer" });
  await iss.page.getByLabel("Issuer to transfer to").waitFor({ timeout: 120_000 });
  await iss.page.getByLabel("Issuer to transfer to").fill(addr("deployer"));
  await press(iss, iss.page.getByRole("button", { name: /^Transfer the issuer role to 0x/ }), { sends: [1, 1], fns: ["transferIssuer"] });
  step = "the deployer accepts";
  await go(dep, "/govern", { vault: CVQ.vault, role: "issuer" });
  await press(dep, dep.page.getByRole("button", { name: "Accept as the pending issuer" }), { sends: [1, 1], fns: ["acceptIssuer"] });
  await check(same(await vaultRead<Address>(CVQ.vault, "issuer"), addr("deployer")), "issuer is the deployer again");
}

/** The picker keeps a launch adopted from the Launch page: open Launch once, then a fresh load lists it (gap 2). */
async function stageP() {
  if (!state.audt) return result(false, "no AUDT launch in the run state: run stage A first");
  const who = state.audt.by ?? (LAUNCHER as Label);
  const w = await wallet(who);
  step = "the Launch page remembers its adopted launch";
  await go(w, "/launch");
  await w.page.waitForTimeout(10_000);
  await go(w, "/vault");
  const picker = w.page.getByRole("combobox").filter({ hasText: "AUDT" });
  const shown = await picker.first().waitFor({ timeout: 60_000 }).then(() => true, () => false);
  const listed = (await w.page.evaluate(() => localStorage.getItem("covenant.launches.base-sepolia") ?? "")).toLowerCase();
  await check(shown && listed.includes(state.audt.vault.toLowerCase()), `remembered: ${listed.includes(state.audt.vault.toLowerCase())}; picker lists AUDT: ${shown}`);
}

/** "Yours" lists an action's every transaction: a Sell 1 that needs its approval first is two lines. */
async function stageY() {
  const w = await wallet("lp");
  await go(w, "/vault", { vault: CVQ.vault, role: "holder" });
  step = "Sell 1, with its approval";
  const r = await press(w, w.page.getByRole("button", { name: "Sell 1" }), { sends: [1, 2], fns: ["swap"] });
  if (!r) return;
  step = "both of its transactions in \"Yours\"";
  await go(w, "/ledger");
  await w.page.waitForTimeout(6000);
  const text = await w.page.locator("main").innerText();
  const missing = r.sends.filter((x) => !text.includes(`${x.hash.slice(0, 8)}…${x.hash.slice(-4)}`));
  await check(missing.length === 0, `${r.sends.length - missing.length}/${r.sends.length} listed (${r.sends.map((x) => x.fn).join(" + ")})`);
}

async function stageJ() {
  for (const who of LABELS) {
    const mine = state.sends.filter((s) => s.wallet === who && !s.step.startsWith("top up") && !s.step.startsWith("script:"));
    if (!mine.length) continue;
    const w = await wallet(who);
    step = `/ledger "Yours" for ${who}`;
    await go(w, "/ledger");
    await w.page.waitForTimeout(6000);
    const text = await w.page.locator("main").innerText();
    const shortForm = (h: string) => `${h.slice(0, 8)}…${h.slice(-4)}`;
    const missing = mine.filter((s) => !text.includes(shortForm(s.hash)));
    await check(missing.length === 0, `${mine.length - missing.length}/${mine.length} of ${who}'s sends listed${missing.length ? `; missing ${missing.map((s) => s.hash.slice(0, 10)).join(", ")}` : ""}`);
  }
}

const RUN: Record<string, () => Promise<unknown>> = { P: stageP, Y: stageY, R: stageR, K: stageK, T: stageT, A: stageA, B: stageB, C: stageC, D: stageD, E: stageE, F1: stageF1, F2: stageF2, G: stageG, H: stageH, J: stageJ };

async function main() {
  const net = await pub.getChainId();
  if (net !== CHAIN_ID) throw new Error(`RPC is chain ${net}, not Base Sepolia`);
  console.log(`audit:writes on ${URL_BASE} (${SEND ? "SENDING" : "dry run: nothing is sent"}), stages ${STAGES.join(",")}`);
  for (const l of LABELS) console.log(`  ${l.padEnd(8)} ${addr(l)} ${formatEther(await pub.getBalance({ address: addr(l) })).slice(0, 8)} ETH`);
  for (const s of STAGES) {
    stage = s;
    step = "";
    if (!RUN[s]) throw new Error(`no stage ${s}`);
    try {
      await RUN[s]();
    } catch (e) {
      result(false, `stage stopped: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  for (const w of Object.values(open)) await w!.ctx.close();
  const run = state.results;
  const md = [
    "| Stage | Step | Result | Note |",
    "|---|---|---|---|",
    ...run.map((r) => `| ${r.stage} | ${r.step} | ${r.ok ? "pass" : "FAIL"} | ${r.note.replace(/\|/g, "/")} |`),
    "",
    "| Stage | Step | Wallet | Function | ETH | Tx | Status |",
    "|---|---|---|---|---|---|---|",
    ...state.sends.map((s) => `| ${s.stage} | ${s.step} | ${s.wallet} | ${s.fn} | ${s.value} | ${s.hash} | ${s.status ?? "?"} |`),
  ].join("\n");
  writeFileSync(join(OUT, "report.md"), md);
  const toppedUp = state.sends.filter((s) => s.step.startsWith("top up")).reduce((t, s) => t + parseEther(s.value), 0n);
  console.log(
    `\nthis run: ${runSends} sends (${runTopUps} of them top-ups), ${formatEther(runSpent)} ETH in values, ${formatEther(runToppedUp)} ETH of top-ups;` +
      ` all runs: ${state.sends.length} sends, ${formatEther(BigInt(state.spentWei))} ETH in values, ${formatEther(toppedUp)} ETH of top-ups`,
  );
  console.log(`report: ${join(OUT, "report.md")}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
