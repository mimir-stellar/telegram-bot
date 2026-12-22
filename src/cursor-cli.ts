/*
 * Offline cursor backup, restore, history, recovery-preview and consistency-check
 * command. It never contacts Stellar or Telegram; restore uses the normal
 * instance lock to exclude a running poller. `history`, `preview` and `check`
 * are read-only.
 */

import { randomUUID } from "node:crypto";
import { access, link, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { config as loadDotenv } from "dotenv";

import {
  CliUsageError,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_USAGE,
  exitCodeForCliError,
  isDirectExecution,
} from "./cli.js";

import {
  checkCursorConsistency,
  formatCursorConsistencyReport,
  type CursorConsistencyReport,
} from "./cursor-consistency.js";
import { NETWORK_PASSPHRASES } from "./config.js";
import { acquireInstanceLock } from "./instanceLock.js";
import { readArchive } from "./stellar/archive.js";
import {
  appendCursorRecoveryHistory,
  checkCursorCas,
  classifyCursorFsError,
  computeCursorTargetFingerprint,
  cursorDigest,
  DuplicateCursorTargetError,
  parseAndMigrateCursorFile,
  snapshotCursorPositions,
  writeBackupMetadata,
  type CursorBackupMetadata,
  type CursorRecoveryPosition,
  type CursorDiagnosticCode,
  type CursorRecoveryRecord,
} from "./poller.js";

export const CURSOR_USAGE =
  "usage: npm run cursor -- <inspect|backup|restore|history|preview|check|migrate> [--file PATH] [--out PATH|--from PATH] " +
  "[--if-match DIGEST] [--expected-source-digest DIGEST] [--to LEDGER] [--target NAME] " +
  "[--retained-start LEDGER --retained-end LEDGER] [--archive PATH] [--market-contract ID] [--squad-contract ID] " +
  "[--ack-replay] [--force] [--json]";

export class CursorConflictError extends Error {
  readonly code = "CURSOR_CONFLICT";
  readonly target: "live" | "source";
  readonly expected: string | null;
  readonly actual: string | null;

  constructor(
    target: "live" | "source",
    expected: string | null,
    actual: string | null,
    reason: string,
  ) {
    super(`conflict: ${target} cursor file changed since inspection (${reason}); live cursor preserved`);
    this.name = "CursorConflictError";
    this.target = target;
    this.expected = expected;
    this.actual = actual;
  }
}

export interface InspectCursorOptions {
  cursorFile: string;
}

export interface InspectCursorResult {
  exists: boolean;
  digest: string | null;
  version: number | null;
  targets: number;
}

export interface TargetFingerprintConfig {
  networkPassphrase: string;
  marketContractId: string;
  squadContractId: string;
}

export interface MigrateCursorOptions extends TargetFingerprintConfig {
  cursorFile: string;
  lockFile: string;
  force?: boolean;
}

export class CursorDiagnosticError extends Error {
  readonly code: CursorDiagnosticCode;
  readonly errno?: string | undefined;

  constructor(code: CursorDiagnosticCode, message: string, errno?: string) {
    super(`[${code}] ${message}`);
    this.name = "CursorDiagnosticError";
    this.code = code;
    this.errno = errno;
  }
}

function toCursorFsDiagnostic(err: unknown, targetPath: string, operation: string): CursorDiagnosticError {
  if (err instanceof CursorDiagnosticError) return err;
  const classified = classifyCursorFsError(err);
  const errnoSuffix = classified.errnoCode ? ` (${classified.errnoCode})` : "";
  if (classified.kind === "not_found") {
    return new CursorDiagnosticError(
      "CURSOR_NOT_FOUND",
      `cursor file not found while ${operation} "${targetPath}"`,
      classified.errnoCode,
    );
  }
  if (classified.kind === "permission") {
    return new CursorDiagnosticError(
      "CURSOR_PERMISSION_DENIED",
      `cursor directory or file permission failure while ${operation} "${targetPath}"${errnoSuffix}; existing files were preserved`,
      classified.errnoCode,
    );
  }
  return new CursorDiagnosticError(
    "CURSOR_IO_ERROR",
    `operational I/O failure while ${operation} "${targetPath}"${errnoSuffix}; existing files were preserved`,
    classified.errnoCode,
  );
}

export interface BackupCursorOptions {
  cursorFile: string;
  backupFile: string;
  force?: boolean;
  /** Optional CAS digest of the live cursor file from an earlier inspection. */
  expectedDigest?: string;
}

export interface BackupCursorResult {
  status: "backed_up";
  version: number;
  targets: number;
  digest: string;
}

export interface RestoreCursorOptions extends BackupCursorOptions {
  lockFile: string;
  /** Configured network/contracts; binds or checks per-target fingerprints on restore. */
  targets?: TargetFingerprintConfig;
  /**
   * Optional CAS digest of the live cursor file (`null` requires the live
   * cursor file to be absent).
   */
  expectedLiveDigest?: string | null;
  /** Optional CAS digest of the backup source file from an earlier inspection. */
  expectedSourceDigest?: string;
  /** Test hook invoked after reading/validating and before the atomic write. */
  onBeforeWrite?: () => Promise<void> | void;
  expectedTargets?: string[];
  expectedNetwork?: string;
  expectedContractIds?: Record<string, string>;
  now?: () => Date;
  ackReplay?: boolean;
}

export interface RecoveryPreviewOptions {
  cursorFile: string;
  /** Optional target name; when omitted every target in the cursor file is previewed. */
  target?: string;
  /** Proposed ledger to rewind to. Must not be newer than the current position. */
  proposedLedger: number;
  /** Inclusive lowest ledger still retained by the RPC/history window, if known. */
  retainedWindowStart?: number;
  /** Inclusive highest ledger currently retained, if known. */
  retainedWindowEnd?: number;
}

export interface RecoveryPreviewEntry {
  target: string;
  currentLedger: number | null;
  proposedLedger: number;
  missedLedgerRange: { from: number; to: number } | null;
  retainedWindow: { start: number; end: number } | null;
  withinRetainedWindow: boolean | null;
  warnings: string[];
}

export interface RecoveryPreview {
  schemaVersion: number;
  entries: RecoveryPreviewEntry[];
}

export interface RestoreCursorResult {
  status: "restored";
  version: number;
  targets: number;
  digest: string;
  previousDigest: string | null;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (err) {
    const classified = classifyCursorFsError(err);
    if (classified.kind === "not_found") return false;
    throw toCursorFsDiagnostic(err, filePath, "checking");
  }
}

async function canonicalizePath(filePath: string): Promise<string> {
  const resolved = path.resolve(filePath);
  const normalizeCase = (value: string) =>
    process.platform === "win32" ? value.toLowerCase() : value;

  try {
    return normalizeCase(await realpath(resolved));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // Same typed diagnostics as the read/write paths (permission vs I/O).
      throw toCursorFsDiagnostic(err, resolved, "resolving");
    }
  }

  // If the leaf does not exist yet, resolve symlinks on the nearest existing ancestor.
  const segments: string[] = [];
  let current = resolved;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) {
      return normalizeCase(resolved);
    }
    segments.unshift(path.basename(current));
    current = parent;
    try {
      const realParent = await realpath(current);
      return normalizeCase(path.join(realParent, ...segments));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw toCursorFsDiagnostic(err, current, "resolving");
      }
    }
  }
}

export async function assertDifferentPaths(left: string, right: string): Promise<void> {
  const [canonicalLeft, canonicalRight] = await Promise.all([
    canonicalizePath(left),
    canonicalizePath(right),
  ]);
  if (canonicalLeft === canonicalRight) {
    throw new Error("backup and live cursor paths must be different");
  }
}

function validateCursor(raw: string, filePath: string): ReturnType<typeof parseAndMigrateCursorFile> {
  try {
    return parseAndMigrateCursorFile(raw);
  } catch (err) {
    if (err instanceof DuplicateCursorTargetError) {
      throw err;
    }
    throw new CursorDiagnosticError(
      "CURSOR_CORRUPT_JSON",
      `cursor file at "${filePath}" is malformed JSON or uses an unsupported schema`,
    );
  }
}

async function readCursorText(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    throw toCursorFsDiagnostic(err, filePath, "reading");
  }
}

async function writeAtomic(filePath: string, contents: string, replace: boolean): Promise<void> {
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
  } catch (err) {
    throw toCursorFsDiagnostic(err, path.dirname(filePath), "preparing directory for");
  }
  const temporaryPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;

  try {
    await writeFile(temporaryPath, contents, { encoding: "utf8", flag: "wx" });
    if (replace) {
      await rename(temporaryPath, filePath);
    } else {
      try {
        await link(temporaryPath, filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          throw new Error(`destination already exists at ${filePath}; pass --force to overwrite`);
        }
        throw toCursorFsDiagnostic(err, filePath, "writing");
      }
    }
  } catch (err) {
    if (err instanceof CursorDiagnosticError) throw err;
    if (err instanceof Error && err.message.includes("destination already exists")) throw err;
    throw toCursorFsDiagnostic(err, filePath, "writing");
  } finally {
    await unlink(temporaryPath).catch(() => undefined);
  }
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if (classifyCursorFsError(err).kind === "not_found") return null;
    throw toCursorFsDiagnostic(err, filePath, "reading");
  }
}

async function acquireCursorLock(lockFile: string): Promise<Awaited<ReturnType<typeof acquireInstanceLock>>> {
  try {
    return await acquireInstanceLock(lockFile);
  } catch (err) {
    const classified = classifyCursorFsError(err);
    if (classified.kind === "permission" || classified.kind === "io") {
      throw toCursorFsDiagnostic(err, lockFile, "acquiring lock at");
    }
    throw err;
  }
}

/** Inspect a cursor file and return its schema metadata and CAS digest without exposing cursor values. */
export async function inspectCursor(options: InspectCursorOptions): Promise<InspectCursorResult> {
  const raw = await readOptionalFile(options.cursorFile);
  if (raw === null) {
    return { exists: false, digest: null, version: null, targets: 0 };
  }
  const parsed = validateCursor(raw, options.cursorFile);
  return {
    exists: true,
    digest: cursorDigest(raw),
    version: parsed.file.version,
    targets: Object.keys(parsed.file.targets).length,
  };
}

/** Copy a validated supported cursor snapshot without exposing cursor values. */
export async function backupCursor(options: BackupCursorOptions): Promise<BackupCursorResult> {
  await assertDifferentPaths(options.cursorFile, options.backupFile);
  const raw = await readCursorText(options.cursorFile);
  const cas = checkCursorCas(raw, options.expectedDigest);
  if (!cas.ok) {
    throw new CursorConflictError("live", cas.expected, cas.actual, cas.reason);
  }
  const parsed = validateCursor(raw, options.cursorFile);
  if (!options.force && (await exists(options.backupFile))) {
    throw new Error(`backup already exists at ${options.backupFile}; pass --force to overwrite`);
  }
  await writeAtomic(options.backupFile, raw, options.force === true);
  const meta: CursorBackupMetadata = {
    version: parsed.file.version,
    recoveryGeneration: parsed.file.recoveryGeneration ?? 0,
    updatedAt: parsed.file.updatedAt,
    chainClockAt: parsed.file.chainClockAt,
    targets: Object.fromEntries(
      Object.entries(parsed.file.targets).map(([k, v]) => [
        k,
        { cursor: v.cursor, lastEventLedger: v.lastEventLedger },
      ]),
    ),
  };
  const metaFile = `${options.backupFile}.meta.json`;
  await writeAtomic(metaFile, `${JSON.stringify(meta, null, 2)}\n`, options.force === true);
  try {
    await writeBackupMetadata(options.cursorFile, meta);
  } catch {
    // Non-fatal if cursor directory is read-only
  }
  const digest = cursorDigest(raw);
  const version = parsed.file.version;
  const targets = Object.keys(parsed.file.targets).length;
  console.log(
    `[cursor] backed up schema=v${version} targets=${targets} digest=${digest.slice(0, 12)} ` +
      `from ${options.cursorFile} to ${options.backupFile}`,
  );
  return { status: "backed_up", version, targets, digest };
}

function expectedFingerprints(
  config: TargetFingerprintConfig,
): Record<string, string> {
  return {
    market: computeCursorTargetFingerprint(config.networkPassphrase, config.marketContractId),
    squad: computeCursorTargetFingerprint(config.networkPassphrase, config.squadContractId),
  };
}

function validateBackupOwnership(
  backup: ReturnType<typeof parseAndMigrateCursorFile>["file"],
  liveRaw: string | null,
  options: Pick<RestoreCursorOptions, "expectedTargets" | "expectedNetwork" | "expectedContractIds">,
): void {
  const backupSources = Object.keys(backup.targets);
  if (backupSources.length === 0) {
    throw new Error("backup cursor has no targets; refusing to overwrite live cursor");
  }

  if (options.expectedNetwork && backup.network && backup.network !== options.expectedNetwork) {
    throw new Error(
      `backup network (${backup.network}) does not match expected network (${options.expectedNetwork})`,
    );
  }

  if (options.expectedTargets && options.expectedTargets.length > 0) {
    const allowed = new Set(options.expectedTargets);
    for (const source of backupSources) {
      if (!allowed.has(source)) {
        throw new Error(`backup target "${source}" is not owned by this configuration`);
      }
    }
  }

  if (options.expectedContractIds) {
    for (const [source, target] of Object.entries(backup.targets)) {
      const expectedCid = options.expectedContractIds[source];
      if (expectedCid && target.contractId && target.contractId !== expectedCid) {
        throw new Error(
          `backup contractId for "${source}" (${target.contractId}) does not match expected (${expectedCid})`,
        );
      }
    }
  }

  if (liveRaw === null) return;

  let live: ReturnType<typeof parseAndMigrateCursorFile>["file"];
  try {
    live = parseAndMigrateCursorFile(liveRaw).file;
  } catch {
    // Live cursor is corrupt/unparseable: allow restoring a valid backup with --force.
    return;
  }

  if (live.network && backup.network && live.network !== backup.network) {
    throw new Error(
      `backup network (${backup.network}) does not match live cursor network (${live.network})`,
    );
  }

  const liveSources = new Set(Object.keys(live.targets));
  if (liveSources.size > 0) {
    for (const source of backupSources) {
      if (!liveSources.has(source)) {
        throw new Error(
          `backup target "${source}" does not match live cursor targets (${[...liveSources].join(", ")})`,
        );
      }
      const liveCid = live.targets[source]?.contractId;
      const backupCid = backup.targets[source]?.contractId;
      if (liveCid && backupCid && liveCid !== backupCid) {
        throw new Error(
          `backup contractId for "${source}" (${backupCid}) does not match live cursor (${liveCid})`,
        );
      }
    }
  }
}

/**
 * Restore a compatible cursor while holding the poller's exclusive lock and
 * enforcing compare-and-swap checks against both the live cursor and source
 * backup file so concurrent edits never silently overwrite a newer cursor.
 * The backup must also belong to this configuration (targets, network and
 * contract ids), and the restore is appended to the cursor's recovery history.
 */
export async function restoreCursor(options: RestoreCursorOptions): Promise<RestoreCursorResult> {
  await assertDifferentPaths(options.cursorFile, options.backupFile);
  const initialSourceRaw = await readCursorText(options.backupFile);
  const initialSourceDigest = cursorDigest(initialSourceRaw);
  const sourceCas = checkCursorCas(initialSourceRaw, options.expectedSourceDigest);
  if (!sourceCas.ok) {
    throw new CursorConflictError("source", sourceCas.expected, sourceCas.actual, sourceCas.reason);
  }
  const parsed = validateCursor(initialSourceRaw, options.backupFile);

  const lock = await acquireCursorLock(options.lockFile);
  try {
    const liveRawBefore = await readOptionalFile(options.cursorFile);
    const liveExpected =
      options.expectedLiveDigest !== undefined
        ? options.expectedLiveDigest
        : options.expectedDigest;
    const liveCasBefore = checkCursorCas(liveRawBefore, liveExpected);
    if (!liveCasBefore.ok) {
      throw new CursorConflictError(
        "live",
        liveCasBefore.expected,
        liveCasBefore.actual,
        liveCasBefore.reason,
      );
    }

    if (!options.force && liveRawBefore !== null) {
      throw new Error(`cursor already exists at ${options.cursorFile}; pass --force to replace it`);
    }

    validateBackupOwnership(parsed.file, liveRawBefore, options);
    if (options.targets) {
      const expected = expectedFingerprints(options.targets);
      for (const [source, entry] of Object.entries(parsed.file.targets)) {
        const expectedFp = expected[source];
        if (!expectedFp) continue;
        if (entry.fingerprint !== undefined && entry.fingerprint !== expectedFp) {
          if (!options.force) {
            throw new Error(
              `backup target ${source} is bound to a different network or contract fingerprint; ` +
                `pass --force to reset incompatible targets`,
            );
          }
          parsed.file.targets[source] = {
            cursor: null,
            lastEventLedger: null,
            fingerprint: expectedFp,
          };
        } else if (entry.fingerprint === undefined) {
          entry.fingerprint = expectedFp;
        }
      }
    }
    let before: Record<string, CursorRecoveryPosition> = {};
    let priorHistory: CursorRecoveryRecord[] = parsed.file.recoveryHistory ?? [];
    let liveGeneration = 0;
    if (liveRawBefore !== null) {
      try {
        const liveParsed = parseAndMigrateCursorFile(liveRawBefore);
        before = snapshotCursorPositions(liveParsed.file.targets);
        priorHistory = liveParsed.file.recoveryHistory ?? [];
        liveGeneration = liveParsed.file.recoveryGeneration ?? 0;
        const liveMeta: CursorBackupMetadata = {
          version: liveParsed.file.version,
          recoveryGeneration: liveGeneration,
          updatedAt: liveParsed.file.updatedAt,
          chainClockAt: liveParsed.file.chainClockAt,
          targets: Object.fromEntries(
            Object.entries(liveParsed.file.targets).map(([k, v]) => [
              k,
              { cursor: v.cursor, lastEventLedger: v.lastEventLedger },
            ]),
          ),
        };
        try {
          await writeBackupMetadata(options.cursorFile, liveMeta);
        } catch {
          // Non-fatal, as in backupCursor: a metadata write failure must not
          // erase the before-positions and history parsed above.
        }
      } catch {
        // Unreadable or corrupt live cursor: record empty before-positions
        // without copying raw bytes or secrets into recovery history.
        before = {};
        priorHistory = [];
      }
    }

    const backupGeneration = parsed.file.recoveryGeneration ?? 0;
    const after = snapshotCursorPositions(parsed.file.targets);
    const recoveryHistory = appendCursorRecoveryHistory(priorHistory, {
      at: (options.now ?? (() => new Date()))().toISOString(),
      reason: "restore",
      before,
      after,
    });
    const nextFile = {
      ...parsed.file,
      recoveryHistory,
      ...(options.ackReplay
        ? {
            replayAcknowledged: true,
            recoveryGeneration: Math.max(liveGeneration, backupGeneration) + 1,
          }
        : {
            recoveryGeneration: backupGeneration,
          }),
    };
    if (!options.ackReplay && "replayAcknowledged" in nextFile) {
      delete (nextFile as { replayAcknowledged?: boolean }).replayAcknowledged;
    }

    if (options.onBeforeWrite) {
      await options.onBeforeWrite();
    }

    // Re-verify both the recovery source and live cursor right before writing
    // so any modification since inspection aborts and preserves the live cursor.
    const latestSourceRaw = await readOptionalFile(options.backupFile);
    const latestSourceCas = checkCursorCas(latestSourceRaw, initialSourceDigest);
    if (!latestSourceCas.ok) {
      throw new CursorConflictError(
        "source",
        latestSourceCas.expected,
        latestSourceCas.actual,
        latestSourceCas.reason,
      );
    }

    const liveDigestBefore = liveRawBefore === null ? null : cursorDigest(liveRawBefore);
    const liveRawNow = await readOptionalFile(options.cursorFile);
    const liveCasNow = checkCursorCas(liveRawNow, liveDigestBefore);
    if (!liveCasNow.ok) {
      throw new CursorConflictError(
        "live",
        liveCasNow.expected,
        liveCasNow.actual,
        liveCasNow.reason,
      );
    }

    const normalized = `${JSON.stringify(nextFile, null, 2)}\n`;
    await writeAtomic(options.cursorFile, normalized, options.force === true);
    const digest = cursorDigest(normalized);
    const version = nextFile.version;
    const targets = Object.keys(nextFile.targets).length;
    console.log(
      `[cursor] restored schema=v${version} targets=${targets} digest=${digest.slice(0, 12)} ` +
        `from ${options.backupFile} to ${options.cursorFile}${options.ackReplay ? " (replay acknowledged)" : ""}`,
    );
    return {
      status: "restored",
      version,
      targets,
      digest,
      previousDigest: liveDigestBefore,
    };
  } finally {
    await lock.release();
  }
}

/**
 * Explicitly migrate a persisted cursor file to the configured network and
 * contract fingerprints while holding the poller's exclusive lock.
 *
 * Legacy targets without a fingerprint are bound in-place, preserving their
 * cursor position. Targets bound to a different fingerprint are rejected
 * unless `force` is true, in which case they are reset to a cold start.
 */
export async function migrateCursor(options: MigrateCursorOptions): Promise<{
  bound: number;
  reset: number;
}> {
  const lock = await acquireCursorLock(options.lockFile);
  try {
    const raw = await readCursorText(options.cursorFile);
    const parsed = validateCursor(raw, options.cursorFile);
    const expected = expectedFingerprints(options);
    let bound = 0;
    let reset = 0;

    for (const [source, entry] of Object.entries(parsed.file.targets)) {
      const expectedFp = expected[source];
      if (!expectedFp) continue;
      if (entry.fingerprint === undefined) {
        entry.fingerprint = expectedFp;
        bound += 1;
      } else if (entry.fingerprint !== expectedFp) {
        if (!options.force) {
          throw new Error(
            `cursor target ${source} is bound to a different network or contract fingerprint; ` +
              `pass --force to reset incompatible targets`,
          );
        }
        parsed.file.targets[source] = {
          cursor: null,
          lastEventLedger: null,
          fingerprint: expectedFp,
        };
        reset += 1;
      }
    }

    parsed.file.updatedAt = new Date().toISOString();
    const normalized = `${JSON.stringify(parsed.file, null, 2)}\n`;
    await writeAtomic(options.cursorFile, normalized, true);
    console.log(
      `[cursor] migrated schema=v${parsed.file.version} bound=${bound} reset=${reset} ` +
        `at ${options.cursorFile}`,
    );
    return { bound, reset };
  } finally {
    await lock.release();
  }
}

/**
 * Read-only recovery preview. Shows the current and proposed cursor positions for each
 * target along with the estimated missed ledger range and retained-window evidence.
 * It never writes the cursor file, never guesses opaque tokens and never contacts the chain.
 */
export async function previewRecovery(options: RecoveryPreviewOptions): Promise<RecoveryPreview> {
  if (!Number.isSafeInteger(options.proposedLedger) || options.proposedLedger < 0) {
    throw new Error("proposed ledger must be a non-negative integer");
  }
  const hasStart = options.retainedWindowStart !== undefined;
  const hasEnd = options.retainedWindowEnd !== undefined;
  if (hasStart !== hasEnd) {
    throw new Error("retained window requires both start and end");
  }
  if (hasStart && hasEnd && options.retainedWindowStart! > options.retainedWindowEnd!) {
    throw new Error("retained window start must not exceed end");
  }

  const raw = await readCursorText(options.cursorFile);
  const parsed = validateCursor(raw, options.cursorFile);
  const targetNames = options.target !== undefined ? [options.target] : Object.keys(parsed.file.targets);
  if (options.target !== undefined && !(options.target in parsed.file.targets)) {
    throw new Error(`target not found in cursor file: ${options.target}`);
  }

  const retained = hasStart && hasEnd
    ? { start: options.retainedWindowStart!, end: options.retainedWindowEnd! }
    : null;

  const entries: RecoveryPreviewEntry[] = targetNames.map((target) => {
    const state = parsed.file.targets[target] as { ledger?: number } | undefined;
    const currentLedger = typeof state?.ledger === "number" ? state.ledger : null;
    const warnings: string[] = [];

    if (currentLedger !== null && options.proposedLedger > currentLedger) {
      warnings.push("proposed ledger is ahead of the current position; no rewind would occur");
    }

    let missedLedgerRange: { from: number; to: number } | null = null;
    if (currentLedger !== null && options.proposedLedger < currentLedger) {
      missedLedgerRange = { from: options.proposedLedger + 1, to: currentLedger };
    }

    let withinRetainedWindow: boolean | null = null;
    if (retained) {
      withinRetainedWindow = options.proposedLedger >= retained.start && options.proposedLedger <= retained.end;
      if (!withinRetainedWindow) {
        warnings.push("proposed ledger is outside the retained window; events may be unrecoverable");
      }
      if (missedLedgerRange && missedLedgerRange.from < retained.start) {
        warnings.push("part of the missed range predates the retained window");
      }
    } else {
      warnings.push("no retained-window evidence supplied; availability is unverified");
    }

    return {
      target,
      currentLedger,
      proposedLedger: options.proposedLedger,
      missedLedgerRange,
      retainedWindow: retained,
      withinRetainedWindow,
      warnings,
    };
  });

  return { schemaVersion: parsed.file.version, entries };
}

export function formatRecoveryPreview(preview: RecoveryPreview): string {
  const lines = [`[cursor] recovery preview schema=v${preview.schemaVersion} targets=${preview.entries.length}`];
  for (const entry of preview.entries) {
    const current = entry.currentLedger === null ? "unknown" : String(entry.currentLedger);
    const range = entry.missedLedgerRange
      ? `${entry.missedLedgerRange.from}..${entry.missedLedgerRange.to}`
      : "none";
    const window = entry.retainedWindow
      ? `${entry.retainedWindow.start}..${entry.retainedWindow.end}`
      : "unknown";
    const retained = entry.withinRetainedWindow === null ? "unknown" : String(entry.withinRetainedWindow);
    lines.push(
      `  target=${entry.target} old=${current} proposed=${entry.proposedLedger} ` +
        `missed=${range} retainedWindow=${window} proposedRetained=${retained}`,
    );
    for (const warning of entry.warnings) {
      lines.push(`    warning: ${warning}`);
    }
  }
  lines.push("[cursor] preview is read-only; no cursor or chain state was modified");
  return lines.join("\n");
}

export function summarizePositions(positions: Record<string, CursorRecoveryPosition>): string {
  const entries = Object.entries(positions);
  if (entries.length === 0) return "none";
  return entries
    .map(([source, pos]) => {
      const ledger =
        typeof pos.rewindFromLedger === "number"
          ? `rewind@${pos.rewindFromLedger}`
          : pos.lastEventLedger !== null
            ? `ledger=${pos.lastEventLedger}`
            : pos.cursor !== null
              ? "cursor=set"
              : "none";
      return `${source}:${ledger}`;
    })
    .join(",");
}

/** Read and print the bounded recovery history from a validated cursor file. */
export async function readCursorRecoveryHistory(cursorFile: string): Promise<CursorRecoveryRecord[]> {
  const raw = await readCursorText(cursorFile);
  const parsed = validateCursor(raw, cursorFile);
  return parsed.file.recoveryHistory ?? [];
}

/**
 * Load scan-archive records without modifying them. A directory is read as an
 * event archive (`events-*.jsonl`, see `createEventArchive`); a file is read as
 * a `npm run scan -- --jsonl` export, skipping its `{ "type": "summary" }` line.
 */
export async function readScanArchiveRecords(archivePath: string): Promise<unknown[]> {
  let info;
  try {
    info = await stat(archivePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`archive not found at ${archivePath}`);
    }
    throw err;
  }

  const records: unknown[] = [];
  if (info.isDirectory()) {
    for await (const event of readArchive(archivePath)) records.push(event);
    return records;
  }

  const raw = await readFile(archivePath, "utf8");
  const lines = raw.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`malformed archive record at line ${index + 1}`);
    }
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const { type, ...rest } = parsed as Record<string, unknown>;
      if (type === "summary") continue;
      records.push(type === undefined || type === "event" ? rest : parsed);
      continue;
    }
    records.push(parsed);
  }
  return records;
}

export interface CheckCursorOptions {
  cursorFile: string;
  archivePath: string;
  /** Contract id each source is expected to belong to (e.g. `{ market: MARKET_CONTRACT_ID }`). */
  expectedContracts?: Record<string, string | undefined>;
}

/**
 * Read-only consistency check of a cursor file against a scan archive. Takes
 * no instance lock and writes nothing: neither the cursor nor the archive is
 * modified, whatever the result.
 */
export async function checkCursor(options: CheckCursorOptions): Promise<CursorConsistencyReport> {
  const raw = await readCursorText(options.cursorFile);
  const parsed = validateCursor(raw, options.cursorFile);
  const records = await readScanArchiveRecords(options.archivePath);
  return checkCursorConsistency(parsed.file, records, {
    expectedContracts: options.expectedContracts,
  });
}

interface CliOptions {
  file?: string;
  out?: string;
  from?: string;
  target?: string;
  to?: string;
  retainedStart?: string;
  retainedEnd?: string;
  archive?: string;
  marketContract?: string;
  squadContract?: string;
  ifMatch?: string;
  expectedSourceDigest?: string;
  force: boolean;
  json: boolean;
  ackReplay?: boolean;
}

function parseOptions(args: string[]): CliOptions {
  const options: CliOptions = { force: false, json: false };
  const seen = new Set<string>();
  const valued = new Set([
    "--file", "--out", "--from", "--target", "--to", "--retained-start", "--retained-end",
    "--archive", "--market-contract", "--squad-contract", "--if-match", "--expected-source-digest",
  ]);

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--force" || arg === "--json" || arg === "--ack-replay" || arg === "--acknowledge-replay") {
      if (seen.has(arg)) throw new Error(`duplicate ${arg} option`);
      seen.add(arg);
      if (arg === "--ack-replay" || arg === "--acknowledge-replay") {
        options.ackReplay = true;
      } else {
        options[arg.slice(2) as "force" | "json"] = true;
      }
      continue;
    }
    if (!valued.has(arg)) {
      throw new Error(`unknown option: ${arg}`);
    }
    if (seen.has(arg)) throw new Error(`duplicate ${arg} option`);
    seen.add(arg);
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${arg} requires ${arg.endsWith("-contract") ? "a contract id" : "a value"}`);
    }
    const key = arg.slice(2).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    (options as unknown as Record<string, string>)[key] = value;
    index += 1;
  }

  return options;
}

function parseLedger(value: string, label: string): number {
  if (!/^\d+$/.test(value)) throw new CliUsageError(`${label} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new CliUsageError(`${label} is out of range`);
  return parsed;
}

function resolvePath(value: string): string {
  return path.resolve(process.cwd(), value);
}

export interface RunCursorCliOptions {
  argv?: string[];
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export async function runCursorCli(options: RunCursorCliOptions = {}): Promise<{ exitCode: number }> {
  const argv = options.argv ?? process.argv.slice(2);
  const out = options.stdout ?? ((line: string) => console.log(line));
  const errOut = options.stderr ?? ((line: string) => console.error(line));

  const [action, ...args] = argv;
  if (
    action !== "inspect" &&
    action !== "backup" &&
    action !== "restore" &&
    action !== "history" &&
    action !== "preview" &&
    action !== "check" &&
    action !== "migrate"
  ) {
    errOut(`[cursor] ${CURSOR_USAGE}`);
    return { exitCode: EXIT_USAGE };
  }

  let parsedOptions: CliOptions;
  try {
    parsedOptions = parseOptions(args);
  } catch (err) {
    const message = err instanceof Error ? err.message : "invalid options";
    errOut(`[cursor] ${message.replace(/\s+/g, " ").slice(0, 300)}`);
    return { exitCode: EXIT_USAGE };
  }

  const cursorFile = resolvePath(parsedOptions.file ?? process.env.CURSOR_FILE ?? "./data/cursor.json");

  try {
    if (action === "check") {
      if (!parsedOptions.archive) throw new CliUsageError("check requires --archive PATH");
      const report = await checkCursor({
        cursorFile,
        archivePath: resolvePath(parsedOptions.archive),
        expectedContracts: {
          market: parsedOptions.marketContract ?? (process.env.MARKET_CONTRACT_ID || undefined),
          squad: parsedOptions.squadContract ?? (process.env.SQUAD_CONTRACT_ID || undefined),
        },
      });
      out(
        (parsedOptions.json
          ? `${JSON.stringify(report, null, 2)}\n`
          : formatCursorConsistencyReport(report)
        ).trimEnd(),
      );
      // Non-zero on any error finding so scripts can gate on it; nothing was written.
      return { exitCode: report.consistent ? 0 : 1 };
    }

    if (action === "history") {
      const history = await readCursorRecoveryHistory(cursorFile);
      out(`[cursor] recovery history (${history.length}) for ${cursorFile}`);
      for (const record of history) {
        const targetPart = record.source ? ` source=${record.source}` : "";
        out(
          `  ${record.at} reason=${record.reason}${targetPart} ` +
            `before=[${summarizePositions(record.before)}] after=[${summarizePositions(record.after)}]`,
        );
      }
      return { exitCode: 0 };
    }

    if (action === "preview") {
      if (!parsedOptions.to) throw new CliUsageError("preview requires --to LEDGER");
      const preview = await previewRecovery({
        cursorFile,
        proposedLedger: parseLedger(parsedOptions.to, "--to"),
        ...(parsedOptions.target !== undefined ? { target: parsedOptions.target } : {}),
        ...(parsedOptions.retainedStart !== undefined
          ? { retainedWindowStart: parseLedger(parsedOptions.retainedStart, "--retained-start") }
          : {}),
        ...(parsedOptions.retainedEnd !== undefined
          ? { retainedWindowEnd: parseLedger(parsedOptions.retainedEnd, "--retained-end") }
          : {}),
      });
      out(formatRecoveryPreview(preview));
      return { exitCode: 0 };
    }

    if (action === "inspect") {
      const result = await inspectCursor({ cursorFile });
      if (parsedOptions.json) {
        out(JSON.stringify({ file: cursorFile, ...result }, null, 2));
      } else if (!result.exists) {
        out(`[cursor] absent at ${cursorFile}`);
      } else {
        out(
          `[cursor] schema=v${result.version} targets=${result.targets} digest=${result.digest} file=${cursorFile}`,
        );
      }
      return { exitCode: 0 };
    }

    if (action === "backup") {
      const backupFile = resolvePath(
        parsedOptions.out ?? `${cursorFile}.${new Date().toISOString().replace(/[:.]/g, "-")}.bak`,
      );
      const result = await backupCursor({
        cursorFile,
        backupFile,
        force: parsedOptions.force,
        expectedDigest: parsedOptions.ifMatch,
      });
      if (parsedOptions.json) {
        out(JSON.stringify({ file: cursorFile, backupFile, ...result }, null, 2));
      }
      return { exitCode: 0 };
    }

    if (action === "migrate") {
      const targets = resolveTargetConfigFromEnv();
      if (!targets) {
        throw new CliUsageError("migrate requires MARKET_CONTRACT_ID and SQUAD_CONTRACT_ID");
      }
      const lockFile = resolvePath(process.env.INSTANCE_LOCK_FILE ?? "./data/poller.lock");
      const result = await migrateCursor({
        cursorFile,
        lockFile,
        force: parsedOptions.force,
        ...targets,
      });
      if (parsedOptions.json) {
        out(JSON.stringify({ file: cursorFile, ...result }, null, 2));
      }
      return { exitCode: 0 };
    }

    if (!parsedOptions.from) throw new CliUsageError("restore requires --from PATH");
    const backupFile = resolvePath(parsedOptions.from);
    const lockFile = resolvePath(process.env.INSTANCE_LOCK_FILE ?? "./data/poller.lock");
    const expectedLiveDigest =
      parsedOptions.ifMatch === undefined
        ? undefined
        : parsedOptions.ifMatch === "absent"
          ? null
          : parsedOptions.ifMatch;
    const result = await restoreCursor({
      cursorFile,
      backupFile,
      lockFile,
      force: parsedOptions.force,
      ackReplay: parsedOptions.ackReplay,
      expectedLiveDigest,
      expectedSourceDigest: parsedOptions.expectedSourceDigest,
      targets: resolveTargetConfigFromEnv(),
    });
    if (parsedOptions.json) {
      out(JSON.stringify({ file: cursorFile, backupFile, ...result }, null, 2));
    }
    return { exitCode: 0 };
  } catch (err) {
    if (err instanceof CursorConflictError) {
      if (parsedOptions.json) {
        out(
          JSON.stringify(
            {
              status: "conflict",
              target: err.target,
              expected: err.expected,
              actual: err.actual,
              message: err.message,
            },
            null,
            2,
          ),
        );
      } else {
        errOut(`[cursor] ${err.message}`);
      }
      return { exitCode: 1 };
    }
    const message = err instanceof Error ? err.message : "cursor command failed";
    errOut(`[cursor] ${message.replace(/\s+/g, " ").slice(0, 300)}`);
    return { exitCode: exitCodeForCliError(err, EXIT_ERROR) };
  }
}

function resolveTargetConfigFromEnv(): TargetFingerprintConfig | undefined {
  const marketContractId = process.env.MARKET_CONTRACT_ID?.trim();
  const squadContractId = process.env.SQUAD_CONTRACT_ID?.trim();
  if (!marketContractId || !squadContractId) return undefined;

  const network = process.env.STELLAR_NETWORK?.trim().toLowerCase();
  const defaultPassphrase =
    network === "mainnet" || network === "futurenet" || network === "testnet"
      ? NETWORK_PASSPHRASES[network]
      : NETWORK_PASSPHRASES.testnet;
  const networkPassphrase =
    process.env.STELLAR_NETWORK_PASSPHRASE?.trim() || defaultPassphrase;

  return { networkPassphrase, marketContractId, squadContractId };
}

async function main(): Promise<void> {
  loadDotenv({ path: process.env.DOTENV_CONFIG_PATH || ".env" });
  const { exitCode } = await runCursorCli();
  if (exitCode !== EXIT_OK) {
    process.exit(exitCode);
  }
}

if (isDirectExecution(import.meta.url)) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : "cursor command failed";
    console.error(`[cursor] ${message.replace(/\s+/g, " ").slice(0, 300)}`);
    process.exit(1);
  });
}
