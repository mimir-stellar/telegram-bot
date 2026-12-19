/**
 * Settlement accounting and proportion formatting for settled markets.
 *
 * Computes each split bucket's share of the market's gross funds (challengers,
 * protocol fees, unallocated dust) using bigint fixed-point arithmetic with
 * two decimal places.
 */

import { formatUsdc } from "../stellar/decode.js";

export interface SettlementPayload {
  totalPaid?: bigint | number | string;
  totalFees?: bigint | number | string;
  owedToChallengers?: bigint | number | string;
  dust?: bigint | number | string;
  [key: string]: unknown;
}

export interface SettlementItem {
  label: string;
  amount: bigint;
  formattedAmount: string;
  percent: string;
}

function toBigInt(val: unknown): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isInteger(val)) return BigInt(val);
  if (typeof val === "string" && /^-?\d+$/.test(val.trim())) return BigInt(val.trim());
  return 0n;
}

/**
 * Format integer basis points (hundredths of a percent, e.g. 8889n -> "88.89%").
 */
function formatBasisPoints(basis: bigint): string {
  const whole = basis / 100n;
  const frac = (basis % 100n).toString().padStart(2, "0");
  return `${whole}.${frac}%`;
}

/**
 * Compute the percentage of `amount` relative to `gross` using bigint fixed-point
 * arithmetic (two decimals), rounding half-up.
 *
 * Examples:
 * - 160M / 180M -> "88.89%"
 * - 20M / 180M  -> "11.11%"
 * - 0 / 180M    -> "0.00%"
 * - 0 / 0       -> "0.00%" (zero totals render safely without division errors)
 */
export function formatPercentage(amount: bigint, gross: bigint): string {
  if (gross <= 0n || amount <= 0n) {
    return "0.00%";
  }
  // BigInt fixed-point arithmetic with 2 decimal places (hundredths of a percent, scale 10,000):
  const basis = (amount * 10_000n + gross / 2n) / gross;
  return formatBasisPoints(basis);
}

/**
 * Apportion 10,000 basis points (100.00%) across buckets whose non-negative
 * amounts sum to `gross` using exact BigInt largest-remainder (Hamilton)
 * rounding. Guarantees that displayed percentages sum to 100.00% whenever
 * `gross > 0n` while zero-amount buckets always format as "0.00%".
 */
function apportionPercentages(amounts: readonly bigint[], gross: bigint): string[] {
  if (gross <= 0n) {
    return amounts.map(() => "0.00%");
  }

  const entries = amounts.map((raw, index) => {
    const amount = raw > 0n ? raw : 0n;
    const scaled = amount * 10_000n;
    return {
      index,
      amount,
      basis: scaled / gross,
      rem: scaled % gross,
    };
  });

  let sumBasis = 0n;
  for (const entry of entries) {
    sumBasis += entry.basis;
  }

  let leftover = Number(10_000n - sumBasis);
  if (leftover > 0) {
    const ranked = [...entries]
      .filter((e) => e.rem > 0n)
      .sort((a, b) => {
        if (b.rem !== a.rem) return b.rem > a.rem ? 1 : -1;
        if (b.amount !== a.amount) return b.amount > a.amount ? 1 : -1;
        return a.index - b.index;
      });
    for (let i = 0; i < leftover && i < ranked.length; i += 1) {
      ranked[i]!.basis += 1n;
    }
  }

  return entries.map((entry) => formatBasisPoints(entry.basis));
}

/**
 * Calculate the gross total and per-bucket proportions for a settled market.
 *
 * When `totalPaid` exceeds `owedToChallengers + totalFees + dust`, an explicit
 * `"Unattributed remainder"` bucket is appended so the breakdown and displayed
 * percentages account for the full gross payout.
 */
export function settlementBreakdown(payload: SettlementPayload): SettlementItem[] {
  const owed = toBigInt(payload.owedToChallengers);
  const fees = toBigInt(payload.totalFees);
  const dust = toBigInt(payload.dust);
  const nonNeg = (v: bigint): bigint => (v > 0n ? v : 0n);
  const partsSum = nonNeg(owed) + nonNeg(fees) + nonNeg(dust);
  const paid = payload.totalPaid !== undefined ? nonNeg(toBigInt(payload.totalPaid)) : 0n;
  const gross = paid > partsSum ? paid : partsSum;
  const remainder = paid > partsSum ? paid - partsSum : 0n;

  const buckets: Array<{ label: string; amount: bigint }> = [
    { label: "Owed to challengers", amount: owed },
    { label: "Total fees", amount: fees },
    { label: "Dust", amount: dust },
  ];

  if (remainder > 0n) {
    buckets.push({ label: "Unattributed remainder", amount: remainder });
  }

  const percents = apportionPercentages(
    buckets.map((b) => b.amount),
    gross,
  );

  return buckets.map((bucket, idx) => ({
    label: bucket.label,
    amount: bucket.amount,
    formattedAmount: `${formatUsdc(bucket.amount)} USDC`,
    percent: percents[idx]!,
  }));
}

/**
 * Return formatted lines showing labelled amounts and percentage of the gross.
 *
 * Example:
 * [
 *   "Owed to challengers: 16.0000000 USDC (88.89%)",
 *   "Total fees: 2.0000000 USDC (11.11%)",
 *   "Dust: 0.0000000 USDC (0.00%)"
 * ]
 */
export function settlementLines(payload: SettlementPayload): string[] {
  return settlementBreakdown(payload).map(
    (item) => `${item.label}: ${item.formattedAmount} (${item.percent})`,
  );
}
