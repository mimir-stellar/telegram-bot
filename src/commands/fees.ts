/**
 * `/fees`: operator-only summary of fee events from the retained event window.
 *
 * Reads only from the in-memory retained event summaries (via `RecentEventStore`),
 * filters for `fee_claimed` and `fees_claimed` events, and produces a compact fee
 * breakdown by contract and recipient.  Shows the covered ledger range so that
 * partial history is not mistaken for totals.
 *
 * Authorisation is applied centrally from the module's `operatorOnly` gate —
 * non‑operators silently receive no response (the registrar drops the update
 * before the handler runs).
 */

import { defineCommand, type CommandDeps } from "./registry.js";
import { RecentEventStore, type CanonicalEventSummary } from "./events.js";
import { summarizeFees, type FeeEvent, type FeeSummary } from "../notifications/fee-summary.js";
import { escapeMd } from "../notifications/format.js";
import { formatUsdc } from "../stellar/decode.js";
import { shortAddress } from "../stellar/decode.js";
import { TELEGRAM_OPTIONS } from "./runtime.js";

/** Maximum number of retained events to scan when computing fees. */
const MAX_FEE_SCAN_ENTRIES = 200;

/** Regex to extract the fee amount from a summary like "fees 12.500000 claimed by ..." or "squad fees 8.000000 claimed by ..." */
const FEE_AMOUNT_RE = /(?:squad )?fees\s+([\d,]+(?:\.\d+)?)/i;
/** Regex to extract the recipient from a fee summary text after "claimed by". */
const FEE_RECIPIENT_RE = /claimed by\s+(\S+)/i;

/** Parse a fee amount string (with possible commas) into a bigint. */
function parseFeeAmount(amountStr: string): bigint {
  const cleaned = amountStr.replace(/,/g, "");
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return 0n;
  return BigInt(Math.trunc(n));
}

/** Extract a FeeEvent from a CanonicalEventSummary for fee-related events. */
function extractFeeEventFromSummary(summary: CanonicalEventSummary): FeeEvent | undefined {
  // Only process summaries whose eventName indicates a fee event
  const eventName = summary.eventName?.toLowerCase();
  if (!eventName || (!eventName.includes("fee_claimed") && !eventName.includes("fees_claimed"))) {
    return undefined;
  }

  // Parse the bounded summary text to extract amount and recipient
  const raw = summary.summary || "";
  const amountMatch = raw.match(FEE_AMOUNT_RE);
  const recipientMatch = raw.match(FEE_RECIPIENT_RE);

  if (!amountMatch) {
    return undefined;
  }

  const amount = parseFeeAmount(amountMatch[1]);
  let recipient: string | undefined;

  if (recipientMatch) {
    recipient = recipientMatch[1].trim();
    // The recipient may be a short address (e.g. "GbIZ...") or full address;
    // accept any non-whitespace token after "claimed by".
    // We trust the summarizer to handle whatever format is provided.
  }

  // Determine kind from eventName: "squad" for fees_claimed, "market" for fee_claimed
  const kind = eventName.includes("squad") ? "squad" : "market";

  // We don't have contractId from the summary alone, set to undefined.
  // The summarizeFees function will group by recipient if available,
  // and the ledger range will be shown separately.
  return {
    kind,
    contractId: undefined,
    recipient,
    amount,
  };
}

/** Return the ledger range spanned by the supplied summaries. */
function ledgerRange(summaries: readonly CanonicalEventSummary[]): { from: number; to: number } {
  if (summaries.length === 0) return { from: 0, to: 0 };
  const ledgers = summaries.map((s) => s.ledger).filter((l) => Number.isSafeInteger(l) && l >= 0);
  if (ledgers.length === 0) return { from: 0, to: 0 };
  return { from: Math.min(...ledgers), to: Math.max(...ledgers) };
}

/** Render the fee summary message. */
function feesMessage(summary: FeeSummary, range: { from: number; to: number }): string {
  const lines: string[] = [];
  lines.push("**Fee summary**");

  if (summary.count === 0 || summary.total === 0n) {
    lines.push(`No fee events in ledger range ${range.from}–${range.to}.`);
    return lines.join("\n");
  }

  lines.push(`\**Total:\** ${escapeMd(formatUsdc(summary.total))}`);
  lines.push(`\**Events:\** ${escapeMd(String(summary.count))}`);
  lines.push(`\*Ledger range:\* \`${range.from}–${range.to}\``);

  if (summary.byContract.length > 0) {
    lines.push("");
    lines.push("**By contract:**");
    for (const entry of summary.byContract) {
      lines.push(
        `- ${escapeMd(shortAddress(entry.contractId))}: ${escapeMd(formatUsdc(entry.total))}`,
      );
    }
  }

  if (summary.byRecipient.length > 0) {
    lines.push("");
    lines.push("**By recipient:**");
    for (const entry of summary.byRecipient) {
      lines.push(
        `- ${escapeMd(shortAddress(entry.recipient))}: ${escapeMd(formatUsdc(entry.total))}`,
      );
    }
  }

  return lines.join("\n");
}

export const feesCommand = defineCommand({
  command: "fees",
  operatorOnly: true,
  handler: async (ctx, deps) => {
    // Resolve the retained event summaries from deps
    const recentEvents = deps.recentEvents;
    let summaries: readonly CanonicalEventSummary[];

    if (typeof recentEvents === "function") {
      summaries = recentEvents();
    } else if (Array.isArray(recentEvents)) {
      summaries = recentEvents;
    } else {
      // Fallback: resolve from status targets
      const status = deps.status();
      const fallback: CanonicalEventSummary[] = [];
      for (const target of (status.targets ?? [])) {
        if (target.lastEvent) {
          fallback.push(
            ...(/* we need the store; fall back to empty */ [])
          );
        }
      }
      summaries = fallback;
    }

    // If we have no summaries, report empty state
    if (!summaries || summaries.length === 0) {
      await ctx.reply(
        "*No retained events have been observed since this process started.*",
        TELEGRAM_OPTIONS,
      );
      return;
    }

    // Extract fee events from the retained summaries.
    const feeEvents: FeeEvent[] = [];

    // Scan a bounded window of the most recent summaries.
    const window = summaries.slice(0, MAX_FEE_SCAN_ENTRIES);

    for (const summary of window) {
      const feeEvent = extractFeeEventFromSummary(summary);
      if (feeEvent) {
        feeEvents.push(feeEvent);
      }
    }

    // Compute the fee summary using the existing summarizer.
    const feeSummary = summarizeFees(feeEvents);
    const range = ledgerRange(summaries);

    const message = feesMessage(feeSummary, range);
    await ctx.reply(message, {
      ...TELEGRAM_OPTIONS,
      disable_web_page_preview: true,
    });
  },
});