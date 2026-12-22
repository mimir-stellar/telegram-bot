/**
 * Side-effect-free bounded JSONL line & event streaming utilities.
 *
 * Kept separate from `events.ts` / `config.ts` so offline tools such as
 * `scan-diff-cli` can stream JSONL captures without loading `.env` or RPC
 * dependencies. Re-exported from `scan-jsonl.ts`.
 */

import { eventKey, type DedupableEvent } from "../dedup.js";

/** Default maximum byte length of a single JSONL record (excluding line ending). */
export const DEFAULT_MAX_JSONL_LINE_BYTES = 64 * 1024; // 64 KiB

/** Default chunk size in bytes when streaming JSONL files from disk. */
export const DEFAULT_JSONL_CHUNK_BYTES = 64 * 1024; // 64 KiB

/** Default cap on simultaneously buffered events during streaming JSONL diff. */
export const DEFAULT_MAX_SCAN_DIFF_BUFFERED_EVENTS = 10_000;

export const ARCHIVE_SCHEMA_FORMAT = "mimir-event-archive" as const;
export const SCAN_JSONL_SCHEMA_FORMAT = "mimir-scan-jsonl" as const;
export const DEFAULT_ARCHIVE_SCHEMA_VERSION = 1 as const;
export const SUPPORTED_ARCHIVE_READER_VERSIONS: readonly number[] = Object.freeze([1]);
export const SUPPORTED_ARCHIVE_WRITER_VERSIONS: readonly number[] = Object.freeze([1]);

export type ArchiveSchemaErrorCode =
  | "UNSUPPORTED_SCHEMA_VERSION"
  | "INVALID_SCHEMA_VERSION"
  | "INCOMPATIBLE_SCHEMA_FORMAT"
  | "MISSING_SCHEMA_VERSION"
  | "NO_MUTUAL_SCHEMA_VERSION";

export class UnsupportedArchiveSchemaError extends Error {
  readonly code: ArchiveSchemaErrorCode;
  readonly foundVersion: unknown;
  readonly supportedVersions: readonly number[];

  constructor(params: {
    code: ArchiveSchemaErrorCode;
    message: string;
    foundVersion?: unknown;
    supportedVersions?: readonly number[];
  }) {
    super(params.message);
    this.name = "UnsupportedArchiveSchemaError";
    this.code = params.code;
    this.foundVersion = params.foundVersion;
    this.supportedVersions = params.supportedVersions ?? SUPPORTED_ARCHIVE_READER_VERSIONS;
  }
}

export interface ArchiveSchemaCapabilities {
  archiveFormat: typeof ARCHIVE_SCHEMA_FORMAT;
  jsonlFormat: typeof SCAN_JSONL_SCHEMA_FORMAT;
  readerVersions: readonly number[];
  writerVersions: readonly number[];
  defaultWriterVersion: number;
}

export function getSupportedArchiveSchemaVersions(): ArchiveSchemaCapabilities {
  return {
    archiveFormat: ARCHIVE_SCHEMA_FORMAT,
    jsonlFormat: SCAN_JSONL_SCHEMA_FORMAT,
    readerVersions: SUPPORTED_ARCHIVE_READER_VERSIONS,
    writerVersions: SUPPORTED_ARCHIVE_WRITER_VERSIONS,
    defaultWriterVersion: DEFAULT_ARCHIVE_SCHEMA_VERSION,
  };
}

export interface SchemaNegotiationRequest {
  format: string;
  mode: "read" | "write";
  requestedVersion?: unknown;
  peerSupportedVersions?: readonly number[];
  acceptedVersions?: readonly number[];
}

function assertPositiveIntegerVersion(version: unknown, context: string): number {
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new UnsupportedArchiveSchemaError({
      code: "INVALID_SCHEMA_VERSION",
      foundVersion: version,
      message: `Invalid schema version in ${context}: expected a positive integer`,
    });
  }
  return version;
}

function supportedVersionsFor(mode: "read" | "write"): readonly number[] {
  return mode === "read"
    ? SUPPORTED_ARCHIVE_READER_VERSIONS
    : SUPPORTED_ARCHIVE_WRITER_VERSIONS;
}

function assertKnownFormat(format: string): void {
  if (format === ARCHIVE_SCHEMA_FORMAT || format === SCAN_JSONL_SCHEMA_FORMAT) return;

  const versionSuffix = /-v(\d+)$/.exec(format);
  if (versionSuffix?.[1] !== undefined) {
    const version = Number(versionSuffix[1]);
    if (!SUPPORTED_ARCHIVE_READER_VERSIONS.includes(version)) {
      throw new UnsupportedArchiveSchemaError({
        code: "UNSUPPORTED_SCHEMA_VERSION",
        foundVersion: version,
        message: `Unsupported archive schema format version v${version}`,
      });
    }
  }
  throw new UnsupportedArchiveSchemaError({
    code: "INCOMPATIBLE_SCHEMA_FORMAT",
    foundVersion: format,
    message: `Incompatible archive schema format "${format}"`,
  });
}

export function negotiateArchiveSchemaVersion(
  request: SchemaNegotiationRequest,
): number {
  assertKnownFormat(request.format);
  const baseSupported = supportedVersionsFor(request.mode);
  let localSupported = baseSupported;

  if (request.acceptedVersions !== undefined) {
    if (!Array.isArray(request.acceptedVersions) || request.acceptedVersions.length === 0) {
      throw new UnsupportedArchiveSchemaError({
        code: "INVALID_SCHEMA_VERSION",
        supportedVersions: baseSupported,
        message: "acceptedVersions must be a non-empty array of supported schema versions",
      });
    }
    for (const version of request.acceptedVersions) {
      const accepted = assertPositiveIntegerVersion(version, "acceptedVersions");
      if (!baseSupported.includes(accepted)) {
        throw new UnsupportedArchiveSchemaError({
          code: "UNSUPPORTED_SCHEMA_VERSION",
          foundVersion: accepted,
          supportedVersions: baseSupported,
          message: `Unsupported accepted schema version v${accepted}`,
        });
      }
    }
    localSupported = [...new Set(request.acceptedVersions)];
  }

  if (request.requestedVersion !== undefined) {
    const requested = assertPositiveIntegerVersion(
      request.requestedVersion,
      `${request.mode} negotiation`,
    );
    if (!localSupported.includes(requested)) {
      throw new UnsupportedArchiveSchemaError({
        code: "UNSUPPORTED_SCHEMA_VERSION",
        foundVersion: requested,
        supportedVersions: localSupported,
        message: `Unsupported ${request.mode} archive schema version v${requested}`,
      });
    }
    if (
      request.peerSupportedVersions !== undefined &&
      !request.peerSupportedVersions.includes(requested)
    ) {
      throw new UnsupportedArchiveSchemaError({
        code: "NO_MUTUAL_SCHEMA_VERSION",
        foundVersion: requested,
        supportedVersions: localSupported,
        message: `Peer does not support requested archive schema version v${requested}`,
      });
    }
    return requested;
  }

  if (request.peerSupportedVersions !== undefined) {
    if (
      !Array.isArray(request.peerSupportedVersions) ||
      request.peerSupportedVersions.length === 0
    ) {
      throw new UnsupportedArchiveSchemaError({
        code: "NO_MUTUAL_SCHEMA_VERSION",
        supportedVersions: localSupported,
        message: "Peer advertised no supported archive schema versions",
      });
    }
    const peerVersions = request.peerSupportedVersions.map((version) =>
      assertPositiveIntegerVersion(version, "peerSupportedVersions"),
    );
    const common = localSupported.filter((version) => peerVersions.includes(version));
    if (common.length === 0) {
      throw new UnsupportedArchiveSchemaError({
        code: "NO_MUTUAL_SCHEMA_VERSION",
        foundVersion: peerVersions,
        supportedVersions: localSupported,
        message: "No mutually supported archive schema version",
      });
    }
    return Math.max(...common);
  }

  return request.mode === "write"
    ? DEFAULT_ARCHIVE_SCHEMA_VERSION
    : (localSupported[localSupported.length - 1] ?? DEFAULT_ARCHIVE_SCHEMA_VERSION);
}

export interface BoundedJsonlStreamOptions {
  /**
   * Maximum allowed byte length of a single JSONL record (excluding `\n` / `\r\n`).
   * Records exceeding this limit are rejected before UTF-8 decoding or `JSON.parse`.
   * Defaults to {@link DEFAULT_MAX_JSONL_LINE_BYTES} (64 KiB).
   */
  maxLineBytes?: number;
  /**
   * Optional source label (e.g. filename) included in bounded error diagnostics.
   */
  source?: string;
}

export interface JsonlLineRecord {
  line: string;
  lineNumber: number;
  bytes: number;
}

/**
 * Thrown when a JSONL record exceeds the configured bounded line buffer limit.
 * Never includes raw record bytes in the error message.
 */
export class JsonlLineTooLongError extends Error {
  readonly maxLineBytes: number;
  readonly actualBytes: number;
  readonly lineNumber: number;
  readonly source?: string;

  constructor(opts: {
    maxLineBytes: number;
    actualBytes: number;
    lineNumber: number;
    source?: string;
  }) {
    const where = opts.source ? ` in ${opts.source}` : "";
    super(
      `JSONL record at line ${opts.lineNumber}${where} exceeds max line size of ${opts.maxLineBytes} bytes (observed >= ${opts.actualBytes} bytes)`,
    );
    this.name = "JsonlLineTooLongError";
    this.maxLineBytes = opts.maxLineBytes;
    this.actualBytes = opts.actualBytes;
    this.lineNumber = opts.lineNumber;
    if (opts.source !== undefined) {
      this.source = opts.source;
    }
  }
}

/**
 * Thrown when streaming JSONL diff exceeds the configured in-memory event
 * buffer cap.
 */
export class ScanDiffMemoryLimitError extends Error {
  readonly maxBufferedEvents: number;
  readonly observedBufferedEvents: number;

  constructor(maxBufferedEvents: number, observedBufferedEvents: number) {
    super(
      `JSONL scan-diff exceeded max buffered events limit (${observedBufferedEvents} > ${maxBufferedEvents})`,
    );
    this.name = "ScanDiffMemoryLimitError";
    this.maxBufferedEvents = maxBufferedEvents;
    this.observedBufferedEvents = observedBufferedEvents;
  }
}

/**
 * Thrown when a JSONL archive line cannot be parsed into a valid event record
 * with a canonical {@link eventKey} and safe-integer ledger.
 */
export class ScanDiffRecordError extends Error {
  readonly lineNumber: number;
  readonly source?: string;

  constructor(message: string, lineNumber: number, source?: string) {
    const where = source ? ` in ${source}` : "";
    super(`Invalid JSONL record at line ${lineNumber}${where}: ${message}`);
    this.name = "ScanDiffRecordError";
    this.lineNumber = lineNumber;
    if (source !== undefined) this.source = source;
  }
}

export interface StreamedScanJsonlEvent {
  /** Canonical event identity derived via {@link eventKey}. */
  key: string;
  ledger: number;
  lineNumber: number;
  event: Record<string, unknown>;
}

function validatePositiveInt(value: number, name: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive finite integer`);
  }
  return value;
}

function toBuffer(chunk: Buffer | Uint8Array | string): Buffer {
  if (typeof chunk === "string") {
    return Buffer.from(chunk, "utf8");
  }
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Stream non-empty lines from an async iterable of byte chunks (or strings)
 * using a bounded line buffer. Rejects any line whose raw UTF-8 byte length
 * (excluding trailing `\r`/`\n`) exceeds `maxLineBytes` before decoding or parsing.
 */
export async function* streamBoundedJsonlLines(
  chunks: AsyncIterable<Buffer | Uint8Array | string>,
  options: BoundedJsonlStreamOptions = {},
): AsyncGenerator<JsonlLineRecord, void, unknown> {
  const maxLineBytes = validatePositiveInt(
    options.maxLineBytes ?? DEFAULT_MAX_JSONL_LINE_BYTES,
    "maxLineBytes",
  );
  const source = options.source;

  const pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let lineNumber = 1;

  for await (const rawChunk of chunks) {
    const chunk = toBuffer(rawChunk);
    if (chunk.byteLength === 0) continue;

    let offset = 0;
    while (offset < chunk.byteLength) {
      const newlineIdx = chunk.indexOf(0x0a, offset);

      if (newlineIdx === -1) {
        const rem = chunk.subarray(offset);
        const newPendingBytes = pendingBytes + rem.byteLength;
        const endsWithCr = rem[rem.byteLength - 1] === 0x0d;
        const effectiveBytes = endsWithCr ? newPendingBytes - 1 : newPendingBytes;
        if (effectiveBytes > maxLineBytes) {
          throw new JsonlLineTooLongError({
            maxLineBytes,
            actualBytes: effectiveBytes,
            lineNumber,
            ...(source !== undefined ? { source } : {}),
          });
        }
        pendingChunks.push(Buffer.from(rem));
        pendingBytes = newPendingBytes;
        break;
      }

      let lineStr: string;
      let lineBytes: number;

      if (pendingBytes === 0) {
        let lineEnd = newlineIdx;
        if (lineEnd > offset && chunk[lineEnd - 1] === 0x0d) {
          lineEnd -= 1;
        }
        lineBytes = lineEnd - offset;
        if (lineBytes > maxLineBytes) {
          throw new JsonlLineTooLongError({
            maxLineBytes,
            actualBytes: lineBytes,
            lineNumber,
            ...(source !== undefined ? { source } : {}),
          });
        }
        lineStr = chunk.toString("utf8", offset, lineEnd);
      } else {
        let partEnd = newlineIdx;
        let trimPendingCr = false;

        if (partEnd > offset) {
          if (chunk[partEnd - 1] === 0x0d) {
            partEnd -= 1;
          }
        } else {
          const lastPending = pendingChunks[pendingChunks.length - 1];
          if (lastPending && lastPending[lastPending.byteLength - 1] === 0x0d) {
            trimPendingCr = true;
          }
        }

        const partLen = partEnd - offset;
        const effectivePendingBytes = trimPendingCr ? pendingBytes - 1 : pendingBytes;
        lineBytes = effectivePendingBytes + partLen;

        if (lineBytes > maxLineBytes) {
          throw new JsonlLineTooLongError({
            maxLineBytes,
            actualBytes: lineBytes,
            lineNumber,
            ...(source !== undefined ? { source } : {}),
          });
        }

        if (trimPendingCr) {
          const lastIdx = pendingChunks.length - 1;
          const lastBuf = pendingChunks[lastIdx]!;
          if (lastBuf.byteLength === 1) {
            pendingChunks.pop();
          } else {
            pendingChunks[lastIdx] = lastBuf.subarray(0, lastBuf.byteLength - 1);
          }
        }
        if (partLen > 0) {
          pendingChunks.push(chunk.subarray(offset, partEnd));
        }

        const combined =
          pendingChunks.length === 1
            ? pendingChunks[0]!
            : Buffer.concat(pendingChunks, lineBytes);
        lineStr = combined.toString("utf8");
        pendingChunks.length = 0;
        pendingBytes = 0;
      }

      const currentLineNumber = lineNumber;
      lineNumber += 1;
      offset = newlineIdx + 1;

      const trimmed = lineStr.trim();
      if (trimmed.length > 0) {
        yield { line: trimmed, lineNumber: currentLineNumber, bytes: lineBytes };
      }
    }
  }

  if (pendingBytes > 0) {
    let lineBytes = pendingBytes;
    const lastPending = pendingChunks[pendingChunks.length - 1];
    if (lastPending && lastPending[lastPending.byteLength - 1] === 0x0d) {
      lineBytes -= 1;
      const lastIdx = pendingChunks.length - 1;
      if (lastPending.byteLength === 1) {
        pendingChunks.pop();
      } else {
        pendingChunks[lastIdx] = lastPending.subarray(0, lastPending.byteLength - 1);
      }
    }

    if (lineBytes > maxLineBytes) {
      throw new JsonlLineTooLongError({
        maxLineBytes,
        actualBytes: lineBytes,
        lineNumber,
        ...(source !== undefined ? { source } : {}),
      });
    }

    const combined =
      pendingChunks.length === 1
        ? pendingChunks[0]!
        : Buffer.concat(pendingChunks, lineBytes);
    const trimmed = combined.toString("utf8").trim();
    pendingChunks.length = 0;
    pendingBytes = 0;

    if (trimmed.length > 0) {
      yield { line: trimmed, lineNumber, bytes: lineBytes };
    }
  }
}

/**
 * Stream and parse JSONL records from an async iterable of chunks with a
 * bounded line buffer. Oversized records are rejected before `JSON.parse`.
 */
export async function* parseJsonlStream<T = unknown>(
  chunks: AsyncIterable<Buffer | Uint8Array | string>,
  options: BoundedJsonlStreamOptions = {},
): AsyncGenerator<T, void, unknown> {
  for await (const { line } of streamBoundedJsonlLines(chunks, options)) {
    yield JSON.parse(line) as T;
  }
}

/**
 * Stream validated event records from a JSONL capture using a bounded line
 * buffer ({@link streamBoundedJsonlLines}). Validates optional leading
 * `{ type: "schema" }` headers, skips `{ type: "summary" }` records, and
 * derives each event's canonical identity with {@link eventKey}.
 */
export async function* streamScanJsonlEvents(
  chunks: AsyncIterable<Buffer | Uint8Array | string>,
  options: BoundedJsonlStreamOptions & { acceptedVersions?: readonly number[] } = {},
): AsyncGenerator<StreamedScanJsonlEvent, void, unknown> {
  let recordIndex = 0;

  for await (const { line, lineNumber } of streamBoundedJsonlLines(chunks, options)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new ScanDiffRecordError(
        `invalid JSON (${(err as Error).message})`,
        lineNumber,
        options.source,
      );
    }
    if (!isRecord(parsed)) {
      throw new ScanDiffRecordError("expected a JSON object", lineNumber, options.source);
    }

    const recordType = parsed.type;
    if (recordIndex === 0 && recordType === "schema") {
      if (typeof parsed.format !== "string") {
        throw new UnsupportedArchiveSchemaError({
          code: "INCOMPATIBLE_SCHEMA_FORMAT",
          foundVersion: parsed.format,
          message: "Scan JSONL schema header must include a format",
        });
      }
      negotiateArchiveSchemaVersion({
        format: parsed.format,
        mode: "read",
        requestedVersion: parsed.schemaVersion,
        ...(options.acceptedVersions !== undefined
          ? { acceptedVersions: options.acceptedVersions }
          : {}),
      });
      if (parsed.format !== SCAN_JSONL_SCHEMA_FORMAT) {
        throw new UnsupportedArchiveSchemaError({
          code: "INCOMPATIBLE_SCHEMA_FORMAT",
          foundVersion: parsed.format,
          message: `Incompatible scan JSONL format "${parsed.format}"`,
        });
      }
      recordIndex += 1;
      continue;
    }

    recordIndex += 1;
    if (recordType === "summary") {
      continue;
    }
    if (recordType !== undefined && recordType !== "event") {
      throw new ScanDiffRecordError(
        `unexpected record type ${JSON.stringify(recordType)}`,
        lineNumber,
        options.source,
      );
    }

    const ledger = parsed.ledger;
    if (typeof ledger !== "number" || !Number.isSafeInteger(ledger) || ledger < 0) {
      throw new ScanDiffRecordError(
        "missing or invalid non-negative safe-integer ledger",
        lineNumber,
        options.source,
      );
    }

    const key = eventKey(parsed as DedupableEvent);
    if (key === null) {
      throw new ScanDiffRecordError(
        "cannot derive canonical event identity (missing id/eventId or txHash+topic)",
        lineNumber,
        options.source,
      );
    }

    yield { key, ledger, lineNumber, event: parsed };
  }
}
