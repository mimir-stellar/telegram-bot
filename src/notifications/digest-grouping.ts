/**
 * Group a flat array of decoded events by claim or squad market.
 *
 * Per-chat digest scheduling: callers that schedule digests per destination
 * should validate the requested interval with {@link validateDigestInterval}
 * before scheduling. Critical notifications are never routed through digest
 * grouping and must be delivered immediately, independent of digest timing.
 *
 * Events from `mimir-market` are keyed by `claimId`; events from `mimir-squad`
 * are keyed by `marketId`. Everything else (admin events, unknowns, or market /
 * squad events whose payload lacks the id field) forms its own singleton group.
 *
 * Group order and intra-group order follow canonical timestamp + chain identity
 * ({@link compareDigestEvents}: `at` → {@link compareEvents} → contract / source /
 * canonical key / payload identity) so replay and live multi-contract processing
 * emit identical digests even when event timestamps are equal.
 */

import { eventKey } from "../dedup.js";
import { compareEvents, type DecodedEvent } from "../stellar/decode.js";
import { normalizeDigestEventTimestamp } from "./schedule.js";
import {
  decide,
  DEFAULT_ALWAYS_SEND_EVENTS,
  resolveEventName,
  isInQuietHours,
  type QuietHoursPolicy,
} from "./quiet-hours.js";

export interface DigestGroup {
  /**
   * Identifier for this group.
   * - `"market:<claimId>"` for mimir-market events that carry a claimId
   * - `"squad:<marketId>"` for mimir-squad events that carry a marketId
   * - `"ungroupable:<eventId>"` for everything else (one event per group)
   */
  key: string;
  events: DecodedEvent[];
}

/** Reasons why a digest period does not have complete ledger coverage. */
export type DigestIncompleteReason = "rpc_gap" | "restart";

/** Explicit completeness metadata for a digest period. */
export interface DigestPeriodCompleteness {
  /** Whether the digest period has complete ledger coverage. */
  complete: boolean;
  /**
   * Reasons why the period is incomplete.
   * Always empty when `complete` is `true`.
   */
  reasons: DigestIncompleteReason[];
}

/** Grouped digest payload paired with explicit period completeness metadata. */
export interface DigestPeriod {
  groups: DigestGroup[];
  eventCount: number;
  completeness: DigestPeriodCompleteness;
}

const VALID_INCOMPLETE_REASONS = new Set<DigestIncompleteReason>(["rpc_gap", "restart"]);

const REASON_LABELS: Record<DigestIncompleteReason, string> = {
  rpc_gap: "RPC gap",
  restart: "restart",
};

/**
 * Normalize digest period completeness metadata.
 *
 * Deduplicates valid reasons in first-seen order and enforces the invariant
 * that any period with one or more incomplete reasons is never marked complete.
 */
export function normalizeDigestCompleteness(
  input?: Partial<DigestPeriodCompleteness>,
): DigestPeriodCompleteness {
  if (!input) {
    return { complete: true, reasons: [] };
  }

  const reasons: DigestIncompleteReason[] = [];
  if (Array.isArray(input.reasons)) {
    for (const reason of input.reasons) {
      if (VALID_INCOMPLETE_REASONS.has(reason) && !reasons.includes(reason)) {
        reasons.push(reason);
      }
    }
  }

  const complete = reasons.length === 0 && input.complete !== false;
  return { complete, reasons };
}

/**
 * Format a human-readable label for an incomplete digest period, or `null`
 * when the period is complete.
 */
export function formatCompletenessLabel(
  completeness: Partial<DigestPeriodCompleteness>,
): string | null {
  const normalized = normalizeDigestCompleteness(completeness);
  if (normalized.complete) return null;
  if (normalized.reasons.length === 0) return "Incomplete period";
  const detail = normalized.reasons.map((r) => REASON_LABELS[r]).join(", ");
  return `Incomplete period (${detail})`;
}

/**
 * Group `events` and attach normalized period completeness metadata.
 */
export function buildDigestPeriod(
  events: readonly DecodedEvent[],
  completeness?: Partial<DigestPeriodCompleteness>,
): DigestPeriod {
  return {
    groups: groupDigestEvents(events),
    eventCount: events.length,
    completeness: normalizeDigestCompleteness(completeness),
  };
}

/**
 * Derive the Group_Key for a single event.
 *
 * Returns a stable, human-readable key used both as the bucket identifier and
 * as the group header text in the digest.
 */
function groupKeyFor(event: DecodedEvent): string {
  const p = event.payload;

  if (event.source === "market" && "claimId" in p && p.claimId !== undefined) {
    return `market:${p.claimId}`;
  }

  if (event.source === "squad" && "marketId" in p && p.marketId !== undefined) {
    return `squad:${p.marketId}`;
  }

  // Admin events, unknown events, and any market/squad event whose payload
  // lacks the expected id field fall here.  Using eventId makes the key unique
  // so each such event forms its own singleton group.
  return `ungroupable:${event.eventId}`;
}

function compareLexicographic(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function payloadEventName(event: DecodedEvent): string {
  return event.payload.name === "unknown"
    ? `unknown:${event.payload.eventName}`
    : event.payload.name;
}

/**
 * Deterministic canonical chain identity string for tie-breaking events whose
 * close timestamps and primary RPC coordinates match.
 */
export function canonicalDigestIdentity(event: DecodedEvent): string {
  const dedupId = eventKey(event) ?? "";
  return [
    String(event.ledger ?? 0),
    event.transactionIndex === null ? "_" : String(event.transactionIndex),
    event.operationIndex === null ? "_" : String(event.operationIndex),
    event.contractId ?? "",
    event.source ?? "",
    dedupId,
    event.txHash ?? "",
    payloadEventName(event),
    groupKeyFor(event),
  ].join("|");
}

/**
 * Strict total-order comparator for digest events:
 * 1. Chain close timestamp (`at`, normalized via {@link normalizeDigestEventTimestamp})
 * 2. Primary chain coordinates ({@link compareEvents}: ledger → txIndex → opIndex → eventId → txHash)
 * 3. Canonical contract & event identity (`contractId` → `source` → `eventKey` → payload name → group key)
 *
 * Consults zero wall-clock or arrival-order state so live multi-contract scans
 * and historical ledger replays produce identical ordering when timestamps tie.
 */
export function compareDigestEvents(a: DecodedEvent, b: DecodedEvent): number {
  const tsA = normalizeDigestEventTimestamp(a.at);
  const tsB = normalizeDigestEventTimestamp(b.at);
  if (tsA !== tsB) return tsA - tsB;

  const chainOrder = compareEvents(a, b);
  if (chainOrder !== 0) return chainOrder;

  const contractCmp = compareLexicographic(a.contractId ?? "", b.contractId ?? "");
  if (contractCmp !== 0) return contractCmp;

  const sourceCmp = compareLexicographic(a.source ?? "", b.source ?? "");
  if (sourceCmp !== 0) return sourceCmp;

  const keyA = eventKey(a) ?? "";
  const keyB = eventKey(b) ?? "";
  const keyCmp = compareLexicographic(keyA, keyB);
  if (keyCmp !== 0) return keyCmp;

  const nameCmp = compareLexicographic(payloadEventName(a), payloadEventName(b));
  if (nameCmp !== 0) return nameCmp;

  return compareLexicographic(groupKeyFor(a), groupKeyFor(b));
}

/**
 * Return a new array sorted deterministically by {@link compareDigestEvents},
 * falling back to input index only for completely indistinguishable clones.
 */
export function sortDigestEvents(events: readonly DecodedEvent[]): DecodedEvent[] {
  return events
    .map((event, index) => ({ event, index }))
    .sort((x, y) => compareDigestEvents(x.event, y.event) || x.index - y.index)
    .map((entry) => entry.event);
}

/**
 * Bucket `events` by Group_Key after canonical digest sorting so both group
 * appearance order and intra-group order remain deterministic across replay and
 * live multi-contract arrival orders when timestamps are equal.
 *
 * Returns an empty array when `events` is empty.
 */
export function groupDigestEvents(events: readonly DecodedEvent[]): DigestGroup[] {
  if (events.length === 0) return [];

  const canonical = sortDigestEvents(events);
  const buckets = new Map<string, DecodedEvent[]>();

  for (const event of canonical) {
    const key = groupKeyFor(event);
    const existing = buckets.get(key);
    if (existing !== undefined) {
      existing.push(event);
    } else {
      buckets.set(key, [event]);
    }
  }

  const groups: DigestGroup[] = [];
  for (const [key, ordered] of buckets) {
    groups.push({ key, events: ordered });
  }
  return groups;
}

/**
 * A page within a multi-page digest.
 */
export interface DigestPage<T = DigestGroup[]> {
  /** 1-based page number */
  pageNumber: number;
  /** Total number of pages in the digest */
  totalPages: number;
  /** Items / groups belonging to this page */
  items: T;
}

/** Options for paginating digest groups into pages. */
export interface DigestPaginationOptions {
  /** Maximum number of groups per page (must be > 0). */
  maxGroupsPerPage?: number;
  /** Maximum number of events per page across groups (must be > 0). */
  maxEventsPerPage?: number;
}

/**
 * Paginate an array of DigestGroup into pages based on group or event limits.
 *
 * Each page is an array of DigestGroup. A group is kept intact on a single page
 * unless a single group exceeds maxEventsPerPage by itself, in which case it forms
 * its own page.
 */
export function paginateDigestGroups(
  groups: readonly DigestGroup[],
  options: DigestPaginationOptions | number,
): DigestGroup[][] {
  const maxGroups =
    typeof options === "number"
      ? options
      : Math.max(1, options.maxGroupsPerPage ?? Number.MAX_SAFE_INTEGER);
  const maxEvents =
    typeof options === "object" && options.maxEventsPerPage !== undefined
      ? Math.max(1, options.maxEventsPerPage)
      : Number.MAX_SAFE_INTEGER;

  if (groups.length === 0) return [];
  if (maxGroups <= 0) throw new RangeError("maxGroupsPerPage must be > 0");

  const pages: DigestGroup[][] = [];
  let currentPage: DigestGroup[] = [];
  let currentEvents = 0;

  for (const group of groups) {
    const groupEvents = group.events.length;
    const wouldExceedGroups = currentPage.length >= maxGroups;
    const wouldExceedEvents =
      currentPage.length > 0 && currentEvents + groupEvents > maxEvents;

    if (wouldExceedGroups || wouldExceedEvents) {
      pages.push(currentPage);
      currentPage = [group];
      currentEvents = groupEvents;
    } else {
      currentPage.push(group);
      currentEvents += groupEvents;
    }
  }

  if (currentPage.length > 0) {
    pages.push(currentPage);
  }

  return pages;
}

/**
 * Helper to construct a MultiPageDigestPayload from an id and an array of pages.
 */
export function createMultiPageDigest<T = string>(
  id: string,
  pages: readonly T[],
): { id: string; pages: readonly T[] } {
  return { id, pages };
}

// Re-export delivery and recovery utilities from schedule.js
export type {
  PageOutcomeStatus,
  PageOutcomeRecord,
  UncertainSend,
  DigestDeliveryReport,
  DigestJournalEntry,
  DigestDeliveryStore,
  FileDigestDeliveryStoreOptions,
  MultiPageDigestPayload,
  DeliverMultiPageDigestOptions,
  RecoverMultiPageDigestOptions,
} from "./schedule.js";

export {
  FileDigestDeliveryStore,
  deliverMultiPageDigest,
  recoverMultiPageDigest,
} from "./schedule.js";
export interface PruneExpiredDigestEntriesOptions {
  /** Reference timestamp in epoch milliseconds (e.g. digest build time). */
  nowMs: number;
  /**
   * Maximum age in milliseconds for low-priority (non-critical) events.
   * Events with `nowMs - event.at > maxAgeMs` are omitted unless critical.
   * Must be a finite number `>= 0`.
   */
  maxAgeMs: number;
  /**
   * Event names treated as critical and retained regardless of age.
   * Defaults to {@link DEFAULT_ALWAYS_SEND_EVENTS}.
   */
  criticalEvents?: Iterable<string>;
}

export interface PrunedDigestEvents {
  /** Retained events in their original order. */
  events: DecodedEvent[];
  /** Explicit count of expired low-priority events omitted. */
  omittedCount: number;
}

/**
 * Drop expired low-priority digest entries while retaining critical events
 * and returning an explicit count of omitted entries.
 *
 * An event is considered expired when `nowMs - event.at > maxAgeMs`.
 * Events at the exact boundary (`nowMs - event.at === maxAgeMs`) are retained.
 *
 * Throws `RangeError` when `nowMs` is not finite or `maxAgeMs` is not a
 * finite non-negative number.
 */
export function pruneExpiredDigestEntries(
  events: readonly DecodedEvent[],
  options: PruneExpiredDigestEntriesOptions,
): PrunedDigestEvents {
  const { nowMs, maxAgeMs, criticalEvents } = options;
  if (!Number.isFinite(nowMs)) {
    throw new RangeError("nowMs must be a finite number");
  }
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new RangeError("maxAgeMs must be a finite non-negative number");
  }

  const criticalSet: ReadonlySet<string> = criticalEvents
    ? new Set(criticalEvents)
    : DEFAULT_ALWAYS_SEND_EVENTS;

  const retained: DecodedEvent[] = [];
  let omittedCount = 0;

  for (const event of events) {
    const ageMs = nowMs - event.at;
    if (ageMs > maxAgeMs && !criticalSet.has(resolveEventName(event))) {
      omittedCount += 1;
    } else {
      retained.push(event);
    }
  }

  return { events: retained, omittedCount };
}
/** Default maximum number of deferred digest entries retained in memory. */
export const DEFAULT_MAX_DIGEST_ENTRIES = 1000;

export interface DigestDeferralOptions {
  /** Quiet-hours policy used to decide when digests are deferred. */
  policy?: QuietHoursPolicy;
  /** Maximum number of deferred entries retained before excess entries are dropped. Defaults to 1000. */
  maxEntries?: number;
  /** Critical event names that always bypass quiet-hours deferral. Defaults to {@link DEFAULT_ALWAYS_SEND_EVENTS} when the policy does not specify one. */
  alwaysSend?: Iterable<string>;
}

export interface DigestPartitionResult {
  immediate: DecodedEvent[];
  deferred: DecodedEvent[];
}

export interface DigestIngestResult {
  immediate: DecodedEvent[];
  deferredCount: number;
  droppedCount: number;
  bufferedCount: number;
}

export interface DigestFlushResult {
  events: DecodedEvent[];
  groups: DigestGroup[];
  droppedCount: number;
}

function resolveEffectivePolicy(
  policy: QuietHoursPolicy | undefined,
  alwaysSend: Iterable<string> | undefined,
): QuietHoursPolicy {
  if (!policy) {
    return { alwaysSend: alwaysSend ?? DEFAULT_ALWAYS_SEND_EVENTS };
  }
  const hasPolicyAlwaysSend =
    policy.alwaysSend !== undefined ||
    policy.alwaysSendEvents !== undefined ||
    policy.alwaysSendEventNames !== undefined ||
    policy.criticalEvents !== undefined;
  if (alwaysSend !== undefined) {
    return { ...policy, alwaysSend };
  }
  if (!hasPolicyAlwaysSend) {
    return { ...policy, alwaysSend: DEFAULT_ALWAYS_SEND_EVENTS };
  }
  return policy;
}

/**
 * Partition `events` into `immediate` alerts (critical events or any event
 * outside quiet hours) and `deferred` digest candidates (non-critical events
 * arriving during quiet hours).
 */
export function partitionDigestEvents(
  events: readonly DecodedEvent[],
  policy: QuietHoursPolicy | undefined,
  now: Date | number | string,
  alwaysSend?: Iterable<string>,
): DigestPartitionResult {
  const effectivePolicy = resolveEffectivePolicy(policy, alwaysSend);
  const immediate: DecodedEvent[] = [];
  const deferred: DecodedEvent[] = [];

  for (const event of events) {
    if (decide(event, effectivePolicy, now) === "defer") {
      deferred.push(event);
    } else {
      immediate.push(event);
    }
  }

  return { immediate, deferred };
}

/**
 * Bounded quiet-hours-aware digest deferral buffer.
 *
 * - Critical events (`alwaysSend`) are returned immediately by {@link ingest}
 *   even during quiet hours.
 * - Eligible non-critical events arriving during quiet hours are accumulated up
 *   to `maxEntries`; excess entries are dropped and counted.
 * - {@link flushIfAllowed} returns `null` while quiet hours are active, and
 *   drains + groups accumulated entries via {@link groupDigestEvents} once the
 *   allowed window opens.
 */
export class DigestDeferralBuffer {
  readonly maxEntries: number;
  private readonly effectivePolicy: QuietHoursPolicy;
  private entries: DecodedEvent[] = [];
  private _droppedCount = 0;

  constructor(options: DigestDeferralOptions = {}) {
    const cap = options.maxEntries ?? DEFAULT_MAX_DIGEST_ENTRIES;
    if (!Number.isInteger(cap) || cap < 0) {
      throw new RangeError(`maxEntries must be a non-negative integer, got ${cap}`);
    }
    this.maxEntries = cap;
    this.effectivePolicy = resolveEffectivePolicy(options.policy, options.alwaysSend);
  }

  get size(): number {
    return this.entries.length;
  }

  get droppedCount(): number {
    return this._droppedCount;
  }

  peek(): readonly DecodedEvent[] {
    return [...this.entries];
  }

  /**
   * Evaluate `events` at `now`: return critical/allowed events in `immediate`
   * and buffer eligible quiet-hours events up to `maxEntries`.
   */
  ingest(events: readonly DecodedEvent[], now: Date | number | string): DigestIngestResult {
    const { immediate, deferred } = partitionDigestEvents(
      events,
      this.effectivePolicy,
      now,
    );

    let deferredCount = 0;
    let droppedInBatch = 0;
    for (const event of deferred) {
      if (this.entries.length >= this.maxEntries) {
        this._droppedCount++;
        droppedInBatch++;
      } else {
        this.entries.push(event);
        deferredCount++;
      }
    }

    return {
      immediate,
      deferredCount,
      droppedCount: droppedInBatch,
      bufferedCount: this.entries.length,
    };
  }

  /**
   * Flush and group buffered digest entries if `now` is in an allowed window.
   * Returns `null` while quiet hours are active so digests remain deferred.
   */
  flushIfAllowed(now: Date | number | string): DigestFlushResult | null {
    if (isInQuietHours(this.effectivePolicy, now)) {
      return null;
    }
    const events = this.entries;
    const droppedCount = this._droppedCount;
    this.entries = [];
    this._droppedCount = 0;
    return {
      events,
      groups: groupDigestEvents(events),
      droppedCount,
    };
  }
}

/** Explicit UTC period boundaries of a digest export. */
export interface DigestPeriodBounds {
  /** Inclusive UTC start boundary in epoch milliseconds. */
  startMs: number;
  /** Exclusive UTC end boundary in epoch milliseconds. */
  endMs: number;
  /** ISO-8601 UTC timestamp for `startMs`. */
  startIso: string;
  /** ISO-8601 UTC timestamp for `endMs`. */
  endIso: string;
}

export interface DigestExport {
  /** Explicit UTC period boundaries `[startMs, endMs)` (start-inclusive, end-exclusive). */
  period: DigestPeriodBounds;
  /** Grouped events within the period, preserving First-Seen insertion order. */
  groups: DigestGroup[];
  /** Total number of events included in this export. */
  eventCount: number;
}

/**
 * Build a digest export for events falling within the explicit UTC period
 * `[period.startMs, period.endMs)` (start-inclusive, end-exclusive).
 *
 * Throws `RangeError` when `startMs` or `endMs` is not finite or when
 * `startMs >= endMs`.
 */
export function exportDigest(
  events: readonly DecodedEvent[],
  period: { startMs: number; endMs: number },
): DigestExport {
  const { startMs, endMs } = period;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new RangeError("Digest period boundaries must be finite numbers");
  }
  if (Math.abs(startMs) > 8.64e15 || Math.abs(endMs) > 8.64e15) {
    throw new RangeError("Digest period boundaries are out of range");
  }
  if (startMs >= endMs) {
    throw new RangeError(
      `Digest period startMs (${startMs}) must be strictly less than endMs (${endMs})`,
    );
  }

  const inPeriod = events.filter((e) => {
    if (!Number.isFinite(e.at) || e.at < 0) {
      throw new RangeError(`Invalid event timestamp: ${e.at}`);
    }
    // DecodedEvent.at is Unix seconds; period boundaries are epoch milliseconds.
    const eventMs = e.at * 1000;
    return eventMs >= startMs && eventMs < endMs;
  });
  const groups = groupDigestEvents(inPeriod);

  return {
    period: {
      startMs,
      endMs,
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
    },
    groups,
    eventCount: inPeriod.length,
  };
}
