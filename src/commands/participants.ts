/**
 * `/participants`: unique participant counts over the retained event window.
 *
 * Feeds the retained decoded events (the same bounded in-memory window as
 * `/events`, `/claim` and `/closing`) through {@link participantSummary} and
 * renders unique creators, challengers, depositors and claimers. The reply
 * only ever contains counts and the window covered: addresses are never
 * printed, not even shortened. Read-only, no filesystem access.
 */

import type { StellarConfig } from "../config.js";
import { networkLabel } from "../config.js";
import { escapeMd } from "../notifications/format.js";
import type { DecodedEvent } from "../stellar/decode.js";
import {
  participantSummary,
  type ParticipantSummary,
  type StellarEvent,
} from "../stellar/participants.js";
import { defineCommand, type CommandDeps } from "./registry.js";
import { TELEGRAM_OPTIONS } from "./runtime.js";

/** Time and ledger span covered by the retained participant events. */
export interface ParticipantsWindow {
  /** Number of retained participant events. */
  readonly events: number;
  /** Oldest / newest event close time (epoch seconds), when known. */
  readonly oldestAt?: number;
  readonly newestAt?: number;
  /** Lowest / highest ledger, when known. */
  readonly fromLedger?: number;
  readonly toLedger?: number;
}

/** Adapt a decoded event to the participant summary helper's event shape. */
export function toParticipantEvent(event: DecodedEvent): StellarEvent {
  const payload = event.payload as unknown as Record<string, unknown>;
  return { name: event.payload.name, payload };
}

/** Resolve retained participant-bearing events from `CommandDeps`. */
export function resolveParticipantEvents(
  deps: Pick<CommandDeps, "recentParticipantEvents">,
): readonly DecodedEvent[] {
  return deps.recentParticipantEvents?.() ?? [];
}

/** Compute the time and ledger window spanned by the retained events. */
export function participantsWindow(events: readonly DecodedEvent[]): ParticipantsWindow {
  let oldestAt: number | undefined;
  let newestAt: number | undefined;
  let fromLedger: number | undefined;
  let toLedger: number | undefined;
  for (const event of events) {
    if (typeof event.at === "number" && Number.isFinite(event.at) && event.at > 0) {
      if (oldestAt === undefined || event.at < oldestAt) oldestAt = event.at;
      if (newestAt === undefined || event.at > newestAt) newestAt = event.at;
    }
    if (Number.isSafeInteger(event.ledger) && event.ledger >= 0) {
      if (fromLedger === undefined || event.ledger < fromLedger) fromLedger = event.ledger;
      if (toLedger === undefined || event.ledger > toLedger) toLedger = event.ledger;
    }
  }
  return {
    events: events.length,
    ...(oldestAt !== undefined ? { oldestAt } : {}),
    ...(newestAt !== undefined ? { newestAt } : {}),
    ...(fromLedger !== undefined ? { fromLedger } : {}),
    ...(toLedger !== undefined ? { toLedger } : {}),
  };
}

function formatUtc(epochSeconds: number): string {
  return new Date(epochSeconds * 1000)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d{3}Z$/, " UTC");
}

/** Plain-text description of the window covered, e.g. for the reply footer. */
export function describeParticipantsWindow(window: ParticipantsWindow): string {
  const parts: string[] = [];
  if (window.oldestAt !== undefined && window.newestAt !== undefined) {
    parts.push(`${formatUtc(window.oldestAt)} – ${formatUtc(window.newestAt)}`);
  }
  if (window.fromLedger !== undefined && window.toLedger !== undefined) {
    parts.push(
      window.fromLedger === window.toLedger
        ? `ledger ${window.fromLedger}`
        : `ledgers ${window.fromLedger}–${window.toLedger}`,
    );
  }
  parts.push(`${window.events} event${window.events === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

/**
 * Render the `/participants` MarkdownV2 reply.
 *
 * Pure: only counts from {@link participantSummary} and the window from
 * {@link participantsWindow} reach the text, never an address.
 */
export function participantsCommandMessage(
  config: StellarConfig,
  events: readonly DecodedEvent[],
): string {
  const network = escapeMd(networkLabel(config));
  const footer =
    "_Unique addresses are counted, never shown\\. " +
    "The window is in memory only, so a restart clears it\\._";

  if (events.length === 0) {
    return [
      "*Participants*",
      "No creator, challenger, deposit or claim events in the retained window yet\\.",
      "",
      `_Stellar ${network}_`,
      footer,
    ].join("\n");
  }

  const summary: ParticipantSummary = participantSummary(events.map(toParticipantEvent));
  const window = participantsWindow(events);
  return [
    "*Participants*",
    `Creators: ${summary.creators}`,
    `Challengers: ${summary.challengers}`,
    `Depositors: ${summary.depositors}`,
    `Claimers: ${summary.claimers}`,
    `Unique overall: ${summary.total}`,
    "",
    `_Window: ${escapeMd(describeParticipantsWindow(window))}_`,
    `_Stellar ${network}_`,
    footer,
  ].join("\n");
}

export const participantsCommand = defineCommand({
  command: "participants",
  chatAllowlist: true,
  handler: async (ctx, deps) => {
    const events = resolveParticipantEvents(deps);
    await ctx.reply(participantsCommandMessage(deps.config, events), TELEGRAM_OPTIONS);
  },
});
