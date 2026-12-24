/**
 * Exclusive instance lock — only one notifier process may own the cursor.
 *
 * Two processes against the same `CURSOR_FILE` race on write-then-rename and
 * double-post the same events to Telegram. The lock sits next to the cursor by
 * default and records only pid / hostname / times — never tokens or keys.
 *
 * Acquisition is exclusive-create (`O_EXCL` / `wx`). A pid only means something
 * on the host that recorded it, so staleness depends on where the lock is held:
 *
 * - Same host: a dead pid is reclaimed at once so a supervisor restart is not
 *   delayed; a live pid fails loud and fast.
 * - Another host: the pid is ignored. The holder renews `renewedAt` while it
 *   runs, and the lock is reclaimable only once that lease is older than
 *   `staleMs`.
 *
 * A corrupt lock file is treated as stale. Stale-lock takeover uses an atomic `.stealing` marker file so that exactly
 * one contender proceeds to rewrite the metadata. This eliminates the
 * read-then-unlink race where a fresh lock could be deleted. Lease renewal takes
 * the same marker, so it can never overwrite a contender's takeover.
 */

import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { redactText } from "./redact.js";

/** RFC 1035 maximum hostname length; bounds lock owner hostnames in status/health. */
export const MAX_LOCK_HOSTNAME_CHARS = 255;

/** Default lease budget: how long another host's lock is honored after its last renewal. */
export const DEFAULT_LOCK_STALE_MS = 2 * 60 * 1000;

/** Renewals attempted per stale budget, so a few failed writes do not lose the lease. */
const RENEWALS_PER_BUDGET = 4;

/** Longest delay `setInterval` accepts before it overflows to 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

export interface LockPayload {
  version: 1;
  pid: number;
  hostname: string;
  acquiredAt: string;
  /** Last lease renewal. Absent in locks written before leases existed. */
  renewedAt?: string;
}

/**
 * Redacted, secret-free summary of the active instance lock for persisted
 * status snapshots and health reports. Never includes the lock file path or
 * any runtime secret.
 */
export interface InstanceLockSnapshot {
  /** Process ID of the lock owner. */
  pid: number;
  /** Hostname recorded in the lock payload (bounded single-line text), or null. */
  hostname: string | null;
  /** Milliseconds elapsed since the lock was acquired, or null when unavailable/invalid. */
  ageMs: number | null;
}

export interface InstanceLockOwnerInput {
  pid?: number | null | undefined;
  hostname?: string | null | undefined;
  acquiredAt?: string | null | undefined;
}

/**
 * Compute non-negative lock age in whole milliseconds from an ISO-8601
 * acquisition timestamp. Returns `null` when the timestamp is missing or
 * unparseable, and clamps future timestamps (clock skew) to `0`.
 */
export function computeLockAgeMs(
  acquiredAt: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (typeof acquiredAt !== "string" || acquiredAt.trim().length === 0) return null;
  if (!Number.isFinite(nowMs)) return null;
  const acquiredMs = Date.parse(acquiredAt);
  if (!Number.isFinite(acquiredMs)) return null;
  return Math.max(0, Math.floor(nowMs - acquiredMs));
}

/**
 * Build a secret-free, bounded instance lock snapshot from poller lock fields.
 * Returns `null` when no valid lock owner PID is active.
 */
export function buildInstanceLockSnapshot(
  input: InstanceLockOwnerInput,
  nowMs: number = Date.now(),
  secrets?: readonly string[],
): InstanceLockSnapshot | null {
  const pid = input.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }

  let hostname: string | null = null;
  if (typeof input.hostname === "string") {
    const collapsed = input.hostname.replace(/\s+/g, " ").trim();
    if (collapsed.length > 0) {
      const redacted = redactText(collapsed, {
        maxLen: MAX_LOCK_HOSTNAME_CHARS,
        ...(secrets ? { secrets } : {}),
      });
      hostname = redacted.length > 0 ? redacted : null;
    }
  }

  return {
    pid,
    hostname,
    ageMs: computeLockAgeMs(input.acquiredAt, nowMs),
  };
}

export interface InstanceLockHandle {
  path: string;
  payload: LockPayload;
  release: () => Promise<void>;
}

export class InstanceLockError extends Error {
  /** Set when the lock path is unwritable (EACCES/EROFS) rather than held by another instance. */
  readonly code?: "EACCES" | "EROFS";

  constructor(message: string, code?: "EACCES" | "EROFS") {
    super(message);
    this.name = "InstanceLockError";
    if (code) this.code = code;
  }
}

export interface AcquireLockOptions {
  /**
   * How long after its last renewal a lock held on another host is still
   * honored. Every process sharing a lock file must use the same value.
   * Defaults to {@link DEFAULT_LOCK_STALE_MS}.
   */
  staleMs?: number;
  /** Lease renewal period. Defaults to a quarter of `staleMs`. */
  renewMs?: number;
  /** Called once if another instance is found to have taken the lock over. */
  onLost?: (owner: LockPayload) => void;
  pid?: number;
  hostname?: string;
  now?: () => number;
  /** Optional custom process-alive check (used for testing). */
  isProcessAlive?: (pid: number) => boolean;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isUnwritableLockFsError(err: unknown): err is NodeJS.ErrnoException {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EROFS";
}

function unwritableLockMessage(lockFile: string, err: NodeJS.ErrnoException): string {
  const detail = err.code ? `${err.code}: ${errorMessage(err)}` : errorMessage(err);
  return (
    `Cannot create instance lock at ${lockFile} (${detail}). ` +
    `Make the lock directory writable, or set INSTANCE_LOCK_FILE to a writable path ` +
    `(for example on the same persistent volume as CURSOR_FILE).`
  );
}

/** True when `pid` exists (or is unsignalable — treat as alive). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM: process exists but we cannot signal it.
    return code === "EPERM";
  }
}

const STEALING_SUFFIX = ".stealing";

async function readLockFile(lockFile: string): Promise<LockPayload | null> {
  try {
    const raw = await readFile(lockFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (parsed.version !== 1 || typeof parsed.pid !== "number") return null;
    if (typeof parsed.hostname !== "string" || typeof parsed.acquiredAt !== "string") return null;
    return {
      version: 1,
      pid: parsed.pid,
      hostname: parsed.hostname,
      acquiredAt: parsed.acquiredAt,
      ...(typeof parsed.renewedAt === "string" ? { renewedAt: parsed.renewedAt } : {}),
    };
  } catch {
    return null;
  }
}

function serializeLock(payload: LockPayload): string {
  return `${JSON.stringify(payload, null, 2)}\n`;
}

async function unlinkQuiet(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
  }
}

/** True when both payloads describe the same acquisition, whatever its renewals. */
function sameOwner(a: LockPayload, b: LockPayload): boolean {
  return a.pid === b.pid && a.hostname === b.hostname && a.acquiredAt === b.acquiredAt;
}

/** Epoch ms of the last sign of life; `acquiredAt` stands in for pre-lease locks. */
function leaseTimeMs(lock: LockPayload): number {
  const renewedMs = Date.parse(lock.renewedAt ?? "");
  return Number.isFinite(renewedMs) ? renewedMs : Date.parse(lock.acquiredAt);
}

/**
 * Acquire an exclusive lock at `lockFile`.
 *
 * The lease is renewed in the background until `release()` is called.
 *
 * @throws {InstanceLockError} when another live instance holds the lock.
 */
export async function acquireInstanceLock(
  lockFile: string,
  opts: AcquireLockOptions = {},
): Promise<InstanceLockHandle> {
  const pid = opts.pid ?? process.pid;
  const hostname = opts.hostname ?? os.hostname();
  const now = opts.now ?? Date.now;
  const staleMs = opts.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const renewMs = Math.min(
    MAX_TIMER_MS,
    Math.max(1, Math.floor(opts.renewMs ?? staleMs / RENEWALS_PER_BUDGET)),
  );
  const isProcessAliveFn = opts.isProcessAlive ?? isProcessAlive;

  try {
    await mkdir(path.dirname(lockFile), { recursive: true });
  } catch (err) {
    if (isUnwritableLockFsError(err)) {
      throw new InstanceLockError(unwritableLockMessage(lockFile, err), err.code as "EACCES" | "EROFS");
    }
    throw err;
  }

  const acquiredAt = new Date(now()).toISOString();
  const payload: LockPayload = { version: 1, pid, hostname, acquiredAt, renewedAt: acquiredAt };

  const stealingPath = lockFile + STEALING_SUFFIX;

  async function tryCreate(): Promise<boolean> {
    try {
      await writeFile(lockFile, serializeLock(payload), { encoding: "utf8", flag: "wx" });
      return true;
    } catch (err) {
      if (isUnwritableLockFsError(err)) {
        throw new InstanceLockError(unwritableLockMessage(lockFile, err), err.code as "EACCES" | "EROFS");
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      throw err;
    }
  }

  /** True when the process that created the marker can no longer be using it. */
  async function isMarkerAbandoned(): Promise<boolean> {
    const [pidLine = "", markerHost] = (await readFile(stealingPath, "utf8")).split("\n");
    const markerPid = Number.parseInt(pidLine.trim(), 10);
    const validPid = Number.isInteger(markerPid) && markerPid > 0;
    // Markers from older versions carry no hostname and are judged by pid alone.
    if (validPid && (!markerHost || markerHost === hostname)) {
      // Our own pid is a leftover: containers reuse the same pid on restart.
      return markerPid === pid || !isProcessAliveFn(markerPid);
    }
    // Another host's pid (or a torn write) says nothing here; only age does.
    return now() - (await stat(stealingPath)).mtimeMs > staleMs;
  }

  /** Take the exclusive right to rewrite an existing lock file. */
  async function takeMarker(): Promise<boolean> {
    for (;;) {
      try {
        await writeFile(stealingPath, `${pid}\n${hostname}\n`, { encoding: "utf8", flag: "wx" });
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      try {
        if (!(await isMarkerAbandoned())) return false;
      } catch (err) {
        // Released between our create and read: simply try again.
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      await unlinkQuiet(stealingPath);
    }
  }

  async function tryStealStaleLock(existing: LockPayload | null): Promise<boolean> {
    if (!(await takeMarker())) return false;

    // We hold the stealing marker. Re-check that the lock is still the stale
    // one we judged; its owner may have renewed it, or another contender may
    // have replaced it meanwhile.
    try {
      const current = await readLockFile(lockFile);
      const unchanged =
        current === null
          ? existing === null
          : existing !== null &&
            sameOwner(current, existing) &&
            current.renewedAt === existing.renewedAt;
      if (!unchanged) return false;
      await writeFile(lockFile, serializeLock(payload), { encoding: "utf8", flag: "w" });
      return true;
    } finally {
      await unlinkQuiet(stealingPath);
    }
  }

  /** Extend the lease. Returns the new owner when the lock is no longer ours. */
  async function renewLease(): Promise<LockPayload | null> {
    // A busy marker means a contender is mid-check; the next tick retries.
    if (!(await takeMarker())) return null;
    try {
      const current = await readLockFile(lockFile);
      if (current && !sameOwner(current, payload)) return current;
      const renewed: LockPayload = { ...payload, renewedAt: new Date(now()).toISOString() };
      if (!current) {
        // Deleted under us: restore it, unless a contender is creating its own.
        await writeFile(lockFile, serializeLock(renewed), { encoding: "utf8", flag: "wx" });
      } else {
        // Replace atomically: a torn or failed write would look like a corrupt,
        // and therefore reclaimable, lock.
        const tmpFile = `${lockFile}.tmp`;
        try {
          await writeFile(tmpFile, serializeLock(renewed), "utf8");
          await rename(tmpFile, lockFile);
        } catch (err) {
          await unlinkQuiet(tmpFile);
          throw err;
        }
      }
      payload.renewedAt = renewed.renewedAt;
      return null;
    } finally {
      await unlinkQuiet(stealingPath);
    }
  }

  /** Start renewing the lock we just took and wrap it in a handle. */
  function hold(): InstanceLockHandle {
    let released = false;
    let renewal: Promise<void> | null = null;

    async function renewTick(): Promise<void> {
      try {
        const owner = await renewLease();
        if (!owner || released) return;
        clearInterval(timer);
        console.error(
          `[lock] lost instance lock at ${lockFile} to pid ${owner.pid} on ${owner.hostname}`,
        );
        opts.onLost?.(owner);
      } catch (err) {
        console.warn(`[lock] lease renewal failed: ${errorMessage(err)}`);
      }
    }

    const timer = setInterval(() => {
      renewal ??= renewTick().finally(() => {
        renewal = null;
      });
    }, renewMs);
    // The lease must never be what keeps the process alive.
    timer.unref();

    return {
      path: lockFile,
      payload,
      async release() {
        if (released) return;
        released = true;
        clearInterval(timer);
        try {
          // A renewal finishing later would recreate the file we remove here.
          await renewal;
          const existing = await readLockFile(lockFile);
          if (existing && sameOwner(existing, payload)) {
            await unlinkQuiet(lockFile);
          }
        } catch (err) {
          console.warn(`[lock] release failed: ${errorMessage(err)}`);
        }
      },
    };
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await tryCreate()) return hold();

    const existing = await readLockFile(lockFile);
    let reason = "lock file missing or unreadable/corrupt";
    if (existing) {
      const holder =
        `Another bot instance is already running (pid ${existing.pid} on ${existing.hostname}, ` +
        `lock ${lockFile}, acquired ${existing.acquiredAt}`;
      if (existing.hostname !== hostname) {
        const leaseAgeMs = now() - leaseTimeMs(existing);
        // An unparseable timestamp (NaN) can never expire, so treat it as corrupt.
        if (leaseAgeMs <= staleMs) {
          throw new InstanceLockError(
            `${holder}, lease renewed ${existing.renewedAt ?? "never"}). ` +
              `Stop that process before starting another — only one instance may own the cursor. ` +
              `If that host is gone, the lock can be reclaimed ${staleMs}ms after its last renewal.`,
          );
        }
        reason = `lease of pid ${existing.pid} on ${existing.hostname} exceeded the ${staleMs}ms stale budget`;
      } else if (existing.pid === pid) {
        reason = `same pid ${existing.pid} left a leftover lock`;
      } else if (isProcessAliveFn(existing.pid)) {
        throw new InstanceLockError(
          `${holder}). ` +
            `Stop that process before starting another — only one instance may own the cursor.`,
        );
      } else {
        reason = `pid ${existing.pid} is not running`;
      }
    }

    console.warn(`[lock] removing stale lock at ${lockFile}: ${reason}`);

    // Attempt atomic takeover via stealing marker.
    if (await tryStealStaleLock(existing)) return hold();

    // Another stealer won; loop to re-read and verify.
    await new Promise((r) => setTimeout(r, 10));
  }

  throw new InstanceLockError(`Could not acquire instance lock at ${lockFile} after retries`);
}
