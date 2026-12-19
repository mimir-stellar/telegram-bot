import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  acquireInstanceLock,
  InstanceLockError,
  isProcessAlive,
} from "../dist/instanceLock.js";

async function tempLockPath(name = "poller.lock") {
  const dir = await mkdtemp(path.join(tmpdir(), "mimir-lock-"));
  return path.join(dir, name);
}

test("acquireInstanceLock succeeds and writes pid-only payload", async () => {
  const lockFile = await tempLockPath();
  const handle = await acquireInstanceLock(lockFile, {
    pid: process.pid,
    hostname: "test-host",
    now: () => Date.parse("2026-09-24T00:00:00.000Z"),
  });

  const raw = await readFile(lockFile, "utf8");
  const parsed = JSON.parse(raw);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.pid, process.pid);
  assert.equal(parsed.hostname, "test-host");
  assert.equal(parsed.acquiredAt, "2026-09-24T00:00:00.000Z");
  assert.equal(parsed.renewedAt, "2026-09-24T00:00:00.000Z");
  // Never persist secrets in the lock file.
  assert.equal("token" in parsed, false);
  assert.equal("botToken" in parsed, false);
  assert.match(raw, /^\{/);

  await handle.release();
  await assert.rejects(readFile(lockFile, "utf8"), { code: "ENOENT" });
});

test("second acquire against a live holder fails loud", async () => {
  const lockFile = await tempLockPath();
  const first = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "a" });

  await assert.rejects(
    () => acquireInstanceLock(lockFile, { pid: process.pid + 1_000_000, hostname: "b" }),
    (err) => {
      assert.ok(err instanceof InstanceLockError);
      assert.match(err.message, /already running|active lock/i);
      assert.doesNotMatch(err.message, /ghp_|BOT_TOKEN|eyJ/);
      return true;
    },
  );

  await first.release();
});

test("remote-host lock is NOT stolen within staleMs even when its pid is not running locally", async () => {
  const lockFile = await tempLockPath();
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  assert.equal(isProcessAlive(deadPid), false);

  const baseNow = Date.parse("2026-12-19T12:00:00.000Z");
  await writeFile(
    lockFile,
    `${JSON.stringify(
      {
        version: 1,
        pid: deadPid,
        hostname: "host-a",
        acquiredAt: new Date(baseNow).toISOString(),
        renewedAt: new Date(baseNow).toISOString(),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  await assert.rejects(
    () =>
      acquireInstanceLock(lockFile, {
        pid: process.pid,
        hostname: "host-b",
        staleMs: 60_000,
        now: () => baseNow + 59_999,
      }),
    (err) => {
      assert.ok(err instanceof InstanceLockError);
      assert.match(err.message, /host-a/);
      assert.match(err.message, /active lock/i);
      return true;
    },
  );

  // Even when PID collides (e.g. PID 1 in containers on two hosts), remote lock is still respected.
  await assert.rejects(
    () =>
      acquireInstanceLock(lockFile, {
        pid: deadPid,
        hostname: "host-b",
        staleMs: 60_000,
        now: () => baseNow + 30_000,
      }),
    InstanceLockError,
  );
});

test("remote-host lock IS reclaimed once renewed lease exceeds staleMs", async () => {
  const lockFile = await tempLockPath();
  const baseNow = Date.parse("2026-12-19T12:00:00.000Z");
  let clock = baseNow;

  const first = await acquireInstanceLock(lockFile, {
    pid: 1,
    hostname: "host-a",
    staleMs: 60_000,
    now: () => clock,
  });

  // Renew at t + 45s: acquiredAt is now 90s old at t + 90s, but renewedAt is only 45s old (< 60s).
  clock = baseNow + 45_000;
  assert.equal(await first.renew(), true);
  const renewedPayload = JSON.parse(await readFile(lockFile, "utf8"));
  assert.equal(renewedPayload.acquiredAt, new Date(baseNow).toISOString());
  assert.equal(renewedPayload.renewedAt, new Date(baseNow + 45_000).toISOString());

  clock = baseNow + 90_000;
  await assert.rejects(
    () =>
      acquireInstanceLock(lockFile, {
        pid: 1,
        hostname: "host-b",
        staleMs: 60_000,
        now: () => clock,
      }),
    InstanceLockError,
  );

  // At t + 105s, age since renewedAt (45s) is 60_000ms >= staleMs -> reclaim succeeds.
  clock = baseNow + 105_000;
  const second = await acquireInstanceLock(lockFile, {
    pid: 1,
    hostname: "host-b",
    staleMs: 60_000,
    now: () => clock,
  });
  const after = JSON.parse(await readFile(lockFile, "utf8"));
  assert.equal(after.hostname, "host-b");
  assert.equal(after.renewedAt, new Date(baseNow + 105_000).toISOString());

  // First holder's renew() and release() must not touch host-b's lock even with matching pid.
  assert.equal(await first.renew(), false);
  await first.release();
  const stillSecond = JSON.parse(await readFile(lockFile, "utf8"));
  assert.equal(stillSecond.hostname, "host-b");

  await second.release();
});

test("same-host dead pid is reclaimed immediately even within staleMs", async () => {
  const lockFile = await tempLockPath();
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  assert.equal(isProcessAlive(deadPid), false);

  const baseNow = Date.parse("2026-12-19T12:00:00.000Z");
  await writeFile(
    lockFile,
    `${JSON.stringify(
      {
        version: 1,
        pid: deadPid,
        hostname: "same-host",
        acquiredAt: new Date(baseNow).toISOString(),
        renewedAt: new Date(baseNow).toISOString(),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const handle = await acquireInstanceLock(lockFile, {
    pid: process.pid,
    hostname: "same-host",
    staleMs: 60_000,
    now: () => baseNow + 1_000,
  });
  const parsed = JSON.parse(await readFile(lockFile, "utf8"));
  assert.equal(parsed.pid, process.pid);
  assert.equal(parsed.hostname, "same-host");
  await handle.release();
});

test("rejects non-positive or non-finite staleMs", async () => {
  const lockFile = await tempLockPath();
  await assert.rejects(
    () => acquireInstanceLock(lockFile, { staleMs: 0 }),
    InstanceLockError,
  );
  await assert.rejects(
    () => acquireInstanceLock(lockFile, { staleMs: -100 }),
    InstanceLockError,
  );
  await assert.rejects(
    () => acquireInstanceLock(lockFile, { staleMs: Number.NaN }),
    InstanceLockError,
  );
});

test("renewIntervalMs periodically advances renewedAt until release", async () => {
  const lockFile = await tempLockPath();
  let clock = Date.parse("2026-12-19T12:00:00.000Z");
  const handle = await acquireInstanceLock(lockFile, {
    pid: process.pid,
    hostname: "auto-renew-host",
    staleMs: 60_000,
    renewIntervalMs: 15,
    now: () => {
      clock += 1_000;
      return clock;
    },
  });

  const initialRenewedAt = handle.payload.renewedAt;
  await new Promise((r) => setTimeout(r, 45));
  const onDisk = JSON.parse(await readFile(lockFile, "utf8"));
  assert.notEqual(onDisk.renewedAt, initialRenewedAt);
  await handle.release();
});

test("stale lock with dead pid is stolen on restart", async () => {
  const lockFile = await tempLockPath();
  // Pid 1 is almost never our process; pick a definitely-dead pid.
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  assert.equal(isProcessAlive(deadPid), false);

  await writeFile(
    lockFile,
    `${JSON.stringify({ version: 1, pid: deadPid, hostname: "gone", acquiredAt: "2020-01-01T00:00:00.000Z" }, null, 2)}\n`,
    "utf8",
  );

  const handle = await acquireInstanceLock(lockFile, {
    pid: process.pid,
    hostname: "restarted",
  });
  const parsed = JSON.parse(await readFile(lockFile, "utf8"));
  assert.equal(parsed.pid, process.pid);
  assert.equal(parsed.hostname, "restarted");
  await handle.release();
});

test("corrupt lock file is treated as stale and replaced", async () => {
  const lockFile = await tempLockPath();
  await writeFile(lockFile, "not-json{{{", "utf8");
  const handle = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "recover" });
  const parsed = JSON.parse(await readFile(lockFile, "utf8"));
  assert.equal(parsed.pid, process.pid);
  await handle.release();
});

test("release is idempotent and does not unlink a foreign lock", async () => {
  const lockFile = await tempLockPath();
  const handle = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "mine" });
  await handle.release();
  await handle.release();

  // Simulate another instance taking ownership after we released.
  await writeFile(
    lockFile,
    `${JSON.stringify({ version: 1, pid: process.pid + 1, hostname: "other", acquiredAt: new Date().toISOString() }, null, 2)}\n`,
    "utf8",
  );
  // Releasing again must not steal the foreign lock (released flag is set).
  await handle.release();
  const parsed = JSON.parse(await readFile(lockFile, "utf8"));
  assert.equal(parsed.hostname, "other");
});

test("isProcessAlive reports the current pid", () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(0), false);
});
