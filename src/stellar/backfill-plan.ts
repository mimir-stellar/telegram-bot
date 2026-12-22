import { validateLedgerRange } from "./ledger-range.js";

/**
 * Default upper bound on the number of chunks a single backfill plan may
 * contain. Larger requests must be split by the caller instead of allocating
 * an unbounded list of chunks.
 */
export const DEFAULT_MAX_BACKFILL_CHUNKS = 10_000;

export interface BackfillPlanInput {
  /**
   * Inclusive start ledger of the requested range. Must be a safe integer
   * `>= 1`, matching `validateLedgerRange`.
   */
  from: number;
  /**
   * Inclusive end ledger of the requested range. Must be a safe integer
   * `>= 1` and `>= from`, matching `validateLedgerRange`.
   */
  to: number;
  /**
   * Oldest ledger retained by the RPC (inclusive). Must be a safe integer
   * `>= 1`, matching `validateLedgerRange`.
   */
  oldest: number;
  /**
   * Latest ledger available from the RPC (inclusive). Must be a safe integer
   * `>= 1` and `>= oldest`, matching `validateLedgerRange`.
   */
  latest: number;
  /** Maximum number of ledgers per RPC page (safe integer, `>= 1`). */
  maxSpan: number;
  /**
   * Maximum number of chunks this plan may contain (safe integer, `>= 1`).
   * Defaults to `DEFAULT_MAX_BACKFILL_CHUNKS` (10,000). Plans that would
   * exceed this ceiling are rejected before any chunk is allocated.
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
  /** Effective chunk-count ceiling applied to this plan. */
  maxChunks: number;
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

function assertPositiveSafeInteger(
  value: number,
  code: BackfillPlanErrorCode,
  name: string,
): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new BackfillPlanError(
      code,
      `\`${name}\` must be a positive safe integer (got ${value})`,
    );
  }
}

function assertLedgerRange(
  firstLedger: number,
  lastLedger: number,
  code: BackfillPlanErrorCode,
  names: string,
): void {
  try {
    validateLedgerRange({ firstLedger, lastLedger });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new BackfillPlanError(
      code,
      `Invalid ledger bounds (${names}): ${detail}`,
    );
  }
}

/**
 * Split a requested ledger range into RPC-safe chunks that respect the
 * retained ledger window and the maximum page span.
 *
 * All ledger bounds must be safe integers `>= 1`, matching
 * `validateLedgerRange`. The plan is rejected with
 * `MAX_CHUNKS_EXCEEDED` when it would contain more than `maxChunks` chunks
 * (default `DEFAULT_MAX_BACKFILL_CHUNKS`, 10,000). Chunk arithmetic uses
 * `BigInt` so ranges near `Number.MAX_SAFE_INTEGER` stay exact.
 *
 * Ranges older than `oldest` are reported as unreachable rather than
 * silently clamped. Ranges above `latest` are clamped to `latest` since
 * those ledgers have not been produced yet and will be reachable later.
 */
export function planBackfill(input: BackfillPlanInput): BackfillPlan {
  const { from, to, oldest, latest, maxSpan } = input;
  const maxChunks = input.maxChunks ?? DEFAULT_MAX_BACKFILL_CHUNKS;

  assertLedgerRange(from, to, "INVALID_RANGE", "from/to");

  assertLedgerRange(oldest, latest, "INVALID_BOUNDS", "oldest/latest");

  assertPositiveSafeInteger(maxSpan, "INVALID_MAX_SPAN", "maxSpan");
  assertPositiveSafeInteger(maxChunks, "INVALID_MAX_CHUNKS", "maxChunks");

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
      maxChunks,
    };
  }

  const spanStart = BigInt(reachableFrom);
  const spanEnd = BigInt(reachableTo);
  const spanSize = BigInt(maxSpan);
  const totalLedgers = spanEnd - spanStart + 1n;
  const requiredChunks = (totalLedgers + spanSize - 1n) / spanSize;

  if (requiredChunks > BigInt(maxChunks)) {
    throw new BackfillPlanError(
      "MAX_CHUNKS_EXCEEDED",
      `Backfill plan requires ${requiredChunks} chunks, exceeding maxChunks (${maxChunks})`,
    );
  }

  const chunks: LedgerChunk[] = [];
  for (let cursor = spanStart; cursor <= spanEnd; cursor += spanSize) {
    const chunkEnd =
      cursor + spanSize - 1n > spanEnd ? spanEnd : cursor + spanSize - 1n;
    const chunkFrom = Number(cursor);
    const chunkTo = Number(chunkEnd);
    chunks.push({ from: chunkFrom, to: chunkTo, count: chunkTo - chunkFrom + 1 });
  }

  return {
    chunks,
    unreachable,
    requested: { from, to },
    reachable: { from: reachableFrom, to: reachableTo },
    maxSpan,
    maxChunks,
  };
}

/**
 * Format a backfill plan for CLI output. Returns a human-readable
 * multi-line string summarizing the plan.
 */
export function describePlan(plan: BackfillPlan): string {
  const lines: string[] = [];
  const { requested, reachable, chunks, unreachable, maxSpan, maxChunks } = plan;

  lines.push(`Backfill plan for ledgers ${requested.from}..${requested.to}`);
  lines.push(`  max span: ${maxSpan}`);
  lines.push(`  max chunks: ${maxChunks}`);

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
