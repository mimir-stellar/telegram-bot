/**
 * Exclusive instance lock — only one notifier process may own the cursor.
 *
 * Two processes against the same `CURSOR_FILE` race on write-then-rename and
 * double-post the same events to Telegram. The lock sits next to the cursor by
 * default and records only pid / hostname / acquisition & lease-renewal
 * timestamps — never tokens or keys.
 *
 * Acquisition is exclusive-create (`O_EXCL` / `wx`). Reclaiming an existing
 * lock honors both hostname and the `staleMs` lease budget:
 * - On the **same host**, a dead local PID (or matching PID leftover) can be
 *   reclaimed immediately, while a live local PID always fails loud.
 * - On a **different host** (e.g. shared volume across containers/nodes), the
 *   local PID table cannot determine remote liveness; the lock is treated as
 *   active until its renewed lease timestamp (`renewedAt`, falling back to
 *   `acquiredAt` for legacy v1 files) exceeds `staleMs`.
 * - A corrupt/unreadable lock file is treated as stale and replaced.
 */

import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_LOCK_STALE_MS = 24 * 60 * 60 * 1000;
/** Default background lease renewal cadence (1/4 of stale budget). */
export const DEFAULT_LOCK_RENEW_INTERVAL_MS = Math.floor(DEFAULT_LOCK_STALE_MS / 4);

export interface LockPayload {
  version: 1;
  pid: number;
  hostname: string;
  acquiredAt: string;
  /** Most recent lease renewal timestamp (ISO-8601). */
  renewedAt: string;
}

export interface InstanceLockHandle {
  path: string;
  payload: LockPayload;
  /** Refresh `renewedAt` on disk if this handle still owns the lock. */
  renew: () => Promise<boolean>;
  release: () => Promise<void>;
}

export class InstanceLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstanceLockError";
  }
}

export interface AcquireLockOptions {
  /** Lease expiry ceiling in milliseconds before a remote lock can be reclaimed. */
  staleMs?: number;
  /** Optional background lease-renewal interval in milliseconds (unref'd timer). */
  renewIntervalMs?: number;
  pid?: number;
  hostname?: string;
  now?: () => number;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** True when `pid` exists on the local host (or is unsignalable — treat as alive). */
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

async function readLockFile(lockFile: string): Promise<LockPayload | null> {
  try {
    const raw = await readFile(lockFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (parsed.version !== 1 || typeof parsed.pid !== "number") return null;
    if (typeof parsed.hostname !== "string" || typeof parsed.acquiredAt !== "string") return null;
    const renewedAt = typeof parsed.renewedAt === "string" ? parsed.renewedAt : parsed.acquiredAt;
    return {
      version: 1,
      pid: parsed.pid,
      hostname: parsed.hostname,
      acquiredAt: parsed.acquiredAt,
      renewedAt,
    };
  } catch {
    return null;
  }
}

async function unlinkQuiet(lockFile: string): Promise<void> {
  try {
    await unlink(lockFile);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
  }
}

function leaseAgeMs(existing: LockPayload, nowMs: number): number {
  const leaseTs = Date.parse(existing.renewedAt || existing.acquiredAt);
  return Number.isFinite(leaseTs) ? nowMs - leaseTs : Number.POSITIVE_INFINITY;
}

async function writeLockAtomic(lockFile: string, payload: LockPayload): Promise<void> {
  const tmpFile = `${lockFile}.${process.pid}.${Date.now()}.tmp`;
  const data = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    await writeFile(tmpFile, data, "utf8");
    await rename(tmpFile, lockFile);
  } catch (err) {
    await unlinkQuiet(tmpFile).catch(() => {});
    throw err;
  }
}

/**
 * Acquire an exclusive lock at `lockFile`.
 *
 * @throws {InstanceLockError} when another live instance (local live PID or
 *   unexpired remote-host lease) holds the lock.
 */
export async function acquireInstanceLock(
  lockFile: string,
  opts: AcquireLockOptions = {},
): Promise<InstanceLockHandle> {
  const pid = opts.pid ?? process.pid;
  const hostname = opts.hostname ?? os.hostname();
  const now = opts.now ?? Date.now;
  const staleMs = opts.staleMs ?? DEFAULT_LOCK_STALE_MS;
  if (!Number.isFinite(staleMs) || staleMs <= 0) {
    throw new InstanceLockError(`staleMs must be a positive finite number (got ${String(staleMs)})`);
  }

  await mkdir(path.dirname(lockFile), { recursive: true });

  const initialTimestamp = new Date(now()).toISOString();
  const payload: LockPayload = {
    version: 1,
    pid,
    hostname,
    acquiredAt: initialTimestamp,
    renewedAt: initialTimestamp,
  };

  async function tryCreate(): Promise<boolean> {
    try {
      const fh = await open(lockFile, "wx");
      try {
        await fh.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
      } finally {
        await fh.close();
      }
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      throw err;
    }
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await tryCreate()) {
      let released = false;
      let renewTimer: ReturnType<typeof setInterval> | null = null;

      const renew = async (): Promise<boolean> => {
        if (released) return false;
        const existing = await readLockFile(lockFile);
        if (!existing || existing.pid !== pid || existing.hostname !== hostname) {
          return false;
        }
        const nextRenewedAt = new Date(now()).toISOString();
        const updated: LockPayload = { ...payload, renewedAt: nextRenewedAt };
        await writeLockAtomic(lockFile, updated);
        payload.renewedAt = nextRenewedAt;
        return true;
      };

      if (opts.renewIntervalMs !== undefined && opts.renewIntervalMs > 0) {
        renewTimer = setInterval(() => {
          void renew().catch((err) => {
            console.warn(`[lock] lease renewal failed: ${errorMessage(err)}`);
          });
        }, opts.renewIntervalMs);
        renewTimer.unref?.();
      }

      return {
        path: lockFile,
        payload,
        renew,
        async release() {
          if (released) return;
          released = true;
          if (renewTimer) {
            clearInterval(renewTimer);
            renewTimer = null;
          }
          try {
            const existing = await readLockFile(lockFile);
            if (existing && existing.pid === pid && existing.hostname === hostname) {
              await unlinkQuiet(lockFile);
            }
          } catch (err) {
            console.warn(`[lock] release failed: ${errorMessage(err)}`);
          }
        },
      };
    }

    const existing = await readLockFile(lockFile);
    if (existing) {
      const sameHost = existing.hostname === hostname;
      const age = leaseAgeMs(existing, now());
      const expired = !Number.isFinite(age) || age >= staleMs;

      if (sameHost) {
        if (existing.pid !== pid && isProcessAlive(existing.pid)) {
          throw new InstanceLockError(
            `Another bot instance is already running (pid ${existing.pid} on ${existing.hostname}, ` +
              `lock ${lockFile}, acquired ${existing.acquiredAt}, renewed ${existing.renewedAt}). ` +
              `Stop that process before starting another — only one instance may own the cursor.`,
          );
        }
      } else if (!expired) {
        throw new InstanceLockError(
          `Another bot instance on host "${existing.hostname}" holds an active lock ` +
            `(pid ${existing.pid}, lock ${lockFile}, acquired ${existing.acquiredAt}, ` +
            `renewed ${existing.renewedAt}, stale budget ${staleMs}ms). ` +
            `Stop that host or wait for the lease to expire before starting another instance.`,
        );
      }

      const reason = sameHost
        ? existing.pid === pid
          ? `same pid ${existing.pid} on ${hostname} left a leftover lock`
          : `local pid ${existing.pid} on ${hostname} is not running`
        : `remote host "${existing.hostname}" (pid ${existing.pid}) lease expired (age ${Math.round(age)}ms >= ${staleMs}ms)`;

      console.warn(`[lock] removing stale lock at ${lockFile}: ${reason}`);
    } else {
      console.warn(`[lock] removing stale lock at ${lockFile}: lock file unreadable or corrupt`);
    }

    await unlinkQuiet(lockFile);
  }

  throw new InstanceLockError(`Could not acquire instance lock at ${lockFile} after retries`);
}
