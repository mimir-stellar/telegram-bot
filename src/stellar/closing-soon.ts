/**
 * Rank open squad markets by how soon their deadline arrives.
 *
 * Pure, time-injected: `nowSec` and `horizonSec` are parameters, never wall
 * clock. A market counts as "closing soon" when it has a `market_created`
 * event, no `resolved` event for the same `(contractId, marketId)` pair, a
 * deadline strictly in the future, and that deadline falls within
 * `horizonSec` seconds of `nowSec`. Results are sorted by deadline ascending
 * and include `contractId` on each row; duplicate `market_created` events for
 * the same `(contractId, marketId)` collapse to a single entry.
 */

import type { DecodedEvent } from "./decode.js";

export interface ClosingSoonMarket {
  /** Contract ID of the squad contract that emitted the market. */
  contractId: string;
  marketId: number;
  deadline: number;
  question: string;
  captain: string;
  feeBps: number;
}

function marketKey(contractId: string, marketId: number): string {
  return `${contractId}:${marketId}`;
}

export function closingSoon(
  events: readonly DecodedEvent[],
  nowSec: number,
  horizonSec: number,
): ClosingSoonMarket[] {
  const resolved = new Set<string>();
  for (const event of events) {
    if (event.source !== "squad") continue;
    if (event.payload.name === "resolved") {
      const contractId = typeof event.contractId === "string" ? event.contractId : "";
      resolved.add(marketKey(contractId, event.payload.marketId));
    }
  }

  const markets = new Map<string, ClosingSoonMarket>();
  const horizon = Math.max(0, horizonSec);
  for (const event of events) {
    if (event.source !== "squad") continue;
    const p = event.payload;
    if (p.name !== "market_created") continue;
    const contractId = typeof event.contractId === "string" ? event.contractId : "";
    const key = marketKey(contractId, p.marketId);
    if (resolved.has(key)) continue;
    if (!Number.isFinite(p.deadline)) continue;
    if (p.deadline <= nowSec) continue;
    if (p.deadline - nowSec > horizon) continue;
    markets.set(key, {
      contractId,
      marketId: p.marketId,
      deadline: p.deadline,
      question: p.question,
      captain: p.captain,
      feeBps: p.feeBps,
    });
  }

  return [...markets.values()].sort((a, b) => a.deadline - b.deadline);
}
