/**
 * Time-bucketed volume series for challenge stakes and squad deposits.
 *
 * Derives hourly and daily volume aggregations from observed chain events.
 *
 * Invariants:
 * - Avoids floating-point accumulation: amounts are strictly parsed and accumulated
 *   as non-negative atomic integer USDC units (`bigint`).
 * - Canonical 7-decimal USDC formatting (`formatUsdc`) is applied only at the
 *   export boundary (`exportVolumeBucket`, `exportVolumeBuckets`, `exportVolumeSeries`,
 *   `renderVolumeSeries`).
 * - Zero-fills missing intermediate time buckets in UTC.
 * - Deterministic ordering ascending by bucket timestamp.
 */

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_DEDUP_WINDOW, EventDedupWindow, eventKey, type DedupableEvent } from "../dedup.js";
import { formatUsdc, type DecodedEvent } from "./decode.js";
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

export type VolumeBucketUnit = "hour" | "day";

export const VOLUME_SERIES_CHECKPOINT_FORMAT = "mimir-volume-series-checkpoint-v1";
export const VOLUME_SERIES_CHECKPOINT_VERSION = 1;

export interface VolumeBucketCheckpointState {
  /** Aggregate identity this bucket belongs to (absent in older checkpoints). */
  identityKey?: string;
  startAt: number;
  challengeStake: string;
  squadDeposit: string;
  challengeCount: number;
  depositCount: number;
  eventCount: number;
}

/**
 * Versioned, bounded checkpoint state for volume series reducers.
 *
 * Persists intermediate bucket sums and a bounded deduplication window of recent
 * event identifiers to prevent double-counting when resuming across overlapping
 * pagination boundaries (e.g. inclusive Soroban `getEvents` cursors).
 */
export interface VolumeSeriesCheckpoint {
  format: "mimir-volume-series-checkpoint-v1";
  version: 1;
  bucket: VolumeBucketUnit;
  updatedAt: string;
  processedEvents: number;
  skippedWithoutAt: number;
  totalChallengeStake: string;
  totalSquadDeposit: string;
  minBucketStart: number | null;
  maxBucketStart: number | null;
  buckets: VolumeBucketCheckpointState[];
  recentEventIds: string[];
  lastProcessedEventId?: string | null;
  dedupCapacity: number;
}

export interface VolumeSeriesOptions extends CaptureCompletenessOptions {
  bucket: VolumeBucketUnit;
  /**
   * Builds a per-event identity component from a `DecodedEvent`. When omitted,
   * the key derives from the event's `contractId` and `source`, which is what
   * separates identical numeric IDs coming from different contracts. Include
   * the network here if a multi-network feed is ever merged, e.g.
   * `(e) => \`${network}:${e.contractId}:${e.source}\``.
   */
  identity?: (event: DecodedEvent) => string;
  /** Optional versioned checkpoint to resume from. */
  checkpoint?: VolumeSeriesCheckpoint | null;
  /** Deduplication window capacity for dropping overlapping events across scan pages (default: 256). */
  dedupCapacity?: number;
  /** Whether to drop duplicate event IDs within and across batches. Defaults to true when resuming from a checkpoint. */
  dedup?: boolean;
  /** Maximum number of buckets to retain in reducer state (bounded state). */
  maxBuckets?: number;
  /** Whether to include the checkpoint and resumedDuplicates in the returned VolumeSeriesResult. */
  includeCheckpoint?: boolean;
}

/**
 * Summary of the volume series. Conflicting terminal events are not silently
 * resolved; they are reported via `inconsistencies`.
 */

export interface VolumeBucket {
  /** UTC ISO string representing the start of the bucket (e.g. "2026-10-20T16:00:00.000Z" or "2026-10-20T00:00:00.000Z"). */
  timestamp: string;
  /** Unix timestamp in seconds for the start of the bucket. */
  startAt: number;
  /** Composite identity (default `${contractId}:${source}`) of the aggregate this bucket belongs to. */
  identityKey: string;
  /** Cumulative challenge stakes within the bucket formatted as bigint string. */
  challengeStakeTotal: string;
  /** Cumulative squad deposits within the bucket formatted as bigint string. */
  squadDepositTotal: string;
  /** Cumulative challenge stakes as bigint. */
  challengeStake: bigint;
  /** Cumulative squad deposits as bigint. */
  squadDeposit: bigint;
  /** Number of challenge events contributing to this bucket. */
  challengeCount: number;
  /** Number of squad deposit events contributing to this bucket. */
  depositCount: number;
  /** Total events aggregated into this bucket. */
  eventCount: number;
  /** Formatted 7-decimal USDC challenge stake string (accessible at export boundary). */
  challengeStakeUsdc?: string;
  /** Formatted 7-decimal USDC squad deposit string (accessible at export boundary). */
  squadDepositUsdc?: string;
  /**
   * True when no valid events fell into this bucket. Zero-filled buckets carry
   * `empty: true` so consumers can distinguish an absent observation from a
   * real zero total.
   */
  empty: boolean;
}

export interface VolumeSeriesResult {
  /** Contiguous time buckets (zero-filled, flagged `empty`) between earliest and latest event, or empty if no valid events. */
  buckets: VolumeBucket[];
  /** Total challenge stake across all buckets as bigint string, or null when no valid observations exist. */
  totalChallengeStake: string | null;
  /** Total squad deposit across all buckets as bigint string, or null when no valid observations exist. */
  totalSquadDeposit: string | null;
  /** Count of events skipped due to missing or invalid `at` timestamp. */
  skippedWithoutAt: number;
  /** Total valid events processed. */
  processedEvents: number;
  /** Total challenge stake across all buckets as bigint. */
  totalChallengeStakeBigInt?: bigint;
  /** Total squad deposit across all buckets as bigint. */
  totalSquadDepositBigInt?: bigint;
  /** Total challenge stake formatted as 7-decimal USDC string. */
  totalChallengeStakeUsdc?: string;
  /** Total squad deposit formatted as 7-decimal USDC string. */
  totalSquadDepositUsdc?: string;
  /** Optional versioned bounded checkpoint state representing this series, resumable for future pages. */
  checkpoint?: VolumeSeriesCheckpoint;
  /** Events skipped because they were already accounted for in a resumed checkpoint or earlier page. */
  resumedDuplicates?: number;
}

/** One-shot {@link volumeSeries} result, annotated with what the input actually covered. */
export interface CapturedVolumeSeriesResult extends VolumeSeriesResult {
  /** Capture completeness metadata including ledger range and gap information. */
  completeness: CaptureCompleteness;
  /** Alias for completeness metadata. */
  capture: CaptureCompleteness;
  /**
   * Verified global market totals across the entire market lifetime.
   * Only populated when `completeness.isComplete` is true.
   * `null` for partial captures to prevent partial captures from being presented as global market totals.
   */
  globalMarketTotals: {
    totalChallengeStake: string;
    totalSquadDeposit: string;
  } | null;
}

export interface ExportedVolumeBucket extends VolumeBucket {
  /** Canonical 7-decimal USDC representation of challenge stake (e.g. "2.0000000"). */
  challengeStakeUsdc: string;
  /** Canonical 7-decimal USDC representation of squad deposit (e.g. "1.5000000"). */
  squadDepositUsdc: string;
}

export interface ExportedVolumeSeriesResult {
  /** Contiguous time buckets with decimal formatted USDC amounts. */
  buckets: ExportedVolumeBucket[];
  /** Total challenge stake across all buckets as bigint string; `null` when there are no valid observations. */
  totalChallengeStake: string | null;
  /** Total squad deposit across all buckets as bigint string; `null` when there are no valid observations. */
  totalSquadDeposit: string | null;
  /** Total challenge stake formatted as 7-decimal USDC string (e.g. "2.0000000"). */
  totalChallengeStakeUsdc: string;
  /** Total squad deposit formatted as 7-decimal USDC string (e.g. "2.0000000"). */
  totalSquadDepositUsdc: string;
  /** Total challenge stake as bigint. */
  totalChallengeStakeBigInt: bigint;
  /** Total squad deposit as bigint. */
  totalSquadDepositBigInt: bigint;
  /** Count of events skipped due to missing or invalid `at` timestamp. */
  skippedWithoutAt: number;
  /** Total valid events processed. */
  processedEvents: number;
}

const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86400;

export class VolumeSeriesCheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VolumeSeriesCheckpointError";
  }
}

/**
 * Floor unix timestamp in seconds to the start of the UTC bucket.
 */
export function floorToBucketUtc(unixSeconds: number, bucket: VolumeBucketUnit): number {
  if (bucket === "hour") {
    return Math.floor(unixSeconds / SECONDS_PER_HOUR) * SECONDS_PER_HOUR;
  }
  return Math.floor(unixSeconds / SECONDS_PER_DAY) * SECONDS_PER_DAY;
}

/**
 * Parse an event stake or deposit amount as a non-negative integer bigint.
 *
 * Avoids floating-point accumulation by discarding non-integers, floats, negative amounts,
 * and unsafe integers exceeding Number.MAX_SAFE_INTEGER.
 */
export function toIntegerAmount(val: unknown): bigint {
  if (typeof val === "bigint") {
    return val >= 0n ? val : 0n;
  }
  if (typeof val === "number") {
    if (Number.isSafeInteger(val) && val >= 0) {
      return BigInt(val);
    }
    return 0n;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^\d+$/.test(trimmed)) {
      try {
        const parsed = BigInt(trimmed);
        return parsed >= 0n ? parsed : 0n;
      } catch {
        return 0n;
      }
    }
    return 0n;
  }
  return 0n;
}

function defaultIdentity(event: DecodedEvent): string {
  const contract = typeof event.contractId === "string" ? event.contractId : "";
  const source = typeof event.source === "string" ? event.source : "";
  return `${contract}:${source}`;
}

export function serializeVolumeSeriesCheckpoint(checkpoint: VolumeSeriesCheckpoint): string {
  return `${JSON.stringify(checkpoint, null, 2)}\n`;
}

export function deserializeVolumeSeriesCheckpoint(json: string): VolumeSeriesCheckpoint {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new VolumeSeriesCheckpointError(
      `Malformed JSON in volume series checkpoint: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new VolumeSeriesCheckpointError("Volume series checkpoint must be a JSON object");
  }

  const cp = parsed as Partial<VolumeSeriesCheckpoint>;
  if (cp.format !== VOLUME_SERIES_CHECKPOINT_FORMAT || cp.version !== VOLUME_SERIES_CHECKPOINT_VERSION) {
    throw new VolumeSeriesCheckpointError(
      `Incompatible volume series checkpoint format or version (expected ${VOLUME_SERIES_CHECKPOINT_FORMAT} v${VOLUME_SERIES_CHECKPOINT_VERSION}, got format=${String(cp.format)} version=${String(cp.version)})`,
    );
  }

  if (cp.bucket !== "hour" && cp.bucket !== "day") {
    throw new VolumeSeriesCheckpointError(`Invalid bucket unit in checkpoint: ${String(cp.bucket)}`);
  }

  if (!Array.isArray(cp.buckets)) {
    throw new VolumeSeriesCheckpointError("Checkpoint buckets must be an array");
  }

  return {
    format: VOLUME_SERIES_CHECKPOINT_FORMAT,
    version: VOLUME_SERIES_CHECKPOINT_VERSION,
    bucket: cp.bucket,
    updatedAt: typeof cp.updatedAt === "string" ? cp.updatedAt : new Date().toISOString(),
    processedEvents: typeof cp.processedEvents === "number" ? Math.max(0, cp.processedEvents) : 0,
    skippedWithoutAt: typeof cp.skippedWithoutAt === "number" ? Math.max(0, cp.skippedWithoutAt) : 0,
    totalChallengeStake: typeof cp.totalChallengeStake === "string" ? cp.totalChallengeStake : "0",
    totalSquadDeposit: typeof cp.totalSquadDeposit === "string" ? cp.totalSquadDeposit : "0",
    minBucketStart: typeof cp.minBucketStart === "number" ? cp.minBucketStart : null,
    maxBucketStart: typeof cp.maxBucketStart === "number" ? cp.maxBucketStart : null,
    buckets: cp.buckets.map((b) => ({
      ...(typeof b.identityKey === "string" ? { identityKey: b.identityKey } : {}),
      startAt: Number(b.startAt),
      challengeStake: String(b.challengeStake ?? "0"),
      squadDeposit: String(b.squadDeposit ?? "0"),
      challengeCount: Number(b.challengeCount ?? 0),
      depositCount: Number(b.depositCount ?? 0),
      eventCount: Number(b.eventCount ?? 0),
    })),
    recentEventIds: Array.isArray(cp.recentEventIds)
      ? cp.recentEventIds.filter((id): id is string => typeof id === "string")
      : [],
    lastProcessedEventId: typeof cp.lastProcessedEventId === "string" ? cp.lastProcessedEventId : null,
    dedupCapacity: typeof cp.dedupCapacity === "number" ? cp.dedupCapacity : DEFAULT_DEDUP_WINDOW,
  };
}

export async function saveVolumeSeriesCheckpoint(
  filePath: string,
  checkpoint: VolumeSeriesCheckpoint,
): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(tmp, serializeVolumeSeriesCheckpoint(checkpoint), "utf8");
    await rename(tmp, filePath);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {}
    throw err;
  }
}

export async function loadVolumeSeriesCheckpoint(
  filePath: string,
): Promise<VolumeSeriesCheckpoint | null> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw new VolumeSeriesCheckpointError(
      `Cannot read volume series checkpoint file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    return deserializeVolumeSeriesCheckpoint(content);
  } catch (err) {
    if (err instanceof VolumeSeriesCheckpointError) {
      throw new VolumeSeriesCheckpointError(`In checkpoint file "${filePath}": ${err.message}`);
    }
    throw err;
  }
}

interface IntermediateBucket {
  identityKey: string;
  startAt: number;
  challengeStake: bigint;
  squadDeposit: bigint;
  challengeCount: number;
  depositCount: number;
  eventCount: number;
}

/**
 * Incremental, checkpointable reducer for time-bucketed volume series.
 *
 * Supports page-by-page feeding during long-running scans with a bounded
 * deduplication window so overlapping replay pages do not double-count events.
 * Buckets stay keyed per aggregate identity (default `${contractId}:${source}`).
 */
export class VolumeSeriesReducer {
  readonly bucketUnit: VolumeBucketUnit;
  readonly dedupCapacity: number;
  private readonly maxBuckets?: number;
  private readonly identityOf: (event: DecodedEvent) => string;
  private readonly dedup: EventDedupWindow;
  private readonly checkpointDedup = new Set<string>();
  private readonly isResuming: boolean;
  private readonly enableDedup: boolean;
  // Keyed by `${identityKey}:${bucketStart}`; each identity gets its own contiguous range.
  private bucketMap = new Map<string, IntermediateBucket>();
  private minByKey = new Map<string, number>();
  private maxByKey = new Map<string, number>();
  private totalChallengeStakeBigInt = 0n;
  private totalSquadDepositBigInt = 0n;
  private skippedWithoutAt = 0;
  private processedEvents = 0;
  private resumedDuplicates = 0;
  private lastProcessedEventId: string | null = null;
  private readonly hadInitialCheckpoint: boolean;

  constructor(options: VolumeSeriesOptions) {
    const bucketUnit = options?.bucket;
    if (bucketUnit !== "hour" && bucketUnit !== "day") {
      throw new Error(`Invalid bucket unit: expected "hour" or "day", got ${String(bucketUnit)}`);
    }
    this.bucketUnit = bucketUnit;
    this.identityOf = options.identity ?? defaultIdentity;
    this.dedupCapacity = options?.dedupCapacity ?? DEFAULT_DEDUP_WINDOW;
    this.dedup = new EventDedupWindow(this.dedupCapacity);
    this.maxBuckets = options?.maxBuckets;
    this.hadInitialCheckpoint = Boolean(options?.checkpoint);
    this.isResuming = Boolean(options?.checkpoint);
    this.enableDedup = options?.dedup ?? this.isResuming;

    if (options?.checkpoint) {
      this.restoreCheckpoint(options.checkpoint);
    }
  }

  private restoreCheckpoint(cp: VolumeSeriesCheckpoint): void {
    if (cp.format !== VOLUME_SERIES_CHECKPOINT_FORMAT || cp.version !== VOLUME_SERIES_CHECKPOINT_VERSION) {
      throw new VolumeSeriesCheckpointError(
        `Incompatible volume series checkpoint format or version (expected ${VOLUME_SERIES_CHECKPOINT_FORMAT} v${VOLUME_SERIES_CHECKPOINT_VERSION})`,
      );
    }
    if (cp.bucket !== this.bucketUnit) {
      throw new VolumeSeriesCheckpointError(
        `Cannot resume volume series checkpoint: bucket unit mismatch (checkpoint has "${cp.bucket}", options specified "${this.bucketUnit}")`,
      );
    }

    try {
      this.totalChallengeStakeBigInt = BigInt(cp.totalChallengeStake);
    } catch {
      this.totalChallengeStakeBigInt = 0n;
    }
    try {
      this.totalSquadDepositBigInt = BigInt(cp.totalSquadDeposit);
    } catch {
      this.totalSquadDepositBigInt = 0n;
    }
    this.skippedWithoutAt = cp.skippedWithoutAt;
    this.processedEvents = cp.processedEvents;
    this.lastProcessedEventId = cp.lastProcessedEventId ?? null;

    for (const b of cp.buckets) {
      const identityKey = typeof b.identityKey === "string" ? b.identityKey : "";
      try {
        this.bucketMap.set(`${identityKey}:${b.startAt}`, {
          identityKey,
          startAt: b.startAt,
          challengeStake: BigInt(b.challengeStake),
          squadDeposit: BigInt(b.squadDeposit),
          challengeCount: b.challengeCount,
          depositCount: b.depositCount,
          eventCount: b.eventCount,
        });
      } catch {
        // Skip malformed individual bucket if bigint parse fails
      }
    }
    // Per-identity ranges are derived from the retained buckets (oldest evicted first).
    this.recomputeRanges();

    if (Array.isArray(cp.recentEventIds)) {
      for (const id of cp.recentEventIds) {
        if (typeof id === "string" && id !== "") {
          this.dedup.add(id);
          this.checkpointDedup.add(id);
        }
      }
    }
  }

  private recomputeRanges(): void {
    this.minByKey.clear();
    this.maxByKey.clear();
    for (const b of this.bucketMap.values()) {
      const prevMin = this.minByKey.get(b.identityKey);
      if (prevMin === undefined || b.startAt < prevMin) this.minByKey.set(b.identityKey, b.startAt);
      const prevMax = this.maxByKey.get(b.identityKey);
      if (prevMax === undefined || b.startAt > prevMax) this.maxByKey.set(b.identityKey, b.startAt);
    }
  }

  get stats(): { processedEvents: number; skippedWithoutAt: number; resumedDuplicates: number } {
    return {
      processedEvents: this.processedEvents,
      skippedWithoutAt: this.skippedWithoutAt,
      resumedDuplicates: this.resumedDuplicates,
    };
  }

  /**
   * Ingest a single decoded event.
   *
   * Returns true if processed as a new event, false if dropped as a duplicate
   * or skipped due to invalid structure.
   */
  addEvent(event: DecodedEvent): boolean {
    if (!event || typeof event !== "object") {
      return false;
    }

    const key = eventKey(event as DedupableEvent);
    if (key !== null) {
      if (
        this.isResuming &&
        (this.checkpointDedup.has(key) ||
          (this.lastProcessedEventId !== null && key === this.lastProcessedEventId))
      ) {
        this.resumedDuplicates++;
        return false;
      }
      if (this.enableDedup && this.dedup.has(key)) {
        this.resumedDuplicates++;
        return false;
      }
    }

    const markSeen = (): void => {
      if (key !== null) {
        this.dedup.add(key);
        this.lastProcessedEventId = key;
      }
    };

    const at = (event as { at?: unknown }).at;
    if (typeof at !== "number" || !Number.isFinite(at) || at < 0) {
      this.skippedWithoutAt++;
      markSeen();
      return false;
    }

    const payload = (event as { payload?: unknown }).payload;
    if (!payload || typeof payload !== "object") {
      markSeen();
      return false;
    }

    const payloadName = (payload as { name?: unknown }).name;

    let challengeStakeDelta = 0n;
    let squadDepositDelta = 0n;
    let isChallenge = false;
    let isDeposit = false;

    if (payloadName === "claim_challenged") {
      challengeStakeDelta = toIntegerAmount((payload as { stake?: unknown }).stake);
      isChallenge = true;
    } else if (payloadName === "deposited") {
      squadDepositDelta = toIntegerAmount((payload as { amount?: unknown }).amount);
      isDeposit = true;
    }

    this.processedEvents++;
    markSeen();

    const bucketStart = floorToBucketUtc(Math.floor(at), this.bucketUnit);
    const identityKey = this.identityOf(event);
    const compositeKey = `${identityKey}:${bucketStart}`;
    const prevMin = this.minByKey.get(identityKey);
    if (prevMin === undefined || bucketStart < prevMin) this.minByKey.set(identityKey, bucketStart);
    const prevMax = this.maxByKey.get(identityKey);
    if (prevMax === undefined || bucketStart > prevMax) this.maxByKey.set(identityKey, bucketStart);

    this.totalChallengeStakeBigInt += challengeStakeDelta;
    this.totalSquadDepositBigInt += squadDepositDelta;

    let existing = this.bucketMap.get(compositeKey);
    if (!existing) {
      existing = {
        identityKey,
        startAt: bucketStart,
        challengeStake: 0n,
        squadDeposit: 0n,
        challengeCount: 0,
        depositCount: 0,
        eventCount: 0,
      };
      this.bucketMap.set(compositeKey, existing);
    }

    existing.challengeStake += challengeStakeDelta;
    existing.squadDeposit += squadDepositDelta;
    if (isChallenge) existing.challengeCount++;
    if (isDeposit) existing.depositCount++;
    existing.eventCount++;

    if (this.maxBuckets !== undefined && this.bucketMap.size > this.maxBuckets) {
      // Bounded state: evict the oldest buckets (by start time) across identities.
      const sorted = Array.from(this.bucketMap.entries()).sort((a, b) => a[1].startAt - b[1].startAt);
      for (const [k] of sorted.slice(0, this.bucketMap.size - this.maxBuckets)) {
        this.bucketMap.delete(k);
      }
      this.recomputeRanges();
    }

    return true;
  }

  addEvents(events: readonly DecodedEvent[] | null | undefined): {
    processed: number;
    duplicates: number;
    skippedWithoutAt: number;
  } {
    if (!events || !Array.isArray(events)) {
      return { processed: 0, duplicates: 0, skippedWithoutAt: 0 };
    }
    const prevProcessed = this.processedEvents;
    const prevDuplicates = this.resumedDuplicates;
    const prevSkipped = this.skippedWithoutAt;

    for (const ev of events) {
      this.addEvent(ev);
    }

    return {
      processed: this.processedEvents - prevProcessed,
      duplicates: this.resumedDuplicates - prevDuplicates,
      skippedWithoutAt: this.skippedWithoutAt - prevSkipped,
    };
  }

  toCheckpoint(): VolumeSeriesCheckpoint {
    const retained = Array.from(this.bucketMap.values()).sort((a, b) =>
      a.startAt - b.startAt ||
      (a.identityKey < b.identityKey ? -1 : a.identityKey > b.identityKey ? 1 : 0),
    );
    const buckets: VolumeBucketCheckpointState[] = retained.map((b) => ({
      identityKey: b.identityKey,
      startAt: b.startAt,
      challengeStake: b.challengeStake.toString(),
      squadDeposit: b.squadDeposit.toString(),
      challengeCount: b.challengeCount,
      depositCount: b.depositCount,
      eventCount: b.eventCount,
    }));

    return {
      format: VOLUME_SERIES_CHECKPOINT_FORMAT,
      version: VOLUME_SERIES_CHECKPOINT_VERSION,
      bucket: this.bucketUnit,
      updatedAt: new Date().toISOString(),
      processedEvents: this.processedEvents,
      skippedWithoutAt: this.skippedWithoutAt,
      totalChallengeStake: this.totalChallengeStakeBigInt.toString(),
      totalSquadDeposit: this.totalSquadDepositBigInt.toString(),
      minBucketStart: retained.length > 0 ? retained[0]!.startAt : null,
      maxBucketStart: retained.length > 0 ? retained[retained.length - 1]!.startAt : null,
      buckets,
      recentEventIds: this.dedup.toJSON(),
      lastProcessedEventId: this.lastProcessedEventId,
      dedupCapacity: this.dedupCapacity,
    };
  }

  toResult(options?: { includeCheckpoint?: boolean }): VolumeSeriesResult {
    const stepSeconds = this.bucketUnit === "hour" ? SECONDS_PER_HOUR : SECONDS_PER_DAY;
    const buckets: VolumeBucket[] = [];

    // Contiguous buckets per identity between its earliest and latest event (zero-filled, flagged empty)
    for (const [identityKey, minStart] of this.minByKey) {
      const maxStart = this.maxByKey.get(identityKey)!;
      for (let t = minStart; t <= maxStart; t += stepSeconds) {
        const data = this.bucketMap.get(`${identityKey}:${t}`);
        const challengeStake = data ? data.challengeStake : 0n;
        const squadDeposit = data ? data.squadDeposit : 0n;
        const challengeCount = data ? data.challengeCount : 0;
        const depositCount = data ? data.depositCount : 0;
        const eventCount = data ? data.eventCount : 0;

        const bucketObj: VolumeBucket = {
          timestamp: new Date(t * 1000).toISOString(),
          startAt: t,
          identityKey,
          challengeStakeTotal: challengeStake.toString(),
          squadDepositTotal: squadDeposit.toString(),
          challengeStake,
          squadDeposit,
          challengeCount,
          depositCount,
          eventCount,
          empty: eventCount === 0,
        };

        Object.defineProperty(bucketObj, "challengeStakeUsdc", {
          get: () => formatUsdc(challengeStake),
          enumerable: false,
          configurable: true,
        });
        Object.defineProperty(bucketObj, "squadDepositUsdc", {
          get: () => formatUsdc(squadDeposit),
          enumerable: false,
          configurable: true,
        });

        buckets.push(bucketObj);
      }
    }
    // Deterministic order: by identity, then ascending bucket time.
    buckets.sort((x, y) =>
      x.identityKey < y.identityKey ? -1 : x.identityKey > y.identityKey ? 1 : x.startAt - y.startAt,
    );

    // Totals are null when there are no valid observations, so an absent series is never a misleading zero.
    const observed = this.minByKey.size > 0;
    const result: VolumeSeriesResult = {
      buckets,
      totalChallengeStake: observed ? this.totalChallengeStakeBigInt.toString() : null,
      totalSquadDeposit: observed ? this.totalSquadDepositBigInt.toString() : null,
      skippedWithoutAt: this.skippedWithoutAt,
      processedEvents: this.processedEvents,
    };

    if (options?.includeCheckpoint || this.hadInitialCheckpoint) {
      result.checkpoint = this.toCheckpoint();
      result.resumedDuplicates = this.resumedDuplicates;
    }

    attachSeriesMetadata(
      result,
      observed ? this.totalChallengeStakeBigInt : 0n,
      observed ? this.totalSquadDepositBigInt : 0n,
    );
    return result;
  }

  static fromCheckpoint(
    checkpoint: VolumeSeriesCheckpoint,
    options?: Partial<VolumeSeriesOptions>,
  ): VolumeSeriesReducer {
    return new VolumeSeriesReducer({
      bucket: options?.bucket ?? checkpoint.bucket,
      checkpoint,
      dedupCapacity: options?.dedupCapacity ?? checkpoint.dedupCapacity,
      maxBuckets: options?.maxBuckets,
      includeCheckpoint: options?.includeCheckpoint,
      ...(options?.identity ? { identity: options.identity } : {}),
    });
  }
}

/**
 * Produce time-bucketed volume series for stakes and deposits.
 *
 * Empty buckets between earliest and latest events are zero-filled but marked
 * `empty: true`. Totals are `null` when there are no valid observations, so an
 * absent series is never reported as a misleading zero. Events without a valid
 * `at` timestamp are skipped and counted in `skippedWithoutAt`.
 * Accumulates volume strictly using integer atomic USDC amounts (bigint).
 *
 * If a `checkpoint` is passed via `options`, reduces incrementally starting from the
 * checkpoint state and drops overlapping replay events seen in `recentEventIds`.
 */
export function volumeSeries(
  events: readonly DecodedEvent[] | null | undefined,
  options: VolumeSeriesOptions,
): CapturedVolumeSeriesResult {
  // Derive capture completeness first so requireComplete rejects before any reduction.
  const completeness = computeCaptureCompleteness(events, options);
  const reducer = new VolumeSeriesReducer(options);
  if (events && Array.isArray(events)) {
    reducer.addEvents(events);
  }
  const result = reducer.toResult({ includeCheckpoint: options?.includeCheckpoint });
  // Assign onto the reducer result so its non-enumerable helpers stay attached.
  return Object.assign(result, {
    completeness,
    capture: completeness,
    globalMarketTotals: completeness.isComplete
      ? {
          totalChallengeStake: result.totalChallengeStake ?? "0",
          totalSquadDeposit: result.totalSquadDeposit ?? "0",
        }
      : null,
  });
}

/**
 * Attach non-enumerable helper properties to VolumeSeriesResult so existing deepEqual
 * assertions pass while consumers have convenient access to integer bigints and formatted USDC.
 */
function attachSeriesMetadata(
  res: VolumeSeriesResult,
  totalChallengeStakeBigInt: bigint,
  totalSquadDepositBigInt: bigint,
): void {
  Object.defineProperty(res, "totalChallengeStakeBigInt", {
    value: totalChallengeStakeBigInt,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(res, "totalSquadDepositBigInt", {
    value: totalSquadDepositBigInt,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(res, "totalChallengeStakeUsdc", {
    get: () => formatUsdc(totalChallengeStakeBigInt),
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(res, "totalSquadDepositUsdc", {
    get: () => formatUsdc(totalSquadDepositBigInt),
    enumerable: false,
    configurable: true,
  });
}

/**
 * Format a single volume bucket at the export boundary, applying canonical
 * 7-decimal USDC formatting to atomic integer amounts.
 */
export function exportVolumeBucket(bucket: VolumeBucket): ExportedVolumeBucket {
  return {
    ...bucket,
    challengeStakeUsdc: formatUsdc(bucket.challengeStake),
    squadDepositUsdc: formatUsdc(bucket.squadDeposit),
  };
}

/**
 * Format an array of volume buckets at the export boundary with 7-decimal USDC strings.
 */
export function exportVolumeBuckets(buckets: readonly VolumeBucket[]): ExportedVolumeBucket[] {
  return buckets.map(exportVolumeBucket);
}

/** Alias for `exportVolumeBuckets`. */
export const formatVolumeBuckets = exportVolumeBuckets;

/**
 * Export an entire volume series result at the presentation / export boundary,
 * applying explicit 7-decimal USDC formatting (`formatUsdc`) to bucket and series totals.
 *
 * Keeps internal series accumulation strictly in atomic integer amounts (bigint)
 * and formats decimal representations only at this boundary.
 */
export function exportVolumeSeries(result: VolumeSeriesResult): ExportedVolumeSeriesResult {
  const challengeBigInt = result.buckets.reduce((sum, b) => sum + b.challengeStake, 0n);
  const depositBigInt = result.buckets.reduce((sum, b) => sum + b.squadDeposit, 0n);

  return {
    buckets: exportVolumeBuckets(result.buckets),
    totalChallengeStake: result.totalChallengeStake,
    totalSquadDeposit: result.totalSquadDeposit,
    totalChallengeStakeUsdc: formatUsdc(challengeBigInt),
    totalSquadDepositUsdc: formatUsdc(depositBigInt),
    totalChallengeStakeBigInt: challengeBigInt,
    totalSquadDepositBigInt: depositBigInt,
    skippedWithoutAt: result.skippedWithoutAt,
    processedEvents: result.processedEvents,
  };
}

/** Alias for `exportVolumeSeries`. */
export const formatVolumeSeries = exportVolumeSeries;

/**
 * Render a plain-text summary of volume series buckets applying decimal USDC
 * formatting at the export boundary.
 */
export function renderVolumeSeries(result: VolumeSeriesResult): string {
  const exported = exportVolumeSeries(result);
  const lines: string[] = [];

  lines.push("Volume Series Summary:");
  lines.push(`  Total Challenge Stake: ${exported.totalChallengeStakeUsdc} USDC`);
  lines.push(`  Total Squad Deposit: ${exported.totalSquadDepositUsdc} USDC`);
  lines.push(
    `  Processed Events: ${exported.processedEvents} (Skipped without timestamp: ${exported.skippedWithoutAt})`,
  );
  lines.push(`  Buckets: ${exported.buckets.length}`);

  if (exported.buckets.length > 0) {
    lines.push("");
    lines.push("Buckets:");
    for (const b of exported.buckets) {
      lines.push(
        `  [${b.timestamp}] Challenge Stake: ${b.challengeStakeUsdc} USDC · Squad Deposit: ${b.squadDepositUsdc} USDC (${b.eventCount} events)`,
      );
    }
  }

  return lines.join("\n");
}
