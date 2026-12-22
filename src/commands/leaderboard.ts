/**
 * `/leaderboard`: challenger payout leaderboard from retained settlement events.
 *
 * Builds a ranking from the retained event window using
 * {@link buildLeaderboard} and renders it with {@link leaderboardMessage}.
 * Caps output rows and states the window covered so the result fits one
 * Telegram message.
 */

import type { StellarConfig } from "../config.js";
import { networkLabel } from "../config.js";
import { buildLeaderboard, type LeaderboardRow } from "../stellar/leaderboard.js";
import { leaderboardMessage } from "../notifications/leaderboard.js";
import { escapeMd } from "../notifications/format.js";
import type { DecodedEvent } from "../stellar/decode.js";
import { defineCommand, type CommandDeps } from "./registry.js";
import { TELEGRAM_OPTIONS } from "./runtime.js";

/** Maximum number of rows shown in the leaderboard message. */
export const LEADERBOARD_MAX_ROWS = 10;

/** Default capacity for the retained challenger payout store. */
export const DEFAULT_MAX_RETAINED_PAYOUTS = 500;

/**
 * Bounded in-memory store of recent decoded `challenger_paid` events.
 *
 * Retains the full {@link DecodedEvent} so {@link buildLeaderboard} can
 * aggregate stake, net, and win counts. Newest events replace oldest when
 * capacity is reached.
 */
export class ChallengerPayoutStore {
  readonly maxEntries: number;
  private readonly entries: DecodedEvent[] = [];

  constructor(maxEntries: number = DEFAULT_MAX_RETAINED_PAYOUTS) {
    this.maxEntries = Number.isFinite(maxEntries)
      ? Math.max(0, Math.floor(maxEntries))
      : DEFAULT_MAX_RETAINED_PAYOUTS;
  }

  get size(): number {
    return this.entries.length;
  }

  /** Record decoded events, retaining only `challenger_paid` payloads. */
  record(events: readonly DecodedEvent[]): void {
    if (this.maxEntries === 0 || !events || events.length === 0) return;
    for (const event of events) {
      if (
        event &&
        typeof event === "object" &&
        event.payload &&
        event.payload.name === "challenger_paid"
      ) {
        if (this.entries.length >= this.maxEntries) {
          this.entries.shift();
        }
        this.entries.push(event);
      }
    }
  }

  /** Return all retained challenger_paid events. */
  list(): readonly DecodedEvent[] {
    return [...this.entries];
  }

  /** Time window covered by retained events (epoch seconds). */
  window(): { oldest: number; newest: number } | null {
    if (this.entries.length === 0) return null;
    let oldest = Infinity;
    let newest = -Infinity;
    for (const e of this.entries) {
      const t = typeof e.at === "number" && Number.isFinite(e.at) ? e.at : 0;
      if (t > 0 && t < oldest) oldest = t;
      if (t > newest) newest = t;
    }
    if (!Number.isFinite(oldest) || oldest <= 0) return null;
    return { oldest, newest };
  }

  clear(): void {
    this.entries.length = 0;
  }
}

/**
 * Resolve retained challenger payout events from `CommandDeps`.
 * Falls back to an empty array when the store is not wired up.
 */
export function resolvePayoutEvents(
  deps: Pick<CommandDeps, "challengerPayouts">,
): readonly DecodedEvent[] {
  if (deps.challengerPayouts !== undefined) {
    return typeof deps.challengerPayouts === "function"
      ? deps.challengerPayouts()
      : deps.challengerPayouts;
  }
  return [];
}

/** Format a human-readable UTC window string from epoch seconds. */
function formatWindow(oldest: number, newest: number): string {
  const fmtDate = (epoch: number): string => {
    const d = new Date(epoch * 1000);
    return d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  };
  return `${fmtDate(oldest)} – ${fmtDate(newest)}`;
}

/**
 * Render the full `/leaderboard` MarkdownV2 message.
 *
 * Includes the network label, the time window covered by retained events,
 * and the capped ranking.
 */
export function leaderboardCommandMessage(
  config: StellarConfig,
  events: readonly DecodedEvent[],
  maxRows: number = LEADERBOARD_MAX_ROWS,
): string {
  const network = escapeMd(networkLabel(config));
  const rows: LeaderboardRow[] = buildLeaderboard(events, { limit: maxRows });
  const base = leaderboardMessage(rows);

  const parts: string[] = [base];

  if (rows.length > 0) {
    const window = payoutWindow(events);
    if (window) {
      parts.push("");
      parts.push(`_Window: ${escapeMd(formatWindow(window.oldest, window.newest))}_`);
    }
    parts.push(`_Stellar ${network} · top ${rows.length} of ${countPayoutChallengers(events)} challengers_`);
  } else {
    parts.push(`\n_Stellar ${network}_`);
  }

  return parts.join("\n");
}

/** Compute the time window from a list of decoded events. */
function payoutWindow(
  events: readonly DecodedEvent[],
): { oldest: number; newest: number } | null {
  let oldest = Infinity;
  let newest = -Infinity;
  for (const e of events) {
    if (e.payload?.name !== "challenger_paid") continue;
    const t = typeof e.at === "number" && Number.isFinite(e.at) ? e.at : 0;
    if (t > 0 && t < oldest) oldest = t;
    if (t > newest) newest = t;
  }
  if (!Number.isFinite(oldest) || oldest <= 0) return null;
  return { oldest, newest };
}

/** Count distinct challengers from payout events. */
function countPayoutChallengers(events: readonly DecodedEvent[]): number {
  const seen = new Set<string>();
  for (const e of events) {
    const p = e.payload as any;
    if (p?.name === "challenger_paid" && typeof p.challenger === "string") {
      seen.add(p.challenger);
    }
  }
  return seen.size;
}

export const leaderboardCommand = defineCommand({
  command: "leaderboard",
  chatAllowlist: true,
  handler: async (ctx, deps) => {
    const events = resolvePayoutEvents(deps);
    const text = leaderboardCommandMessage(deps.config, events);
    await ctx.reply(text, TELEGRAM_OPTIONS);
  },
});
