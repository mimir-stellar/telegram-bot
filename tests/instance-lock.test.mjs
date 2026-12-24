import assert from "node:assert/strict";
import { mkdtemp, readFile, unlink, utimes, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  acquireInstanceLock,
  DEFAULT_LOCK_STALE_MS,
  InstanceLockError,
  isProcessAlive,
} from "../dist/instanceLock.js";
import { createPoller } from "../dist/poller.js";

async function tempLockFile(name = "poller.lock") {
  const dir = await mkdtemp(path.join(tmpdir(), "mimir-lock-"));
  return path.join(dir, name);
}

async function writeStaleLock(lockFile, payload) {
  await writeFile(lockFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

async function readLockMeta(lockFile) {
  return JSON.parse(await readFile(lockFile, "utf8"));
}

async function lockFileExists(lockFile) {
  try {
    const s = await stat(lockFile);
    return s.isFile();
  } catch {
    return false;
  }
}

test("acquireInstanceLock succeeds and writes pid-only payload", async () => {
  const lockFile = await tempLockFile();
  const handle = await acquireInstanceLock(lockFile, {
    pid: process.pid,
    hostname: "test-host",
    now: () => Date.parse("2026-09-24T00:00:00.000Z"),
  });

  const parsed = await readLockMeta(lockFile);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.pid, process.pid);
  assert.equal(parsed.hostname, "test-host");
  assert.equal(parsed.acquiredAt, "2026-09-24T00:00:00.000Z");
  // Never persist secrets in the lock file.
  assert.equal("token" in parsed, false);
  assert.equal("botToken" in parsed, false);

  await handle.release();
  assert.equal(await lockFileExists(lockFile), false);
});

test("second acquire against a live holder fails loud", async () => {
  const lockFile = await tempLockFile();
  const first = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "a" });

  await assert.rejects(
    () => acquireInstanceLock(lockFile, { pid: process.pid + 1_000_000, hostname: "b" }),
    (err) => {
      assert.ok(err instanceof InstanceLockError);
      assert.match(err.message, /Already running|already running/i);
      assert.doesNotMatch(err.message, /ghp_|BOT_TOKEN|eyJ/);
      return true;
    },
  );

  await first.release();
});

test("stale lock with dead pid is stolen on restart", async () => {
  const lockFile = await tempLockFile();
  // Pid 1 is almost never our process; pick a definitely-dead pid.
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  assert.equal(isProcessAlive(deadPid), false);

  await writeStaleLock(lockFile, { version: 1, pid: deadPid, hostname: "gone", acquiredAt: "2020-01-01T00:00:00.000Z" });

  const handle = await acquireInstanceLock(lockFile, {
    pid: process.pid,
    hostname: "restarted",
  });
  const parsed = await readLockMeta(lockFile);
  assert.equal(parsed.pid, process.pid);
  assert.equal(parsed.hostname, "restarted");
  await handle.release();
});

test("corrupt lock file is treated as stale and replaced", async () => {
  const lockFile = await tempLockFile();
  await writeFile(lockFile, "not-json{{{", "utf8");
  const handle = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "recover" });
  const parsed = await readLockMeta(lockFile);
  assert.equal(parsed.pid, process.pid);
  await handle.release();
});

test("release is idempotent and does not unlink a foreign lock", async () => {
  const lockFile = await tempLockFile();
  const handle = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "mine" });
  await handle.release();
  await handle.release();

  // Simulate another instance taking ownership after we released.
  await writeStaleLock(lockFile, { version: 1, pid: process.pid + 1, hostname: "other", acquiredAt: new Date().toISOString() });
  // Releasing again must not steal the foreign lock (released flag is set).
  await handle.release();
  const parsed = await readLockMeta(lockFile);
  assert.equal(parsed.hostname, "other");
});

test("isProcessAlive reports the current pid", () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(0), false);
});

// Mock isProcessAlive for testing - returns true for specific "live" PIDs
const LIVE_PIDS = new Set([100001, 100002, 200001, 200002, process.pid, process.pid + 1]);

function mockIsProcessAlive(pid) {
  return LIVE_PIDS.has(pid);
}

test("stealing marker prevents race when multiple processes target same stale lock", async () => {
  const lockFile = await tempLockFile();
  // Create a stale lock (dead pid)
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  assert.equal(isProcessAlive(deadPid), false);
  await writeStaleLock(lockFile, { version: 1, pid: deadPid, hostname: "gone", acquiredAt: "2020-01-01T00:00:00.000Z" });

  // Simulate two processes racing to steal the stale lock
  // Process A starts first and gets the stealing marker
  const handleA = await acquireInstanceLock(lockFile, { pid: 100001, hostname: "process-A", isProcessAlive: mockIsProcessAlive });
  
  // Process B tries to acquire but should fail because A holds the lock
  await assert.rejects(
    () => acquireInstanceLock(lockFile, { pid: 100002, hostname: "process-B", isProcessAlive: mockIsProcessAlive }),
    (err) => {
      assert.ok(err instanceof InstanceLockError);
      assert.match(err.message, /Already running|already running/i);
      return true;
    },
  );

  // Process A releases
  await handleA.release();
  
  // Now Process B can acquire
  const handleB = await acquireInstanceLock(lockFile, { pid: 100002, hostname: "process-B", isProcessAlive: mockIsProcessAlive });
  await handleB.release();
  assert.equal(await lockFileExists(lockFile), false);
});

test("stealing marker is cleaned up even if stealer crashes after writing lock", async () => {
  const lockFile = await tempLockFile();
  // Create a stale lock
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  await writeStaleLock(lockFile, { version: 1, pid: deadPid, hostname: "gone", acquiredAt: "2020-01-01T00:00:00.000Z" });

  // Simulate a stealer that gets the stealing marker and writes the lock
  // but crashes before cleaning up the marker.
  // Manually create the scenario: lock file with stealer's PID + stealing marker
  await writeStaleLock(lockFile, { version: 1, pid: 12345, hostname: "cleaner", acquiredAt: new Date().toISOString() });
  const markerPath = lockFile + ".stealing";
  await writeFile(markerPath, "12345\n", "utf8");

  // Next acquisition should clean up the abandoned marker and steal the lock
  const handle = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "cleaner" });
  
  // Marker should be gone
  try {
    await readFile(markerPath, "utf8");
    assert.fail("abandoned stealing marker should have been removed");
  } catch (err) {
    assert.equal(err.code, "ENOENT");
  }

  // Lock should now belong to cleaner (check before releasing)
  const parsed = await readLockMeta(lockFile);
  assert.equal(parsed.pid, process.pid);
  assert.equal(parsed.hostname, "cleaner");

  await handle.release();
});

test("two processes racing for fresh lock: exactly one wins", async () => {
  const lockFile = await tempLockFile();
  // No pre-existing lock

  // Process A tries to acquire
  const handleA = await acquireInstanceLock(lockFile, { pid: 200001, hostname: "process-A", isProcessAlive: mockIsProcessAlive });
  
  // Process B tries to acquire but should fail
  await assert.rejects(
    () => acquireInstanceLock(lockFile, { pid: 200002, hostname: "process-B", isProcessAlive: mockIsProcessAlive }),
    (err) => {
      assert.ok(err instanceof InstanceLockError);
      assert.match(err.message, /Already running|already running/i);
      return true;
    },
  );

  await handleA.release();
  assert.equal(await lockFileExists(lockFile), false);
});

test("stealing marker is cleaned up after successful takeover", async () => {
  const lockFile = await tempLockFile();
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  await writeStaleLock(lockFile, { version: 1, pid: deadPid, hostname: "gone", acquiredAt: "2020-01-01T00:00:00.000Z" });

  const handle = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "stealer" });
  await handle.release();

  // No .stealing marker should remain
  const markerPath = lockFile + ".stealing";
  try {
    await readFile(markerPath, "utf8");
    assert.fail("stealing marker should have been removed");
  } catch (err) {
    assert.equal(err.code, "ENOENT");
  }
});

test("abandoned stealing marker is removed by next contender", async () => {
  const lockFile = await tempLockFile();
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  await writeStaleLock(lockFile, { version: 1, pid: deadPid, hostname: "gone", acquiredAt: "2020-01-01T00:00:00.000Z" });

  // Manually create an abandoned stealing marker (pid 999999 which is dead)
  const markerPath = lockFile + ".stealing";
  await writeFile(markerPath, "999999\n", "utf8");

  const handle = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "cleaner" });
  await handle.release();

  // Marker should be gone
  try {
    await readFile(markerPath, "utf8");
    assert.fail("abandoned stealing marker should have been removed");
  } catch (err) {
    assert.equal(err.code, "ENOENT");
  }
});

// ── Host and lease awareness ────────────────────────────────────────────────

const T0 = Date.parse("2026-09-24T00:00:00.000Z");
const STALE_MS = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const foreignLock = (overrides = {}) => ({
  version: 1,
  pid: 4242,
  hostname: "host-a",
  acquiredAt: iso(T0),
  renewedAt: iso(T0),
  ...overrides,
});
/** Contender on host-b, where no foreign pid is ever running. */
const contend = (lockFile, nowMs, overrides = {}) =>
  acquireInstanceLock(lockFile, {
    pid: 7,
    hostname: "host-b",
    staleMs: STALE_MS,
    now: () => nowMs,
    isProcessAlive: () => false,
    ...overrides,
  });

async function waitFor(check, message) {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out: ${message}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("a foreign lock within its lease is refused even though its pid is not running here", async () => {
  const lockFile = await tempLockFile();
  await writeStaleLock(lockFile, foreignLock());
  const before = await readFile(lockFile, "utf8");

  await assert.rejects(contend(lockFile, T0 + 1_000), (err) => {
    assert.ok(err instanceof InstanceLockError);
    assert.match(err.message, /already running \(pid 4242 on host-a/);
    return true;
  });
  assert.equal(await readFile(lockFile, "utf8"), before);
});

test("a foreign lock is reclaimed only once its lease exceeds staleMs", async () => {
  const lockFile = await tempLockFile();
  await writeStaleLock(lockFile, foreignLock());

  await assert.rejects(contend(lockFile, T0 + STALE_MS), InstanceLockError);
  const handle = await contend(lockFile, T0 + STALE_MS + 1);
  assert.equal((await readLockMeta(lockFile)).hostname, "host-b");
  await handle.release();
});

test("a renewed lease outlives an old acquiredAt", async () => {
  const lockFile = await tempLockFile();
  const nowMs = T0 + 100 * STALE_MS;
  await writeStaleLock(lockFile, foreignLock({ renewedAt: iso(nowMs - 1_000) }));
  await assert.rejects(contend(lockFile, nowMs), InstanceLockError);
});

test("a foreign lock without renewedAt is aged from acquiredAt", async () => {
  const lockFile = await tempLockFile();
  await writeStaleLock(lockFile, foreignLock({ renewedAt: undefined }));
  await assert.rejects(contend(lockFile, T0 + 1_000), InstanceLockError);
  await (await contend(lockFile, T0 + STALE_MS + 1)).release();
});

test("a foreign lock sharing our pid is not mistaken for our own leftover", async () => {
  const lockFile = await tempLockFile();
  await writeStaleLock(lockFile, foreignLock({ pid: 7 }));
  await assert.rejects(contend(lockFile, T0 + 1_000), InstanceLockError);
});

test("an expired foreign lease is reclaimed even if its pid exists locally", async () => {
  const lockFile = await tempLockFile();
  await writeStaleLock(lockFile, foreignLock());
  const handle = await contend(lockFile, T0 + STALE_MS + 1, { isProcessAlive: () => true });
  await handle.release();
});

test("on the same host pid liveness decides, regardless of lease age", async () => {
  const lockFile = await tempLockFile();
  // Dead pid with a fresh lease: a supervisor restart must not wait.
  await writeStaleLock(lockFile, foreignLock({ hostname: "host-b" }));
  await (await contend(lockFile, T0 + 1)).release();

  // Live pid with an expired lease: still the owner.
  await writeStaleLock(lockFile, foreignLock({ hostname: "host-b" }));
  await assert.rejects(
    contend(lockFile, T0 + 10 * STALE_MS, { isProcessAlive: () => true }),
    InstanceLockError,
  );
});

test("the holder renews its lease, keeping other hosts out, until release", async () => {
  const lockFile = await tempLockFile();
  let nowMs = T0;
  const handle = await acquireInstanceLock(lockFile, {
    pid: 4242,
    hostname: "host-a",
    staleMs: STALE_MS,
    renewMs: 5,
    now: () => nowMs,
  });
  nowMs = T0 + 10 * STALE_MS;
  await waitFor(() => handle.payload.renewedAt === iso(nowMs), "lease renewal");

  const meta = await readLockMeta(lockFile);
  assert.equal(meta.acquiredAt, iso(T0));
  assert.equal(meta.renewedAt, iso(nowMs));
  await assert.rejects(contend(lockFile, nowMs + 1_000), InstanceLockError);

  await handle.release();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(await lockFileExists(lockFile), false, "renewal must not recreate a released lock");
});

test("renewal restores a lock file deleted while held", async () => {
  const lockFile = await tempLockFile();
  const handle = await acquireInstanceLock(lockFile, { hostname: "host-a", renewMs: 200 });
  await unlink(lockFile);
  await waitFor(() => lockFileExists(lockFile), "lock restored");
  await handle.release();
  assert.equal(await lockFileExists(lockFile), false);
});

test("a holder whose lease was taken over reports it and leaves the new lock alone", async () => {
  const lockFile = await tempLockFile();
  const lost = [];
  const handle = await acquireInstanceLock(lockFile, {
    pid: 4242,
    hostname: "host-a",
    renewMs: 5,
    onLost: (owner) => lost.push(owner),
  });
  // Same pid on another host, as with two containers.
  const taken = foreignLock({ hostname: "host-b" });
  await waitFor(async () => {
    await writeStaleLock(lockFile, taken);
    await new Promise((r) => setTimeout(r, 20));
    return lost.length > 0;
  }, "takeover detected");

  await handle.release();
  assert.equal(lost.length, 1);
  assert.equal(lost[0].hostname, "host-b");
  assert.deepEqual(await readLockMeta(lockFile), taken);
});

test("a foreign stealing marker is honored until it is older than staleMs", async () => {
  const lockFile = await tempLockFile();
  const markerPath = lockFile + ".stealing";
  const nowMs = T0 + 10 * STALE_MS;
  await writeStaleLock(lockFile, foreignLock());
  await writeFile(markerPath, "4242\nhost-c\n", "utf8");

  await utimes(markerPath, new Date(nowMs - 1_000), new Date(nowMs - 1_000));
  await assert.rejects(contend(lockFile, nowMs), InstanceLockError);
  assert.equal((await readLockMeta(lockFile)).hostname, "host-a");

  await utimes(markerPath, new Date(T0), new Date(T0));
  await (await contend(lockFile, nowMs)).release();
  assert.equal(await lockFileExists(markerPath), false);
});

test("a marker left by our own pid on this host does not block a restart", async () => {
  const lockFile = await tempLockFile();
  await writeStaleLock(lockFile, foreignLock({ hostname: "host-b", pid: 7 }));
  await writeFile(lockFile + ".stealing", "7\nhost-b\n", "utf8");
  await (await contend(lockFile, T0, { isProcessAlive: () => true })).release();
});

test("the poller stops when another host has taken over its lock", async (t) => {
  // Only the lease uses setInterval; the poll loop keeps its real timers.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const lockFile = await tempLockFile();
  const poller = createPoller({
    config: {
      botToken: "fake-token",
      chatIds: ["-1001234567890"],
      marketContractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      squadContractId: "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBF4",
      rpcUrl: "https://rpc.example.invalid",
      horizonUrl: "https://horizon.example.invalid",
      networkPassphrase: "Test SDF Network ; September 2015",
      pollIntervalMs: 100_000,
      startLookbackLedgers: 60,
      cursorFile: path.join(path.dirname(lockFile), "cursor.json"),
      lockFile,
      maxNotificationsPerCycle: 5,
    },
    server: {
      getHealth: async () => ({ status: "healthy", oldestLedger: 4000, latestLedger: 5000 }),
      getEvents: async () => ({ events: [], cursor: `${5000n << 32n}-0`, latestLedger: 5000 }),
    },
    send: async () => {},
  });

  try {
    await poller.start();
    assert.equal(poller.status().running, true);

    const taken = foreignLock();
    await writeStaleLock(lockFile, taken);
    t.mock.timers.tick(DEFAULT_LOCK_STALE_MS / 4);

    await waitFor(() => !poller.status().running, "poller stopped");
    assert.deepEqual(await readLockMeta(lockFile), taken);
  } finally {
    poller.detachEarlySignalHandlers();
    await poller.stop();
  }
});

test("acquireInstanceLock reports EACCES/EROFS with path and fix", async () => {
  if (process.platform === "win32" || (process.getuid && process.getuid() === 0)) {
    // Root bypasses directory permissions and Windows ignores chmod on directories.
    return;
  }
  const dir = await mkdtemp(path.join(tmpdir(), "mimir-lock-ro-"));
  const { chmod } = await import("node:fs/promises");
  await chmod(dir, 0o555);
  const lockFile = path.join(dir, "nested", "poller.lock");

  await assert.rejects(
    () => acquireInstanceLock(lockFile, { pid: process.pid, hostname: "ro" }),
    (err) => {
      assert.ok(err instanceof InstanceLockError);
      assert.match(err.message, /Cannot create instance lock at/);
      assert.match(err.message, new RegExp(lockFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.match(err.message, /INSTANCE_LOCK_FILE/);
      assert.match(err.message, /EACCES|EROFS/);
      assert.ok(err.code === "EACCES" || err.code === "EROFS");
      return true;
    },
  );
});
