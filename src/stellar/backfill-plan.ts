import { validateLedgerRange } from "./ledger-range.js";

/**
 * Default upper bound on the number of chunks a single backfill plan may emit.
 * Prevents unbounded memory growth when a wide range is combined with a small
 * `maxSpan` (e.g. millions of ledgers with `maxSpan: 1`).
 */
export const DEFAULT_MAX_BACKFILL_CHUNKS = 10_000;

export interface BackfillPlanInput {
  /** Inclusive start ledger of the requested range (safe integer >= 1). */
  from: number;
  /** Inclusive end ledger of the requested range (safe integer >= 1). */
  to: number;
  /** Oldest ledger retained by the RPC (inclusive, safe integer >= 1). */
  oldest: number;
  /** Latest ledger available from the RPC (inclusive, safe integer >= 1). */
  latest: number;
  /** Maximum number of ledgers per RPC page (positive safe integer). */
  maxSpan: number;
  /**
   * Maximum chunks allowed in the returned plan (positive safe integer).
   * Defaults to {@link DEFAULT_MAX_BACKFILL_CHUNKS} (`10_000`).
   */
  maxChunks?: number;
}

export interface LedgerChunk {
  /** Inclusive start ledger of this chunk. */
  from: number;
  /** Inclusive end ledger of this chunk. */
  to: number;
  /** Number of ledgers covered by this chunk (`to - from + 1`). */
  count: number;
}

export interface UnreachableRange {
  /** Inclusive start ledger of the unreachable range. */
  from: number;
  /** Inclusive end ledger of the unreachable range. */
  to: number;
  /** Number of ledgers covered by this range (`to - from + 1`). */
  count: number;
  /** Human-readable reason the range cannot be recovered. */
  reason: string;
}

export interface BackfillPlan {
  /** Ordered, contiguous, non-overlapping chunks covering the reachable range. */
  chunks: LedgerChunk[];
  /** Ranges that fall outside the retained window and cannot be recovered. */
  unreachable: UnreachableRange[];
  /** Requested range, echoed for convenience. */
  requested: { from: number; to: number };
  /** Resolved reachable range (clamped to the retained window), or null if none. */
  reachable: { from: number; to: number } | null;
  /** Effective max span used to build chunks. */
  maxSpan: number;
}

export type BackfillPlanErrorCode =
  | "INVALID_RANGE"
  | "INVALID_BOUNDS"
  | "INVALID_MAX_SPAN"
  | "INVALID_MAX_CHUNKS"
  | "MAX_CHUNKS_EXCEEDED";

export class BackfillPlanError extends Error {
  readonly code: BackfillPlanErrorCode;

  constructor(code: BackfillPlanErrorCode, message: string) {
    super(message);
    this.name = "BackfillPlanError";
    this.code = code;
  }
}

function isSafePositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function assertValidLedgerBounds(
  firstLedger: number,
  lastLedger: number,
  code: "INVALID_RANGE" | "INVALID_BOUNDS",
  names: [string, string],
): void {
  try {
    validateLedgerRange({ firstLedger, lastLedger });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new BackfillPlanError(
      code,
      `\`${names[0]}\` and \`${names[1]}\` must be safe integers >= 1 with ${names[0]} <= ${names[1]} ` +
        `(got ${names[0]}=${firstLedger}, ${names[1]}=${lastLedger}): ${detail}`,
    );
  }
}

/**
 * Split a requested ledger range into RPC-safe chunks that respect the
 * retained ledger window, safe-integer ledger bounds (aligned with
 * {@link validateLedgerRange}, where ledger sequence numbers start at 1),
 * the maximum page span, and a ceiling on emitted chunks (`maxChunks`,
 * defaulting to {@link DEFAULT_MAX_BACKFILL_CHUNKS}).
 *
 * Ranges older than `oldest` are reported as unreachable rather than
 * silently clamped. Ranges above `latest` are clamped to `latest` since
 * those ledgers have not been produced yet and will be reachable later.
 */
export function planBackfill(input: BackfillPlanInput): BackfillPlan {
  const { from, to, oldest, latest, maxSpan } = input;
  const maxChunks = input.maxChunks ?? DEFAULT_MAX_BACKFILL_CHUNKS;

  assertValidLedgerBounds(from, to, "INVALID_RANGE", ["from", "to"]);
  assertValidLedgerBounds(oldest, latest, "INVALID_BOUNDS", ["oldest", "latest"]);

  if (!isSafePositiveInteger(maxSpan)) {
    throw new BackfillPlanError(
      "INVALID_MAX_SPAN",
      `\`maxSpan\` must be a positive safe integer (got ${maxSpan})`,
    );
  }

  if (!isSafePositiveInteger(maxChunks)) {
    throw new BackfillPlanError(
      "INVALID_MAX_CHUNKS",
      `\`maxChunks\` must be a positive safe integer (got ${maxChunks})`,
    );
  }

  const unreachable: UnreachableRange[] = [];

  // Report any portion of the requested range that predates the retained window.
  if (from < oldest) {
    const unreachableTo = Math.min(to, oldest - 1);
    unreachable.push({
      from,
      to: unreachableTo,
      count: unreachableTo - from + 1,
      reason: `range predates the oldest retained ledger (${oldest})`,
    });
  }

  // Clamp the reachable range to the retained window [oldest, latest].
  const reachableFrom = Math.max(from, oldest);
  const reachableTo = Math.min(to, latest);

  if (reachableFrom > reachableTo) {
    return {
      chunks: [],
      unreachable,
      requested: { from, to },
      reachable: null,
      maxSpan,
    };
  }

  // Check chunk count with exact BigInt math before allocating any chunks.
  const reachableFromBig = BigInt(reachableFrom);
  const reachableToBig = BigInt(reachableTo);
  const maxSpanBig = BigInt(maxSpan);
  const reachableLedgers = reachableToBig - reachableFromBig + 1n;
  const requiredChunks = (reachableLedgers + maxSpanBig - 1n) / maxSpanBig;

  if (requiredChunks > BigInt(maxChunks)) {
    throw new BackfillPlanError(
      "MAX_CHUNKS_EXCEEDED",
      `backfill plan for ledgers ${reachableFrom}..${reachableTo} with maxSpan=${maxSpan} ` +
        `requires ${requiredChunks.toString()} chunk(s), exceeding maxChunks=${maxChunks}`,
    );
  }

  const chunks: LedgerChunk[] = [];
  for (let cursor = reachableFromBig; cursor <= reachableToBig; cursor += maxSpanBig) {
    const chunkEnd = cursor + maxSpanBig - 1n;
    const chunkToBig = chunkEnd < reachableToBig ? chunkEnd : reachableToBig;
    chunks.push({
      from: Number(cursor),
      to: Number(chunkToBig),
      count: Number(chunkToBig - cursor + 1n),
    });
  }

  return {
    chunks,
    unreachable,
    requested: { from, to },
    reachable: { from: reachableFrom, to: reachableTo },
    maxSpan,
  };
}

/**
 * Format a backfill plan for CLI output. Returns a human-readable
 * multi-line string summarizing the plan.
 */
export function describePlan(plan: BackfillPlan): string {
  const lines: string[] = [];
  const { requested, reachable, chunks, unreachable, maxSpan } = plan;

  lines.push(`Backfill plan for ledgers ${requested.from}..${requested.to}`);
  lines.push(`  max span: ${maxSpan}`);

  if (reachable) {
    const total = reachable.to - reachable.from + 1;
    lines.push(
      `  reachable: ${reachable.from}..${reachable.to} (${total} ledgers, ${chunks.length} chunk(s))`,
    );
  } else {
    lines.push(`  reachable: none`);
  }

  if (chunks.length > 0) {
    lines.push(`  chunks:`);
    for (const chunk of chunks) {
      lines.push(`    - ${chunk.from}..${chunk.to} (${chunk.count} ledgers)`);
    }
  }

  if (unreachable.length > 0) {
    lines.push(`  unreachable:`);
    for (const range of unreachable) {
      lines.push(`    - ${range.from}..${range.to} (${range.count} ledgers): ${range.reason}`);
    }
  }

  return lines.join("\n");
}
