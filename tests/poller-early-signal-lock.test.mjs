/**
 * Tests for the early SIGINT/SIGTERM handling that releases the instance lock
 * when a signal arrives before the full shutdown handlers are installed.
 *
 * Covers:
 *   - After poller.start() acquires the lock, a SIGTERM releases the lock file
 *     (before any full drain handlers exist).
 *   - Same for SIGINT.
 *   - detachEarlySignalHandlers() removes the early handlers, so a signal after
 *     that point does not take the early lock-release path.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createPoller } from "../dist/poller.js";
import { createTempDataDir } from "./helpers/temp-data.mjs";

const dataDir = await createTempDataDir("mimir-early-signal-");
test.after(() => dataDir.cleanup());

const MARKET_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const SQUAD_ID = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBF4";

function baseConfig(overrides = {}) {
  return {
    botToken: "fake-token",
    chatIds: ["-1001234567890"],
    marketContractId: MARKET_ID,
    squadContractId: SQUAD_ID,
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
    pollIntervalMs: 100_000,
    startLookbackLedgers: 60,
    cursorFile: dataDir.file("unused-cursor.json"),
    maxNotificationsPerCycle: 5,
    shutdownTimeoutMs: 5_000,
    ...overrides,
  };
}

function healthyServer() {
  return {
    getHealth: async () => ({ status: "healthy", oldestLedger: 4000, latestLedger: 5000 }),
    getEvents: async (req) => {
      const tip = 5000;
      return { events: [], cursor: `${BigInt(tip) << 32n}-0`, latestLedger: tip };
    },
  };
}

/** Wait until the lock file exists (start() acquired it) or timeout. */
async function waitForLock(lockFile, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(lockFile)) {
    if (Date.now() > deadline) throw new Error(`waitForLock timed out: ${lockFile}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Wait until the stubbed process.exit has been called (it runs after the async lock release). */
async function waitForExit(calls, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (calls.length === 0) {
    if (Date.now() > deadline) throw new Error("waitForExit timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Wait until the lock file is gone (released) or timeout. */
async function waitForUnlock(lockFile, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (existsSync(lockFile)) {
    if (Date.now() > deadline) throw new Error(`waitForUnlock timed out: ${lockFile}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

// The early handler calls process.exit(), which would kill the test runner.
// Stub process.exit during each test and restore afterwards.
function stubExit() {
  const original = process.exit;
  const calls = [];
  process.exit = ((code) => {
    calls.push(code);
  });
  return {
    calls,
    restore() {
      process.exit = original;
    },
  };
}

test("early SIGTERM after lock acquisition releases the instance lock", async () => {
  const cursorFile = dataDir.file("cursor-sigterm.json");
  const lockFile = path.join(path.dirname(cursorFile), "poller.lock");
  const config = baseConfig({ cursorFile, lockFile });

  const poller = createPoller({ config, server: healthyServer(), send: async () => {} });
  const exitStub = stubExit();

  try {
    await poller.start();
    await waitForLock(lockFile);
    assert.ok(existsSync(lockFile), "lock should exist after start()");

    // Simulate a signal arriving before the full shutdown handlers are wired.
    process.emit("SIGTERM", "SIGTERM");

    await waitForUnlock(lockFile);
    assert.equal(existsSync(lockFile), false, "lock must be released by the early handler");
    await waitForExit(exitStub.calls);
    assert.ok(exitStub.calls.length > 0, "early handler should call process.exit");
  } finally {
    exitStub.restore();
    poller.detachEarlySignalHandlers();
    poller.stop();
  }
});

test("early SIGINT after lock acquisition releases the instance lock", async () => {
  const cursorFile = dataDir.file("cursor-sigint.json");
  const lockFile = path.join(path.dirname(cursorFile), "poller.lock");
  const config = baseConfig({ cursorFile, lockFile });

  const poller = createPoller({ config, server: healthyServer(), send: async () => {} });
  const exitStub = stubExit();

  try {
    await poller.start();
    await waitForLock(lockFile);

    process.emit("SIGINT", "SIGINT");

    await waitForUnlock(lockFile);
    assert.equal(existsSync(lockFile), false, "lock must be released by the early handler");
    await waitForExit(exitStub.calls);
    assert.ok(exitStub.calls.length > 0, "early handler should call process.exit");
  } finally {
    exitStub.restore();
    poller.detachEarlySignalHandlers();
    poller.stop();
  }
});

test("detachEarlySignalHandlers removes the early handler so it does not fire", async () => {
  const cursorFile = dataDir.file("cursor-detach.json");
  const lockFile = path.join(path.dirname(cursorFile), "poller.lock");
  const config = baseConfig({ cursorFile, lockFile });

  const poller = createPoller({ config, server: healthyServer(), send: async () => {} });
  const exitStub = stubExit();

  try {
    await poller.start();
    await waitForLock(lockFile);

    // Simulate index.ts wiring its full shutdown path:
    poller.detachEarlySignalHandlers();

    process.emit("SIGTERM", "SIGTERM");

    // Give any (incorrectly still-installed) handler a moment to run.
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(
      exitStub.calls.length,
      0,
      "detached early handler must not call process.exit",
    );
    assert.ok(existsSync(lockFile), "lock stays held when early handler is detached");
  } finally {
    exitStub.restore();
    poller.stop();
  }
});
