import type { VaultView } from "@/chain/view";
import { fact } from "@/lib/fact";
import { axisPrice } from "@/lib/format";
import { describeRange } from "@/lib/ranges";

/**
 * A range's price bounds as `describeRange` labels them, each marked for `npm run audit:ui` (lib/fact.ts) with the price
 * it shows: the audit works the bounds out from the vault's own `rangeAt(i)`.
 */
export function RangePrices({ v, i }: { v: VaultView; i: number }) {
  const d = describeRange(v, i);
  if (d.full) return <>{d.label}</>;
  return (
    <>
      <span {...fact(`vault.range:${i}.priceLower`, d.lower, v.block)}>{axisPrice(d.lower)}</span> –{" "}
      <span {...fact(`vault.range:${i}.priceUpper`, d.upper, v.block)}>{axisPrice(d.upper)}</span>
    </>
  );
}
