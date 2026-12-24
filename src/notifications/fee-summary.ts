import type { MarketPayload, SquadFeesClaimedPayload } from "../stellar/decode.js";
import { formatUsdc, shortAddress } from "../stellar/decode.js";
import { escapeMd } from "./format.js";
import type { FeeSummaryTemplates } from "../i18n.js";
import { FEE_SUMMARY } from "../i18n.js";

export interface FeeEvent {
  contractId?: string;
  recipient?: string;
  amount: bigint;
  kind: "market" | "squad";
}

export interface FeeSummary {
  total: bigint;
  byContract: Array<{ contractId: string; total: bigint }>;
  byRecipient: Array<{ recipient: string; total: bigint }>;
  count: number;
  /** Number of fee events skipped because their amount was malformed, fractional, or unsafe. */
  skippedMalformed: number;
}

export type FeeEventInput =
  | { kind: "market"; payload: MarketPayload }
  | { kind: "squad"; payload: SquadFeesClaimedPayload }
  | FeeEvent;

/**
 * Parse a fee amount into an exact atomic `bigint`.
 *
 * Accepts `bigint`, safe integer `number` values (`Number.isSafeInteger`), and
 * base-10 integer strings (with optional leading `-`). Rejects fractional
 * values, decimal or scientific-notation strings, unsafe numbers, non-finite
 * numbers, empty/non-numeric strings, and nullish values by returning `null`
 * instead of truncating.
 */
function toBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) return null;
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    return BigInt(trimmed);
  }
  return null;
}

interface NormalizedFeeEvent {
  contractId?: string;
  recipient?: string;
  amount: bigint | null;
  kind: "market" | "squad";
}

function normalizeEvent(event: FeeEventInput): NormalizedFeeEvent {
  if ("payload" in event) {
    const payload = event.payload as any;
    const contractId =
      typeof payload.contractId === "string"
        ? payload.contractId
        : typeof payload.contractIds === "string"
          ? payload.contractIds
          : undefined;
    const recipient =
      typeof payload.recipient === "string"
        ? payload.recipient
        : typeof payload.to === "string"
          ? payload.to
          : undefined;
    const amount = payload.amount ?? payload.fees ?? payload.total ?? 0n;
    return {
      kind: event.kind,
      contractId,
      recipient,
      amount: toBigInt(amount),
    };
  }
  return {
    kind: event.kind,
    contractId: event.contractId,
    recipient: event.recipient,
    amount: toBigInt(event.amount),
  };
}

/**
 * Summarize fee events into totals by contract and recipient.
 *
 * Events with malformed, fractional, or unsafe amounts are excluded from
 * `total`, `count`, `byContract`, and `byRecipient`, and counted separately
 * in `skippedMalformed`.
 */
export function summarizeFees(events: FeeEventInput[]): FeeSummary {
  const byContractMap = new Map<string, bigint>();
  const byRecipientMap = new Map<string, bigint>();
  let total = 0n;
  let count = 0;
  let skippedMalformed = 0;

  for (const raw of events) {
    const event = normalizeEvent(raw);
    if (event.amount === null) {
      skippedMalformed += 1;
      continue;
    }
    const amount = event.amount;
    total += amount;
    count += 1;

    if (event.contractId) {
      byContractMap.set(
        event.contractId,
        (byContractMap.get(event.contractId) ?? 0n) + amount,
      );
    }
    if (event.recipient) {
      byRecipientMap.set(
        event.recipient,
        (byRecipientMap.get(event.recipient) ?? 0n) + amount,
      );
    }
  }

  const byContract = Array.from(byContractMap.entries())
    .map(([contractId, total]) => ({ contractId, total }))
    .sort((a, b) => (a.contractId < b.contractId ? -1 : a.contractId > b.contractId ? 1 : 0));

  const byRecipient = Array.from(byRecipientMap.entries())
    .map(([recipient, total]) => ({ recipient, total }))
    .sort((a, b) => (a.recipient < b.recipient ? -1 : a.recipient > b.recipient ? 1 : 0));

  return { total, byContract, byRecipient, count, skippedMalformed };
}

export function feeSummaryMessage(summary: FeeSummary, t: FeeSummaryTemplates = FEE_SUMMARY): string {
  const lines: string[] = [];
  lines.push(`*${escapeMd(t.heading)}*`);

  const skippedMalformed = summary.skippedMalformed ?? 0;

  if (summary.count === 0 || summary.total === 0n) {
    lines.push(escapeMd(t.noFees));
    if (skippedMalformed > 0) {
      lines.push(`*${escapeMd("Skipped malformed amounts")}:* ${escapeMd(String(skippedMalformed))}`);
    }
    return lines.join("\n");
  }

  lines.push(`*${escapeMd(t.totalLabel)}:* ${escapeMd(formatUsdc(summary.total))}`);
  lines.push(`*${escapeMd(t.eventsLabel)}:* ${escapeMd(String(summary.count))}`);
  if (skippedMalformed > 0) {
    lines.push(`*${escapeMd("Skipped malformed amounts")}:* ${escapeMd(String(skippedMalformed))}`);
  }

  if (summary.byContract.length > 0) {
    lines.push("");
    lines.push(`*${escapeMd(t.byContractHeading)}:*`);
    for (const entry of summary.byContract) {
      lines.push(
        `\\- ${escapeMd(shortAddress(entry.contractId))}: ${escapeMd(formatUsdc(entry.total))}`,
      );
    }
  }

  if (summary.byRecipient.length > 0) {
    lines.push("");
    lines.push(`*${escapeMd(t.byRecipientHeading)}:*`);
    for (const entry of summary.byRecipient) {
      lines.push(
        `\\- ${escapeMd(shortAddress(entry.recipient))}: ${escapeMd(formatUsdc(entry.total))}`,
      );
    }
  }

  return lines.join("\n");
}
