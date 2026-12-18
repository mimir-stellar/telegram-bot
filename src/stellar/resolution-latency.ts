import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_DEDUP_WINDOW, EventDedupWindow, eventKey, type DedupableEvent } from "../dedup.js";
import type { DecodedEvent } from "./decode.js";
import {
  computeCaptureCompleteness,
  type CaptureCompleteness,
  type CaptureCompletenessOptions,
} from "./capture-completeness.js";

export {
  assertCompleteCapture,
  computeCaptureCompleteness,
  IncompleteCaptureError,
  type CaptureCompleteness,
  type CaptureCompletenessOptions,
  type CaptureGap,
  type CaptureGapInput,
  type LedgerRange,
} from "./capture-completeness.js";

export const RESOLUTION_LATENCY_CHECKPOINT_FORMAT = "mimir-resolution-latency-checkpoint-v1";
export const RESOLUTION_LATENCY_CHECKPOINT_VERSION = 1;
export const DEFAULT_MAX_PENDING_CLAIMS = 10000;

export interface LatencyDuration {
  seconds: number;
  ledgers: number;
}

export interface ClaimLatency {
  claimId: number;
  creationLedger: number;
  creationAt: number;
  resolutionLedger: number;
  resolutionAt: number;
  duration: LatencyDuration;
}

export interface LatencySummary {
  p50: LatencyDuration;
  p90: LatencyDuration;
  max: LatencyDuration;
}

export interface LatencyGroup {
  claims: ClaimLatency[];
  /** Null when no claims exist; absent samples are never reported as zero percentiles. */
  summary: LatencySummary | null;
  /** True when the group has no claims, so the summary is an absent observation. */
  empty: boolean;
}

/**
 * An explicit inconsistency: the same claim identity has terminal events that
 * contradict each other (e.g. both a resolution and a cancellation, or more than
 * one distinct resolution outcome). Such claims are never silently resolved to
 * the last or earliest event; they are reported here and excluded from groups.
 */
export interface ConflictingTerminalEvents {
  claimId: number;
  resolutionLedgers: number[];
  cancellationLedgers: number[];
  reason: "resolved_and_cancelled" | "multiple_resolutions" | "multiple_cancellations";
}

export interface ClaimEventState {
  at: number;
  ledger: number;
  /** Aggregate identity of the claim (absent in older checkpoints). */
  identityKey?: string;
}

/**
 * Versioned, bounded checkpoint state for claim resolution latency reducers.
 *
 * Persists pending creations, resolutions, and cancellations along with a bounded
 * deduplication window of recent event identifiers to prevent double-counting
 * when resuming across overlapping pagination boundaries. Terminal events are
 * stored one entry per observed event so conflicting terminal events survive a resume.
 */
export interface ResolutionLatencyCheckpoint {
  format: "mimir-resolution-latency-checkpoint-v1";
  version: 1;
  updatedAt: string;
  processedEvents: number;
  creations: [number, ClaimEventState][];
  resolutions: [number, ClaimEventState][];
  cancellations: [number, ClaimEventState][];
  recentEventIds: string[];
  lastProcessedEventId?: string | null;
  dedupCapacity: number;
  maxPendingClaims: number;
}

export interface ResolutionLatencyOptions extends CaptureCompletenessOptions {
  /**
   * Builds a per-event identity component from a `DecodedEvent`. Defaults to
   * `${contractId}:${source}`, which keeps identical numeric claim IDs from
   * different contracts separate. Include the network when events from more
   * than one network can be mixed in the same call.
   */
  identity?: (event: DecodedEvent) => string;
  /** Optional versioned checkpoint from a previous scan to resume from. */
  checkpoint?: ResolutionLatencyCheckpoint | null;
  /** Deduplication window capacity for dropping overlapping events across scan pages (default: 256). */
  dedupCapacity?: number;
  /** Whether to drop duplicate event IDs within and across batches. Defaults to true when resuming from a checkpoint. */
  dedup?: boolean;
  /** Maximum number of pending/unresolved claims to track in memory (default: 10000). */
  maxPendingClaims?: number;
  /** Whether to attach checkpoint state to the returned report. */
  includeCheckpoint?: boolean;
}

export interface ResolutionLatencyReport {
  resolved: LatencyGroup;
  cancelled: LatencyGroup;
  excludedCount: number;
  conflicts: ConflictingTerminalEvents[];
  /** Optional versioned bounded checkpoint state representing this latency tracker, resumable for future pages. */
  checkpoint?: ResolutionLatencyCheckpoint;
  /** Events skipped because they were already accounted for in a resumed checkpoint or earlier page. */
  resumedDuplicates?: number;
}

/** One-shot {@link resolutionLatency} report, annotated with what the input actually covered. */
export interface CapturedResolutionLatencyReport extends ResolutionLatencyReport {
  /** Capture completeness metadata including ledger range and gap information. */
  completeness: CaptureCompleteness;
  /** Alias for completeness metadata. */
  capture: CaptureCompleteness;
}

export class ResolutionLatencyCheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResolutionLatencyCheckpointError";
  }
}

/**
 * Calculates the p-th percentile (0 <= p <= 100) using nearest-rank integer indexing.
 * For a sorted non-empty array of length N, rank = Math.ceil((p / 100) * N) -> index = rank - 1.
 * For p=0, returns values[0].
 */
function nearestRank(sortedValues: number[], p: number): number {
  const rank = Math.ceil((p / 100) * sortedValues.length);
  const index = Math.max(0, Math.min(sortedValues.length - 1, rank - 1));
  return sortedValues[index]!;
}

function computeSummary(claims: ClaimLatency[]): LatencySummary | null {
  if (claims.length === 0) {
    return null;
  }

  const sortedSec = claims.map((c) => c.duration.seconds).sort((a, b) => a - b);
  const sortedLed = claims.map((c) => c.duration.ledgers).sort((a, b) => a - b);

  return {
    p50: {
      seconds: nearestRank(sortedSec, 50),
      ledgers: nearestRank(sortedLed, 50),
    },
    p90: {
      seconds: nearestRank(sortedSec, 90),
      ledgers: nearestRank(sortedLed, 90),
    },
    max: {
      seconds: sortedSec[sortedSec.length - 1]!,
      ledgers: sortedLed[sortedLed.length - 1]!,
    },
  };
}

interface Marker {
  at: number;
  ledger: number;
}

function earlier(a: Marker, b: Marker): boolean {
  return a.ledger < b.ledger || (a.ledger === b.ledger && a.at < b.at);
}
function defaultIdentity(event: DecodedEvent): string {
  const contract = typeof event.contractId === "string" ? event.contractId : "";
  const source = typeof event.source === "string" ? event.source : "";
  return `${contract}:${source}`;
}

function buildGroup(claims: ClaimLatency[]): LatencyGroup {
  return {
    claims,
    summary: computeSummary(claims),
    empty: claims.length === 0,
  };
}

export function serializeResolutionLatencyCheckpoint(checkpoint: ResolutionLatencyCheckpoint): string {
  return `${JSON.stringify(checkpoint, null, 2)}\n`;
}

export function deserializeResolutionLatencyCheckpoint(json: string): ResolutionLatencyCheckpoint {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new ResolutionLatencyCheckpointError(
      `Malformed JSON in resolution latency checkpoint: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ResolutionLatencyCheckpointError("Resolution latency checkpoint must be a JSON object");
  }

  const cp = parsed as Partial<ResolutionLatencyCheckpoint>;
  if (cp.format !== RESOLUTION_LATENCY_CHECKPOINT_FORMAT || cp.version !== RESOLUTION_LATENCY_CHECKPOINT_VERSION) {
    throw new ResolutionLatencyCheckpointError(
      `Incompatible resolution latency checkpoint format or version (expected ${RESOLUTION_LATENCY_CHECKPOINT_FORMAT} v${RESOLUTION_LATENCY_CHECKPOINT_VERSION}, got format=${String(cp.format)} version=${String(cp.version)})`,
    );
  }

  const parseEntries = (entries: unknown): [number, ClaimEventState][] => {
    if (!Array.isArray(entries)) return [];
    const valid: [number, ClaimEventState][] = [];
    for (const item of entries) {
      if (Array.isArray(item) && item.length === 2 && typeof item[0] === "number" && item[1] && typeof item[1] === "object") {
        const state = item[1] as ClaimEventState;
        valid.push([
          item[0],
          {
            at: Number(state.at ?? 0),
            ledger: Number(state.ledger ?? 0),
            ...(typeof state.identityKey === "string" ? { identityKey: state.identityKey } : {}),
          },
        ]);
      }
    }
    return valid;
  };

  return {
    format: RESOLUTION_LATENCY_CHECKPOINT_FORMAT,
    version: RESOLUTION_LATENCY_CHECKPOINT_VERSION,
    updatedAt: typeof cp.updatedAt === "string" ? cp.updatedAt : new Date().toISOString(),
    processedEvents: typeof cp.processedEvents === "number" ? Math.max(0, cp.processedEvents) : 0,
    creations: parseEntries(cp.creations),
    resolutions: parseEntries(cp.resolutions),
    cancellations: parseEntries(cp.cancellations),
    recentEventIds: Array.isArray(cp.recentEventIds)
      ? cp.recentEventIds.filter((id): id is string => typeof id === "string")
      : [],
    lastProcessedEventId: typeof cp.lastProcessedEventId === "string" ? cp.lastProcessedEventId : null,
    dedupCapacity: typeof cp.dedupCapacity === "number" ? cp.dedupCapacity : DEFAULT_DEDUP_WINDOW,
    maxPendingClaims: typeof cp.maxPendingClaims === "number" ? cp.maxPendingClaims : DEFAULT_MAX_PENDING_CLAIMS,
  };
}

export async function saveResolutionLatencyCheckpoint(
  filePath: string,
  checkpoint: ResolutionLatencyCheckpoint,
): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(tmp, serializeResolutionLatencyCheckpoint(checkpoint), "utf8");
    await rename(tmp, filePath);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {}
    throw err;
  }
}

export async function loadResolutionLatencyCheckpoint(
  filePath: string,
): Promise<ResolutionLatencyCheckpoint | null> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw new ResolutionLatencyCheckpointError(
      `Cannot read resolution latency checkpoint file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    return deserializeResolutionLatencyCheckpoint(content);
  } catch (err) {
    if (err instanceof ResolutionLatencyCheckpointError) {
      throw new ResolutionLatencyCheckpointError(`In checkpoint file "${filePath}": ${err.message}`);
    }
    throw err;
  }
}

/**
 * Incremental, checkpointable reducer for claim resolution latencies.
 *
 * Supports page-by-page feeding during long-running scans with a bounded
 * deduplication window so overlapping replay pages do not double-count events.
 * Claims stay keyed per aggregate identity (default `${contractId}:${source}`)
 * and contradictory terminal events are reported in `conflicts`.
 */
export class ResolutionLatencyReducer {
  readonly dedupCapacity: number;
  readonly maxPendingClaims: number;
  private readonly identityOf: (event: DecodedEvent) => string;
  private readonly dedup: EventDedupWindow;
  private readonly checkpointDedup = new Set<string>();
  private readonly isResuming: boolean;
  private readonly enableDedup: boolean;
  // Keyed by `${identity}:${claimId}` so equal claim ids from different contracts stay separate.
  private claimIds = new Map<string, number>();
  private identities = new Map<string, string>();
  private creations = new Map<string, Marker>();
  private resolutions = new Map<string, Marker[]>();
  private cancellations = new Map<string, Marker[]>();
  private processedEvents = 0;
  private resumedDuplicates = 0;
  private lastProcessedEventId: string | null = null;
  private readonly hadInitialCheckpoint: boolean;

  constructor(options?: ResolutionLatencyOptions) {
    this.identityOf = options?.identity ?? defaultIdentity;
    this.dedupCapacity = options?.dedupCapacity ?? DEFAULT_DEDUP_WINDOW;
    this.maxPendingClaims = options?.maxPendingClaims ?? DEFAULT_MAX_PENDING_CLAIMS;
    this.dedup = new EventDedupWindow(this.dedupCapacity);
    this.hadInitialCheckpoint = Boolean(options?.checkpoint);
    this.isResuming = Boolean(options?.checkpoint);
    this.enableDedup = options?.dedup ?? this.isResuming;

    if (options?.checkpoint) {
      this.restoreCheckpoint(options.checkpoint);
    }
  }

  private track(identity: string, claimId: number): string {
    const key = `${identity}:${claimId}`;
    this.claimIds.set(key, claimId);
    this.identities.set(key, identity);
    return key;
  }

  private restoreCheckpoint(cp: ResolutionLatencyCheckpoint): void {
    if (cp.format !== RESOLUTION_LATENCY_CHECKPOINT_FORMAT || cp.version !== RESOLUTION_LATENCY_CHECKPOINT_VERSION) {
      throw new ResolutionLatencyCheckpointError(
        `Incompatible resolution latency checkpoint format or version (expected ${RESOLUTION_LATENCY_CHECKPOINT_FORMAT} v${RESOLUTION_LATENCY_CHECKPOINT_VERSION})`,
      );
    }

    this.processedEvents = cp.processedEvents;
    this.lastProcessedEventId = cp.lastProcessedEventId ?? null;
    for (const [claimId, state] of cp.creations) {
      this.creations.set(this.track(state.identityKey ?? "", claimId), { at: state.at, ledger: state.ledger });
    }
    for (const [target, entries] of [
      [this.resolutions, cp.resolutions],
      [this.cancellations, cp.cancellations],
    ] as const) {
      for (const [claimId, state] of entries) {
        const key = this.track(state.identityKey ?? "", claimId);
        const list = target.get(key) ?? [];
        list.push({ at: state.at, ledger: state.ledger });
        target.set(key, list);
      }
    }

    if (Array.isArray(cp.recentEventIds)) {
      for (const id of cp.recentEventIds) {
        if (typeof id === "string" && id !== "") {
          this.dedup.add(id);
          this.checkpointDedup.add(id);
        }
      }
    }
  }

  get stats(): { processedEvents: number; resumedDuplicates: number; trackedClaims: number } {
    return {
      processedEvents: this.processedEvents,
      resumedDuplicates: this.resumedDuplicates,
      trackedClaims: this.creations.size + this.resolutions.size + this.cancellations.size,
    };
  }

  addEvent(event: DecodedEvent): boolean {
    if (!event || typeof event !== "object") {
      return false;
    }

    const dedupKey = eventKey(event as DedupableEvent);
    if (dedupKey !== null) {
      if (
        this.isResuming &&
        (this.checkpointDedup.has(dedupKey) ||
          (this.lastProcessedEventId !== null && dedupKey === this.lastProcessedEventId))
      ) {
        this.resumedDuplicates++;
        return false;
      }
      if (this.enableDedup && this.dedup.has(dedupKey)) {
        this.resumedDuplicates++;
        return false;
      }
    }

    this.processedEvents++;
    if (dedupKey !== null) {
      this.dedup.add(dedupKey);
      this.lastProcessedEventId = dedupKey;
    }

    const payload = (event as { payload?: unknown }).payload;
    if (!payload || typeof payload !== "object" || !("name" in payload) || !("claimId" in payload)) {
      return true;
    }

    const claimId = (payload as { claimId?: unknown }).claimId;
    if (typeof claimId !== "number" || !Number.isFinite(claimId)) {
      return true;
    }

    const payloadName = (payload as { name?: unknown }).name;
    const marker: Marker = {
      at: Math.trunc(Number((event as { at?: unknown }).at ?? 0)),
      ledger: Math.trunc(Number((event as { ledger?: unknown }).ledger ?? 0)),
    };
    const key = this.track(this.identityOf(event), claimId);

    if (payloadName === "claim_created") {
      const existing = this.creations.get(key);
      if (!existing || earlier(marker, existing)) {
        this.creations.set(key, marker);
      }
    } else if (payloadName === "claim_resolved") {
      const list = this.resolutions.get(key) ?? [];
      list.push(marker);
      this.resolutions.set(key, list);
    } else if (payloadName === "claim_cancelled") {
      const list = this.cancellations.get(key) ?? [];
      list.push(marker);
      this.cancellations.set(key, list);
    }

    // Bounded state: evict the oldest tracked creations (insertion order).
    if (this.creations.size > this.maxPendingClaims) {
      const oldestKeys = Array.from(this.creations.keys()).slice(0, this.creations.size - this.maxPendingClaims);
      for (const k of oldestKeys) {
        this.creations.delete(k);
      }
    }

    return true;
  }

  addEvents(events: readonly DecodedEvent[] | null | undefined): {
    processed: number;
    duplicates: number;
  } {
    if (!events || !Array.isArray(events)) {
      return { processed: 0, duplicates: 0 };
    }
    const prevProcessed = this.processedEvents;
    const prevDuplicates = this.resumedDuplicates;

    for (const ev of events) {
      this.addEvent(ev);
    }

    return {
      processed: this.processedEvents - prevProcessed,
      duplicates: this.resumedDuplicates - prevDuplicates,
    };
  }

  private entry(key: string, marker: Marker): [number, ClaimEventState] {
    return [this.claimIds.get(key)!, { at: marker.at, ledger: marker.ledger, identityKey: this.identities.get(key) ?? "" }];
  }

  toCheckpoint(): ResolutionLatencyCheckpoint {
    const byClaim = (a: [number, ClaimEventState], b: [number, ClaimEventState]): number =>
      a[0] - b[0] ||
      ((a[1].identityKey ?? "") < (b[1].identityKey ?? "") ? -1 : (a[1].identityKey ?? "") > (b[1].identityKey ?? "") ? 1 : 0) ||
      a[1].ledger - b[1].ledger ||
      a[1].at - b[1].at;
    const flatten = (map: Map<string, Marker[]>): [number, ClaimEventState][] =>
      Array.from(map.entries()).flatMap(([key, list]) => list.map((m) => this.entry(key, m)));
    return {
      format: RESOLUTION_LATENCY_CHECKPOINT_FORMAT,
      version: RESOLUTION_LATENCY_CHECKPOINT_VERSION,
      updatedAt: new Date().toISOString(),
      processedEvents: this.processedEvents,
      creations: Array.from(this.creations.entries()).map(([key, m]) => this.entry(key, m)).sort(byClaim),
      resolutions: flatten(this.resolutions).sort(byClaim),
      cancellations: flatten(this.cancellations).sort(byClaim),
      recentEventIds: this.dedup.toJSON(),
      lastProcessedEventId: this.lastProcessedEventId,
      dedupCapacity: this.dedupCapacity,
      maxPendingClaims: this.maxPendingClaims,
    };
  }

  toReport(options?: { includeCheckpoint?: boolean }): ResolutionLatencyReport {
    // All known claim keys across any event type
    const allKeys = new Set<string>([
      ...this.creations.keys(),
      ...this.resolutions.keys(),
      ...this.cancellations.keys(),
    ]);

    const resolvedClaims: ClaimLatency[] = [];
    const cancelledClaims: ClaimLatency[] = [];
    const conflicts: ConflictingTerminalEvents[] = [];
    let excludedCount = 0;

    for (const key of allKeys) {
      const claimId = this.claimIds.get(key)!;
      const creation = this.creations.get(key);
      const resolutionList = this.resolutions.get(key) ?? [];
      const cancellationList = this.cancellations.get(key) ?? [];

      // Contradictory terminal events: surface explicitly, never pick silently.
      let conflictReason: ConflictingTerminalEvents["reason"] | null = null;
      if (resolutionList.length > 0 && cancellationList.length > 0) {
        conflictReason = "resolved_and_cancelled";
      } else if (resolutionList.length > 1) {
        conflictReason = "multiple_resolutions";
      } else if (cancellationList.length > 1) {
        conflictReason = "multiple_cancellations";
      }

      if (conflictReason) {
        conflicts.push({
          claimId,
          resolutionLedgers: resolutionList.map((m) => m.ledger).sort((a, b) => a - b),
          cancellationLedgers: cancellationList.map((m) => m.ledger).sort((a, b) => a - b),
          reason: conflictReason,
        });
        excludedCount++;
        continue;
      }

      // If missing creation, it cannot form a duration
      if (!creation) {
        excludedCount++;
        continue;
      }

      const resolution = resolutionList[0];
      const cancellation = cancellationList[0];
      const endEvent: Marker | undefined = resolution ?? cancellation;
      const endType: "resolved" | "cancelled" | null = resolution ? "resolved" : cancellation ? "cancelled" : null;

      if (!endEvent || !endType) {
        // Incomplete claim (missing end)
        excludedCount++;
        continue;
      }

      const claimLatency: ClaimLatency = {
        claimId,
        creationLedger: creation.ledger,
        creationAt: creation.at,
        resolutionLedger: endEvent.ledger,
        resolutionAt: endEvent.at,
        duration: {
          seconds: Math.max(0, Math.trunc(endEvent.at - creation.at)),
          ledgers: Math.max(0, Math.trunc(endEvent.ledger - creation.ledger)),
        },
      };

      if (endType === "resolved") {
        resolvedClaims.push(claimLatency);
      } else {
        cancelledClaims.push(claimLatency);
      }
    }

    // Ensure deterministic ordering by claimId ascending
    resolvedClaims.sort((a, b) => a.claimId - b.claimId);
    cancelledClaims.sort((a, b) => a.claimId - b.claimId);
    conflicts.sort((a, b) => a.claimId - b.claimId);

    const report: ResolutionLatencyReport = {
      resolved: buildGroup(resolvedClaims),
      cancelled: buildGroup(cancelledClaims),
      excludedCount,
      conflicts,
    };

    if (options?.includeCheckpoint || this.hadInitialCheckpoint) {
      report.checkpoint = this.toCheckpoint();
      report.resumedDuplicates = this.resumedDuplicates;
    }

    return report;
  }

  static fromCheckpoint(
    checkpoint: ResolutionLatencyCheckpoint,
    options?: Partial<ResolutionLatencyOptions>,
  ): ResolutionLatencyReducer {
    return new ResolutionLatencyReducer({
      checkpoint,
      dedupCapacity: options?.dedupCapacity ?? checkpoint.dedupCapacity,
      maxPendingClaims: options?.maxPendingClaims ?? checkpoint.maxPendingClaims,
      includeCheckpoint: options?.includeCheckpoint,
      ...(options?.identity ? { identity: options.identity } : {}),
    });
  }
}

/**
 * Computes durations from creation to resolution/cancellation per claim.
 *
 * Excludes claims missing either creation or resolution/cancellation event.
 * If multiple creation events exist for the same claimId, deterministic
 * earliest creation is used.
 *
 * Contradictory terminal events for the same claimId (a resolution together with
 * a cancellation, or multiple resolutions / multiple cancellations) are reported
 * explicitly in `conflicts` and the claim is excluded from both groups, rather
 * than silently selecting one of the events.
 *
 * If a `checkpoint` is passed via `options`, reduces incrementally starting from the
 * checkpoint state and drops overlapping replay events seen in `recentEventIds`.
 *
 * Uses integer math only. Groups with no claims report `summary: null` and
 * `empty: true` rather than zero percentiles.
 */
export function resolutionLatency(
  events: readonly DecodedEvent[] | null | undefined,
  options: ResolutionLatencyOptions = {},
): CapturedResolutionLatencyReport {
  const completeness = computeCaptureCompleteness(events, options);
  const reducer = new ResolutionLatencyReducer(options);
  if (events && Array.isArray(events)) {
    reducer.addEvents(events);
  }
  const report = reducer.toReport({ includeCheckpoint: options?.includeCheckpoint });
  return { ...report, completeness, capture: completeness };
}
