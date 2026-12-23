import { createReadStream, readFileSync } from "node:fs";

import { isDirectExecution } from "./cli.js";

export const SCAN_DIFF_SCHEMA_VERSION = 1;

import { eventKey, type DedupableEvent } from "./dedup.js";
import {
  DEFAULT_JSONL_CHUNK_BYTES,
  DEFAULT_MAX_JSONL_LINE_BYTES,
  DEFAULT_MAX_SCAN_DIFF_BUFFERED_EVENTS,
  ScanDiffMemoryLimitError,
  ScanDiffRecordError,
  streamScanJsonlEvents,
  type StreamedScanJsonlEvent,
} from "./stellar/jsonl-stream.js";

export interface ScanEvent {
  id?: string;
  eventId?: string;
  ledger: number;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ScanReport {
  events?: ScanEvent[];
  [code: string]: unknown;
}

export type FieldDiff = {
  field: string;
  before: unknown;
  after: unknown;
};

export type EventDiff = {
  /** Canonical event identity (derived via `eventKey`). */
  id: string;
  ledger: number;
  status: "added" | "removed" | "changed";
  fields?: FieldDiff[];
};

export interface ScanDiffSummary {
  beforeEvents: number;
  afterEvents: number;
  added: number;
  removed: number;
  changed: number;
  unchanged: number;
  peakBufferedEvents: number;
}

export interface ScanDiffResult {
  format: "mimir-scan-diff";
  version: 1;
  mode: "json" | "jsonl";
  summary: ScanDiffSummary;
  diffs: EventDiff[];
}

export interface StreamDiffJsonlOptions {
  maxBufferedEvents?: number;
  maxLineBytes?: number;
  beforeSource?: string;
  afterSource?: string;
}

export const EXIT_IDENTICAL = 0;
export const EXIT_DIFFERENCES = 1;
export const EXIT_ERROR = 2;

const BIGINT_REGEX = /^-?\d+$/;

function isBigIntString(value: unknown): value is string {
  return typeof value === "string" && BIGINT_REGEX.test(value);
}

function normalizeValue(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(normalizeValue);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = normalizeValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (isBigIntString(a) && isBigIntString(b)) {
    try {
      return BigInt(a) === BigInt(b);
    } catch {
      return false;
    }
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    return a.every((item, i) => valuesEqual(item, b[i]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const aKeys = Object.keys(a as Record<string, unknown>).sort();
    const bKeys = Object.keys(b as Record<string, unknown>).sort();
    if (aKeys.length !== bKeys.length) {
      return false;
    }
    for (let i = 0; i < aKeys.length; i++) {
      if (aKeys[i] !== bKeys[i]) {
        return false;
      }
    }
    return aKeys.every((key) =>
      valuesEqual(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      ),
    );
  }
  return false;
}

function comparePayloads(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): FieldDiff[] {
  const a = normalizeValue(before ?? {}) as Record<string, unknown>;
  const b = normalizeValue(after ?? {}) as Record<string, unknown>;
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort();
  const diffs: FieldDiff[] = [];
  for (const key of keys) {
    const hasA = Object.prototype.hasOwnProperty.call(a, key);
    const hasB = Object.prototype.hasOwnProperty.call(b, key);
    if (!hasA) {
      diffs.push({ field: key, before: undefined, after: b[key] });
    } else if (!hasB) {
      diffs.push({ field: key, before: a[key], after: undefined });
    } else if (!valuesEqual(a[key], b[key])) {
      diffs.push({ field: key, before: a[key], after: b[key] });
    }
  }
  return diffs;
}

function compareEventRecords(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): FieldDiff[] {
  const diffs: FieldDiff[] = [];
  for (const metaField of ["source", "contractId", "eventType", "version"] as const) {
    const a = before[metaField];
    const b = after[metaField];
    if ((a !== undefined || b !== undefined) && !valuesEqual(a, b)) {
      diffs.push({ field: metaField, before: a, after: b });
    }
  }
  const beforePayload =
    before.payload && typeof before.payload === "object" && !Array.isArray(before.payload)
      ? (before.payload as Record<string, unknown>)
      : undefined;
  const afterPayload =
    after.payload && typeof after.payload === "object" && !Array.isArray(after.payload)
      ? (after.payload as Record<string, unknown>)
      : undefined;
  diffs.push(...comparePayloads(beforePayload, afterPayload));
  return diffs;
}

function sortEventDiffs(diffs: EventDiff[]): EventDiff[] {
  diffs.sort((a, b) => {
    if (a.ledger !== b.ledger) {
      return a.ledger - b.ledger;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return diffs;
}

function resolveReportEventKey(ev: ScanEvent | null | undefined): string | null {
  if (!ev || typeof ev !== "object") return null;
  return eventKey(ev as DedupableEvent);
}

function isValidLedger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function indexReportEvents(
  report: ScanReport,
  label: "before" | "after",
): Map<string, ScanEvent> {
  const events = Array.isArray(report.events) ? report.events : [];
  const indexed = new Map<string, ScanEvent>();
  for (let index = 0; index < events.length; index += 1) {
    const ev = events[index] as ScanEvent | null | undefined;
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
      throw new Error(`Invalid event in ${label} report at index ${index}: expected an object`);
    }
    const key = resolveReportEventKey(ev);
    if (key === null) {
      throw new Error(
        `Missing or invalid event id in ${label} report at index ${index}: expected a non-empty id/eventId or txHash+topic`,
      );
    }
    if (!isValidLedger(ev.ledger)) {
      throw new Error(
        `Invalid ledger for event ${JSON.stringify(key)} in ${label} report at index ${index}: missing or non-numeric (expected a non-negative safe integer)`,
      );
    }
    if (indexed.has(key)) {
      throw new Error(
        `Duplicate event id ${JSON.stringify(key)} in ${label} report at index ${index}`,
      );
    }
    indexed.set(key, ev);
  }
  return indexed;
}

export function diffScans(
  beforeReport: ScanReport,
  afterReport: ScanReport,
): EventDiff[] {
  const beforeMap = indexReportEvents(beforeReport, "before");
  const afterMap = indexReportEvents(afterReport, "after");

  const diffs: EventDiff[] = [];
  const allIds = Array.from(new Set([...beforeMap.keys(), ...afterMap.keys()]));
  for (const id of allIds) {
    const before = beforeMap.get(id);
    const after = afterMap.get(id);
    if (!before && after) {
      diffs.push({ id, ledger: after.ledger, status: "added" });
    } else if (before && !after) {
      diffs.push({ id, ledger: before.ledger, status: "removed" });
    } else if (before && after) {
      const fields = compareEventRecords(before, after);
      if (fields.length > 0) {
        diffs.push({
          id,
          ledger: after.ledger,
          status: "changed",
          fields,
        });
      }
    }
  }

  return sortEventDiffs(diffs);
}

function diffBucketMaps(
  beforeBucket: Map<string, StreamedScanJsonlEvent>,
  afterBucket: Map<string, StreamedScanJsonlEvent>,
  outDiffs: EventDiff[],
  counters: { added: number; removed: number; changed: number; unchanged: number },
): void {
  const keys = Array.from(new Set([...beforeBucket.keys(), ...afterBucket.keys()])).sort();
  for (const key of keys) {
    const before = beforeBucket.get(key);
    const after = afterBucket.get(key);
    if (!before && after) {
      outDiffs.push({ id: key, ledger: after.ledger, status: "added" });
      counters.added += 1;
    } else if (before && !after) {
      outDiffs.push({ id: key, ledger: before.ledger, status: "removed" });
      counters.removed += 1;
    } else if (before && after) {
      const fields = compareEventRecords(before.event, after.event);
      if (fields.length > 0) {
        outDiffs.push({
          id: key,
          ledger: after.ledger,
          status: "changed",
          fields,
        });
        counters.changed += 1;
      } else {
        counters.unchanged += 1;
      }
    }
  }
}

function assertPositiveInt(value: number, name: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

class PeekableEventStream {
  private readonly iter: AsyncIterator<StreamedScanJsonlEvent>;
  private buffered: StreamedScanJsonlEvent | null = null;
  private done = false;
  lastLedger = -1;
  count = 0;

  constructor(gen: AsyncGenerator<StreamedScanJsonlEvent, void, unknown>) {
    this.iter = gen[Symbol.asyncIterator]();
  }

  async peek(): Promise<StreamedScanJsonlEvent | null> {
    if (this.buffered !== null) return this.buffered;
    if (this.done) return null;
    const next = await this.iter.next();
    if (next.done) {
      this.done = true;
      return null;
    }
    this.buffered = next.value;
    return this.buffered;
  }

  async take(): Promise<StreamedScanJsonlEvent | null> {
    const item = await this.peek();
    if (item === null) return null;
    this.buffered = null;
    this.count += 1;
    return item;
  }

  async close(): Promise<void> {
    if (!this.done && typeof this.iter.return === "function") {
      this.done = true;
      await this.iter.return();
    }
  }
}

/**
 * Stream and diff two JSONL captures with bounded memory, keyed by canonical
 * {@link eventKey}.
 *
 * For monotonic ledger-ordered archives (the standard capture order), both
 * streams advance ledger-by-ledger so only one ledger's events are held in
 * memory at a time. If an archive contains out-of-order ledgers, it falls back
 * to a bounded in-memory map capped at `maxBufferedEvents` and throws
 * {@link ScanDiffMemoryLimitError} if that bound is exceeded.
 */
export async function streamDiffJsonlStreams(
  beforeChunks: AsyncIterable<Buffer | Uint8Array | string>,
  afterChunks: AsyncIterable<Buffer | Uint8Array | string>,
  options: StreamDiffJsonlOptions = {},
): Promise<ScanDiffResult> {
  const maxBufferedEvents = assertPositiveInt(
    options.maxBufferedEvents ?? DEFAULT_MAX_SCAN_DIFF_BUFFERED_EVENTS,
    "maxBufferedEvents",
  );
  const maxLineBytes = assertPositiveInt(
    options.maxLineBytes ?? DEFAULT_MAX_JSONL_LINE_BYTES,
    "maxLineBytes",
  );

  const beforeStream = new PeekableEventStream(
    streamScanJsonlEvents(beforeChunks, {
      maxLineBytes,
      ...(options.beforeSource !== undefined ? { source: options.beforeSource } : {}),
    }),
  );
  const afterStream = new PeekableEventStream(
    streamScanJsonlEvents(afterChunks, {
      maxLineBytes,
      ...(options.afterSource !== undefined ? { source: options.afterSource } : {}),
    }),
  );

  const diffs: EventDiff[] = [];
  const counters = { added: 0, removed: 0, changed: 0, unchanged: 0 };
  let peakBufferedEvents = 0;

  const duplicateKeyError = (
    item: StreamedScanJsonlEvent,
    source: string | undefined,
  ): ScanDiffRecordError =>
    new ScanDiffRecordError(
      `duplicate event id ${JSON.stringify(item.key)}`,
      item.lineNumber,
      source,
    );

  const checkBufferBound = (liveCount: number) => {
    if (liveCount > peakBufferedEvents) peakBufferedEvents = liveCount;
    if (liveCount > maxBufferedEvents) {
      throw new ScanDiffMemoryLimitError(maxBufferedEvents, liveCount);
    }
  };

  try {
    let unsortedMode = false;
    const unsortedBefore = new Map<string, StreamedScanJsonlEvent>();
    const unsortedAfter = new Map<string, StreamedScanJsonlEvent>();

    while (true) {
      const bHead = await beforeStream.peek();
      const aHead = await afterStream.peek();
      if (bHead === null && aHead === null) break;

      if (!unsortedMode) {
        const bOutOfOrder = bHead !== null && bHead.ledger < beforeStream.lastLedger;
        const aOutOfOrder = aHead !== null && aHead.ledger < afterStream.lastLedger;
        if (bOutOfOrder || aOutOfOrder) {
          unsortedMode = true;
        }
      }

      if (unsortedMode) {
        if (bHead !== null) {
          const item = (await beforeStream.take())!;
          if (unsortedBefore.has(item.key)) {
            throw duplicateKeyError(item, options.beforeSource);
          }
          unsortedBefore.set(item.key, item);
        }
        if (aHead !== null) {
          const item = (await afterStream.take())!;
          if (unsortedAfter.has(item.key)) {
            throw duplicateKeyError(item, options.afterSource);
          }
          unsortedAfter.set(item.key, item);
        }
        checkBufferBound(unsortedBefore.size + unsortedAfter.size);
        continue;
      }

      const targetLedger =
        bHead !== null && aHead !== null
          ? Math.min(bHead.ledger, aHead.ledger)
          : (bHead?.ledger ?? aHead!.ledger);

      const beforeBucket = new Map<string, StreamedScanJsonlEvent>();
      const afterBucket = new Map<string, StreamedScanJsonlEvent>();

      while (true) {
        const nextB = await beforeStream.peek();
        if (nextB === null || nextB.ledger !== targetLedger) break;
        const item = (await beforeStream.take())!;
        beforeStream.lastLedger = item.ledger;
        if (beforeBucket.has(item.key)) {
          throw duplicateKeyError(item, options.beforeSource);
        }
        beforeBucket.set(item.key, item);
        checkBufferBound(beforeBucket.size + afterBucket.size);
      }

      while (true) {
        const nextA = await afterStream.peek();
        if (nextA === null || nextA.ledger !== targetLedger) break;
        const item = (await afterStream.take())!;
        afterStream.lastLedger = item.ledger;
        if (afterBucket.has(item.key)) {
          throw duplicateKeyError(item, options.afterSource);
        }
        afterBucket.set(item.key, item);
        checkBufferBound(beforeBucket.size + afterBucket.size);
      }

      // Check whether either stream immediately regresses below targetLedger.
      // If not, flush this ledger bucket now and release its memory.
      const nextB = await beforeStream.peek();
      const nextA = await afterStream.peek();
      if (
        (nextB !== null && nextB.ledger < targetLedger) ||
        (nextA !== null && nextA.ledger < targetLedger)
      ) {
        unsortedMode = true;
        for (const [k, v] of beforeBucket) {
          if (unsortedBefore.has(k)) {
            throw duplicateKeyError(v, options.beforeSource);
          }
          unsortedBefore.set(k, v);
        }
        for (const [k, v] of afterBucket) {
          if (unsortedAfter.has(k)) {
            throw duplicateKeyError(v, options.afterSource);
          }
          unsortedAfter.set(k, v);
        }
        checkBufferBound(unsortedBefore.size + unsortedAfter.size);
      } else {
        diffBucketMaps(beforeBucket, afterBucket, diffs, counters);
      }
    }

    if (unsortedMode) {
      diffBucketMaps(unsortedBefore, unsortedAfter, diffs, counters);
      sortEventDiffs(diffs);
    }

    return {
      format: "mimir-scan-diff",
      version: 1,
      mode: "jsonl",
      summary: {
        beforeEvents: beforeStream.count,
        afterEvents: afterStream.count,
        added: counters.added,
        removed: counters.removed,
        changed: counters.changed,
        unchanged: counters.unchanged,
        peakBufferedEvents,
      },
      diffs,
    };
  } finally {
    await beforeStream.close();
    await afterStream.close();
  }
}

export async function streamDiffJsonlFiles(
  beforePath: string,
  afterPath: string,
  options: StreamDiffJsonlOptions = {},
): Promise<ScanDiffResult> {
  const beforeChunks = createReadStream(beforePath, { highWaterMark: DEFAULT_JSONL_CHUNK_BYTES });
  const afterChunks = createReadStream(afterPath, { highWaterMark: DEFAULT_JSONL_CHUNK_BYTES });
  return streamDiffJsonlStreams(beforeChunks, afterChunks, {
    ...options,
    beforeSource: options.beforeSource ?? beforePath,
    afterSource: options.afterSource ?? afterPath,
  });
}

export function formatDiffs(diffs: EventDiff[]): string {
  if (diffs.length === 0) {
    return "No differences.\n";
  }
  const lines: string[] = [];
  for (const d of diffs) {
    lines.push(`[${d.status.toUpperCase()}] ledger=${d.ledger} id=${d.id}`);
    if (d.fields && d.fields.length > 0) {
      for (const f of d.fields) {
        lines.push(
          `  ${f.field}: ${formatValue(f.before)} -> ${formatValue(f.after)}`,
        );
      }
    }
  }
  return lines.join("\n") + "\n";
}

/**
 * Render diffs as the versioned JSON document described by
 * docs/schemas/scan-diff.schema.json. A field side that is `undefined` (absent
 * from that report) is omitted, while a real `null` is kept.
 *
 * When `extra` metadata (such as streaming `mode` and `summary`) is supplied,
 * those fields are included as schema-compatible additions alongside the
 * required `schemaVersion`, `before`, `after`, and `diffs` properties.
 */
export function formatDiffsJson(
  diffs: EventDiff[],
  paths: { before: string; after: string },
  extra?: { mode?: "json" | "jsonl"; summary?: ScanDiffSummary },
): string {
  const doc: Record<string, unknown> = {
    schemaVersion: SCAN_DIFF_SCHEMA_VERSION,
    before: paths.before,
    after: paths.after,
    ...(extra?.mode !== undefined ? { mode: extra.mode } : {}),
    ...(extra?.summary !== undefined ? { summary: extra.summary } : {}),
    diffs,
  };
  return (
    JSON.stringify(
      doc,
      (_key, value) => (typeof value === "bigint" ? value.toString() : value),
      2,
    ) + "\n"
  );
}

export function formatDiffJson(result: ScanDiffResult): string {
  return `${JSON.stringify(normalizeValue(result), null, 2)}\n`;
}

function formatValue(value: unknown): string {
  if (value === undefined) {
    return "<undefined>";
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(normalizeValue(value));
  } catch {
    return String(value);
  }
}

function parseReport(raw: string, label: string): ScanReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label}: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid report in ${label}: expected an object`);
  }
  const report = parsed as ScanReport;
  if (report.events !== undefined && !Array.isArray(report.events)) {
    throw new Error(`Invalid report in ${label}: "events" must be an array`);
  }
  return report;
}

interface ParsedCliArgs {
  beforePath: string;
  afterPath: string;
  json: boolean;
  jsonl: boolean;
  maxBufferedEvents?: number;
  maxLineBytes?: number;
}

const USAGE_LINE = "Usage: scan-diff <before.json> <after.json> [--json]\n";

function isJsonlPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".jsonl") || lower.endsWith(".ndjson");
}

function parseCliArgs(argv: string[]): ParsedCliArgs {
  const positional: string[] = [];
  let json = false;
  let jsonl = false;
  let maxBufferedEvents: number | undefined;
  let maxLineBytes: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--jsonl") {
      jsonl = true;
    } else if (arg === "--max-buffered-events") {
      const next = argv[i + 1];
      if (!next || !/^\d+$/.test(next)) {
        throw new Error("--max-buffered-events requires a positive integer");
      }
      maxBufferedEvents = assertPositiveInt(Number(next), "--max-buffered-events");
      i += 1;
    } else if (arg === "--max-line-bytes") {
      const next = argv[i + 1];
      if (!next || !/^\d+$/.test(next)) {
        throw new Error("--max-line-bytes requires a positive integer");
      }
      maxLineBytes = assertPositiveInt(Number(next), "--max-line-bytes");
      i += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(USAGE_LINE.trimEnd());
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 2) {
    throw new Error(USAGE_LINE.trimEnd());
  }

  const [beforePath, afterPath] = positional as [string, string];
  return {
    beforePath,
    afterPath,
    json,
    jsonl: jsonl || isJsonlPath(beforePath) || isJsonlPath(afterPath),
    ...(maxBufferedEvents !== undefined ? { maxBufferedEvents } : {}),
    ...(maxLineBytes !== undefined ? { maxLineBytes } : {}),
  };
}

export async function runScanDiffCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  let parsedArgs: ParsedCliArgs;
  try {
    parsedArgs = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return EXIT_ERROR;
  }

  if (parsedArgs.jsonl) {
    try {
      const result = await streamDiffJsonlFiles(parsedArgs.beforePath, parsedArgs.afterPath, {
        ...(parsedArgs.maxBufferedEvents !== undefined
          ? { maxBufferedEvents: parsedArgs.maxBufferedEvents }
          : {}),
        ...(parsedArgs.maxLineBytes !== undefined ? { maxLineBytes: parsedArgs.maxLineBytes } : {}),
      });
      process.stdout.write(
        parsedArgs.json
          ? formatDiffsJson(
              result.diffs,
              { before: parsedArgs.beforePath, after: parsedArgs.afterPath },
              { mode: "jsonl", summary: result.summary },
            )
          : formatDiffs(result.diffs),
      );
      return result.diffs.length === 0 ? EXIT_IDENTICAL : EXIT_DIFFERENCES;
    } catch (err) {
      process.stderr.write(`${(err as Error).message}\n`);
      return EXIT_ERROR;
    }
  }
  let beforeReport: ScanReport;
  let afterReport: ScanReport;
  try {
    beforeReport = parseReport(readFileSync(parsedArgs.beforePath, "utf8"), parsedArgs.beforePath);
    afterReport = parseReport(readFileSync(parsedArgs.afterPath, "utf8"), parsedArgs.afterPath);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return EXIT_ERROR;
  }

  let diffs: EventDiff[];
  try {
    diffs = diffScans(beforeReport, afterReport);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return EXIT_ERROR;
  }
  process.stdout.write(
    parsedArgs.json
      ? formatDiffsJson(diffs, { before: parsedArgs.beforePath, after: parsedArgs.afterPath })
      : formatDiffs(diffs),
  );
  return diffs.length === 0 ? EXIT_IDENTICAL : EXIT_DIFFERENCES;
}

export function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  return runScanDiffCli(argv);
}

if (isDirectExecution(import.meta.url)) {
  process.exitCode = await runScanDiffCli();
}
