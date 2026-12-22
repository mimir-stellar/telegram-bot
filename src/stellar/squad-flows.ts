/**
 * Squad market net deposit and withdrawal flow aggregations.
 *
 * Computes per-market, per-side deposit and withdrawal totals, net flows,
 * and unique participant counts from squad events (`SquadDepositedPayload`,
 * `SquadWithdrawnPayload`).
 *
 * Deterministic ordering and bigint arithmetic are preserved throughout.
 * Net amounts are strictly kept as bigint and never converted to floating-point numbers.
 */

import {
  squadSideLabel,
  type DecodedEvent,
  type SquadDepositedPayload,
  type SquadEvent,
  type SquadWithdrawnPayload,
} from "./decode.js";

export type SquadFlowEvent =
  | DecodedEvent
  | SquadEvent
  | { payload: SquadDepositedPayload | SquadWithdrawnPayload | unknown }
  | SquadDepositedPayload
  | SquadWithdrawnPayload
  | unknown;

export interface SquadSideFlow {
  side: number;
  sideLabel: string;
  deposits: bigint;
  withdrawals: bigint;
  net: bigint;
  uniqueParticipants: number;
  participantsCount: number;
  participants: string[];
}

export interface SquadMarketFlow {
  /** Emitting contract id; empty string when the event carried none. */
  contractId: string;
  marketId: number;
  deposits: bigint;
  withdrawals: bigint;
  net: bigint;
  totalDeposits: bigint;
  totalWithdrawals: bigint;
  totalNet: bigint;
  uniqueParticipants: number;
  participantsCount: number;
  participants: string[];
  sides: SquadSideFlow[] & { get(side: number): SquadSideFlow | undefined };
  bySide: Map<number, SquadSideFlow>;
}

export type SquadFlowsResult = SquadMarketFlow[] & {
  byMarket: Map<number, SquadMarketFlow>;
  /** Keyed by `${contractId}:${marketId}` so identical market ids on
   * different squad contracts never merge into one accumulator. */
  byContractMarket: Map<string, SquadMarketFlow>;
  markets: SquadMarketFlow[];
  get(marketId: number): SquadMarketFlow | undefined;
  getByContract(contractId: string, marketId: number): SquadMarketFlow | undefined;
  has(marketId: number): boolean;
  size: number;
  totalDeposits: bigint;
  totalWithdrawals: bigint;
  totalNet: bigint;
  uniqueParticipants: number;
};

function toBigInt(val: unknown): bigint | null {
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isInteger(val)) return BigInt(val);
  if (typeof val === "string" && /^-?\d+$/.test(val.trim())) {
    try {
      return BigInt(val.trim());
    } catch {
      return null;
    }
  }
  return null;
}

function toMarketId(val: unknown): number | null {
  if (typeof val === "number" && Number.isInteger(val) && val >= 0) return val;
  if (typeof val === "bigint" && val >= 0n && val <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(val);
  }
  if (typeof val === "string" && /^\d+$/.test(val.trim())) {
    const num = Number(val.trim());
    if (Number.isSafeInteger(num) && num >= 0) return num;
  }
  return null;
}

function toSide(val: unknown): number | null {
  if (typeof val === "number" && Number.isInteger(val) && val >= 0) return val;
  if (typeof val === "bigint" && val >= 0n && val <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(val);
  }
  if (typeof val === "string" && /^\d+$/.test(val.trim())) {
    const num = Number(val.trim());
    if (Number.isSafeInteger(num) && num >= 0) return num;
  }
  return null;
}

interface RawEventPayload {
  contractId?: unknown;
  name?: unknown;
  marketId?: unknown;
  side?: unknown;
  participant?: unknown;
  amount?: unknown;
  [key: string]: unknown;
}

function extractPayload(event: unknown): RawEventPayload | null {
  if (!event || typeof event !== "object") return null;
  const record = event as Record<string, unknown>;
  if ("payload" in record && record.payload && typeof record.payload === "object") {
    const payload = record.payload as RawEventPayload;
    // The emitting contract id lives on the event meta, not the payload;
    // carry it down so flows can be scoped per contract. An explicit
    // payload contractId wins over the meta one.
    if (payload.contractId === undefined && typeof record.contractId === "string") {
      return { ...payload, contractId: record.contractId };
    }
    return payload;
  }
  return record as RawEventPayload;
}

function toContractId(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

export function squadFlowKey(contractId: string, marketId: number): string {
  return `${contractId}:${marketId}`;
}

interface SideAccumulator {
  side: number;
  deposits: bigint;
  withdrawals: bigint;
  participants: Set<string>;
}

interface MarketAccumulator {
  contractId: string;
  marketId: number;
  sides: Map<number, SideAccumulator>;
  participants: Set<string>;
}

function buildEmptyResult(): SquadFlowsResult {
  const result: SquadMarketFlow[] = [];
  const byMarket = new Map<number, SquadMarketFlow>();
  const byContractMarket = new Map<string, SquadMarketFlow>();

  const flowsResult = result as SquadFlowsResult;
  flowsResult.byMarket = byMarket;
  flowsResult.byContractMarket = byContractMarket;
  flowsResult.markets = result;
  flowsResult.get = (marketId: number) => byMarket.get(marketId);
  flowsResult.getByContract = (contractId: string, marketId: number) =>
    byContractMarket.get(squadFlowKey(contractId, marketId));
  flowsResult.has = (marketId: number) => byMarket.has(marketId);
  Object.defineProperty(flowsResult, "size", {
    get() {
      return byMarket.size;
    },
    enumerable: false,
    configurable: true,
  });
  flowsResult.totalDeposits = 0n;
  flowsResult.totalWithdrawals = 0n;
  flowsResult.totalNet = 0n;
  flowsResult.uniqueParticipants = 0;

  return flowsResult;
}

/**
 * Aggregate deposits and withdrawals from squad events per market and per side.
 *
 * Ignores non-squad and unrelated events. Amounts and net flows are maintained
 * strictly in bigint atomic USDC units. Participants are tracked uniquely per side.
 */
export function aggregateSquadFlows(
  events?: Iterable<SquadFlowEvent> | readonly any[] | null,
): SquadFlowsResult {
  if (!events) {
    return buildEmptyResult();
  }

  const marketMap = new Map<string, MarketAccumulator>();
  const allGlobalParticipants = new Set<string>();

  for (const event of events) {
    const payload = extractPayload(event);
    if (!payload || typeof payload !== "object") continue;

    const eventName = payload.name;
    if (eventName !== "deposited" && eventName !== "withdrawn") {
      continue;
    }

    const marketId = toMarketId(payload.marketId);
    const side = toSide(payload.side);
    const participant =
      typeof payload.participant === "string" ? payload.participant.trim() : "";
    const amount = toBigInt(payload.amount);

    if (marketId === null || side === null || !participant || amount === null || amount < 0n) {
      continue;
    }

    const contractId = toContractId(payload.contractId);
    const flowKey = squadFlowKey(contractId, marketId);
    let marketAcc = marketMap.get(flowKey);
    if (!marketAcc) {
      marketAcc = {
        contractId,
        marketId,
        sides: new Map(),
        participants: new Set(),
      };
      marketMap.set(flowKey, marketAcc);
    }

    let sideAcc = marketAcc.sides.get(side);
    if (!sideAcc) {
      sideAcc = {
        side,
        deposits: 0n,
        withdrawals: 0n,
        participants: new Set(),
      };
      marketAcc.sides.set(side, sideAcc);
    }

    if (eventName === "deposited") {
      sideAcc.deposits += amount;
    } else {
      sideAcc.withdrawals += amount;
    }

    sideAcc.participants.add(participant);
    marketAcc.participants.add(participant);
    allGlobalParticipants.add(participant);
  }

  const sortedAccumulators = Array.from(marketMap.values()).sort(
    (a, b) => a.contractId.localeCompare(b.contractId) || a.marketId - b.marketId,
  );
  const markets: SquadMarketFlow[] = [];
  const byMarket = new Map<number, SquadMarketFlow>();
  const byContractMarket = new Map<string, SquadMarketFlow>();

  let overallDeposits = 0n;
  let overallWithdrawals = 0n;

  for (const marketAcc of sortedAccumulators) {
    const marketId = marketAcc.marketId;
    const sortedSides = Array.from(marketAcc.sides.keys()).sort((a, b) => a - b);

    const sideFlows: SquadSideFlow[] = [];
    const bySide = new Map<number, SquadSideFlow>();

    let marketDeposits = 0n;
    let marketWithdrawals = 0n;

    for (const side of sortedSides) {
      const sideAcc = marketAcc.sides.get(side)!;
      const net = sideAcc.deposits - sideAcc.withdrawals;
      const participants = Array.from(sideAcc.participants).sort();
      const count = participants.length;

      const sideFlow: SquadSideFlow = {
        side,
        sideLabel: squadSideLabel(side),
        deposits: sideAcc.deposits,
        withdrawals: sideAcc.withdrawals,
        net,
        uniqueParticipants: count,
        participantsCount: count,
        participants,
      };

      sideFlows.push(sideFlow);
      bySide.set(side, sideFlow);

      marketDeposits += sideAcc.deposits;
      marketWithdrawals += sideAcc.withdrawals;
    }

    const marketNet = marketDeposits - marketWithdrawals;
    const marketParticipants = Array.from(marketAcc.participants).sort();
    const marketParticipantCount = marketParticipants.length;

    const sideList = sideFlows as SquadSideFlow[] & {
      get(side: number): SquadSideFlow | undefined;
    };
    sideList.get = (side: number) => bySide.get(side);

    const marketFlow: SquadMarketFlow = {
      contractId: marketAcc.contractId,
      marketId,
      deposits: marketDeposits,
      withdrawals: marketWithdrawals,
      net: marketNet,
      totalDeposits: marketDeposits,
      totalWithdrawals: marketWithdrawals,
      totalNet: marketNet,
      uniqueParticipants: marketParticipantCount,
      participantsCount: marketParticipantCount,
      participants: marketParticipants,
      sides: sideList,
      bySide,
    };

    markets.push(marketFlow);
    byContractMarket.set(squadFlowKey(marketAcc.contractId, marketId), marketFlow);
    // Single-contract lookup helpers keep working for existing callers:
    // byMarket/get(marketId) resolve to the first contract (sorted order)
    // carrying that market id; use getByContract to disambiguate.
    if (!byMarket.has(marketId)) {
      byMarket.set(marketId, marketFlow);
    }

    overallDeposits += marketDeposits;
    overallWithdrawals += marketWithdrawals;
  }

  const result = markets as SquadFlowsResult;
  result.byMarket = byMarket;
  result.byContractMarket = byContractMarket;
  result.markets = markets;
  result.get = (marketId: number) => byMarket.get(marketId);
  result.getByContract = (contractId: string, marketId: number) =>
    byContractMarket.get(squadFlowKey(contractId, marketId));
  result.has = (marketId: number) => byMarket.has(marketId);
  Object.defineProperty(result, "size", {
    get() {
      return byMarket.size;
    },
    enumerable: false,
    configurable: true,
  });
  result.totalDeposits = overallDeposits;
  result.totalWithdrawals = overallWithdrawals;
  result.totalNet = overallDeposits - overallWithdrawals;
  result.uniqueParticipants = allGlobalParticipants.size;

  return result;
}
