import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";

import { appendAuditFile, auditEntry } from "../dist/audit.js";
import { createDeadLetterQueue } from "../dist/deadLetter.js";
import { createPoller, parseAndMigrateCursorFile } from "../dist/poller.js";
import { writeStatusFile } from "../dist/status.js";
import { claimCreatedEvent, MARKET_CONTRACT, SQUAD_CONTRACT } from "./fixtures/events.mjs";

/**
 * Filesystem fault injection for state-file writers.
 *
 * `mock.method` cannot redefine the non-configurable `fs/promises` exports that
 * the dist modules bind at import time, and live bindings cannot be swapped.
 * Instead we inject real disk faults with read-only directories (POSIX chmod).
 * On Windows chmod read-only directories are not enforced, so those cases are
 * skipped with a reason.
 *
 * For every writer we assert:
 *  - the error is logged with redaction (no secret leaks through),
 *  - the previous file content is intact,
 *  - the process keeps running (no throw, poller survives).
 */

const isWindows = process.platform === "win32";
// root bypasses POSIX permission checks, so a read-only directory injects no
// fault there.
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const BOT_TOKEN = "123456789:" + "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";

function faultTest(name, fn) {
  const skip = isWindows
    ? "chmod read-only directories are not enforced on Windows"
    : isRoot
      ? "running as root, which ignores file permissions"
      : false;
  return test(name, { skip }, async () => {
    await withFaultDir(fn);
  });
}

function baseConfig(overrides = {}) {
  return {
    marketContractId: "C" + "A".repeat(55),
    squadContractId: "C" + "B".repeat(55),
    rpcUrl: "https://example.invalid/rpc",
    horizonUrl: "https://example.invalid/horizon",
    networkPassphrase: "Test SDF Network ; September 2015",
    botToken: BOT_TOKEN,
    chatIds: ["-1001234567890"],
    pollIntervalMs: 5_000,
    startLookbackLedgers: 60,
    maxNotificationsPerCycle: 20,
    ...overrides,
  };
}

/** Minimal RPC server: healthy, returns an empty page with no cursor. */
function emptyServer() {
  return {
    getHealth: async () => ({
      status: "ok",
      latestLedger: 4226733,
      oldestLedger: 4105773,
    }),
    getEvents: async () => ({
      events: [],
      cursor: null,
      latestLedger: 4226733,
      oldestLedger: 4105773,
    }),
  };
}

/** Capture console.error output; restore in a finally. */
function captureErrors() {
  const errors = [];
  const restore = mock.method(
    console,
    "error",
    (...args) => errors.push(args.join(" ")),
  );
  return { errors, restore };
}

/**
 * Run `run(dir)` in a fresh temp directory. The directory starts writable so a
 * case can seed its "previous" file first; each case then makes the directory
 * (or the file) read-only itself before exercising the writer.
 */
async function withFaultDir(run) {
  const dir = await mkdtemp(path.join(tmpdir(), "mimir-fs-"));
  try {
    return await run(dir);
  } finally {
    await chmod(dir, 0o777).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

// ── Status file ──────────────────────────────────────────────────────────────

faultTest(
  "writeStatusFile degrades on EACCES: logs redacted, keeps previous content, returns false",
  async (dir) => {
    const file = path.join(dir, "status.json");
    const previous = JSON.stringify({ cycles: 1, generatedAt: "2026-01-01T00:00:00.000Z" }) + "\n";
    await writeFile(file, previous, "utf8");
    await chmod(dir, 0o555);

    const { errors, restore } = captureErrors();
    try {
      const ok = await writeStatusFile(file, {
        schemaVersion: 1,
        generatedAt: "2026-01-02T00:00:00.000Z",
        cycles: 2,
      });
      assert.equal(ok, false, "writeStatusFile must not throw on an unwritable file");
      assert.ok(
        errors.some((e) => e.includes("could not write")),
        "expected a write failure log",
      );
      assert.ok(
        !errors.some((e) => e.includes(BOT_TOKEN)),
        "bot token must not leak into the status write error log",
      );
      assert.equal(
        await readFile(file, "utf8"),
        previous,
        "previous status file content must be intact",
      );
    } finally {
      restore();
    }
  },
);

// ── Dead-letter file ─────────────────────────────────────────────────────────

faultTest(
  "dead-letter queue degrades on EACCES: logs redacted, keeps previous content, stays in memory",
  async (dir) => {
    const file = path.join(dir, "dead-letter.json");
    const previous = JSON.stringify({
      version: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
      entries: [],
    });
    await writeFile(file, previous, "utf8");
    await chmod(dir, 0o555);

    const { errors, restore } = captureErrors();
    try {
      const queue = createDeadLetterQueue({
        filePath: file,
        maxEntries: 5,
        maxAttempts: 3,
        secrets: [BOT_TOKEN],
        now: () => 1_700_000_000_000,
      });
      await queue.load();
      assert.equal(queue.stats().depth, 0);

      const entry = await queue.enqueue({
        source: "market",
        ledger: 1,
        eventName: "claim_cancelled",
        text: "parked message",
        error: new Error(`boom ${BOT_TOKEN}`),
      });
      assert.equal(entry.ledger, 1, "entry must be retained in memory");
      assert.equal(queue.stats().depth, 1, "in-memory depth must reflect the enqueue");

      assert.ok(
        errors.some((e) => e.includes("could not persist queue")),
        "expected a persist failure log",
      );
      assert.ok(
        !errors.some((e) => e.includes(BOT_TOKEN)),
        "bot token must not leak from the persist error log",
      );
      assert.equal(
        await readFile(file, "utf8"),
        previous,
        "previous dead-letter file content must be intact",
      );
    } finally {
      restore();
    }
  },
);

// ── Audit file ───────────────────────────────────────────────────────────────

faultTest(
  "audit append degrades on EACCES: logs redacted via the poller, keeps previous content",
  async (dir) => {
    const file = path.join(dir, "audit.jsonl");
    const previous = '{"v":1,"t":1700000000000,"kind":"boot"}\n';
    await writeFile(file, previous, "utf8");
    // appendAuditFile appends to an existing file, so the file itself must be
    // read-only to force EACCES (a read-only directory only blocks new files).
    await chmod(file, 0o444);

    const { errors, restore } = captureErrors();
    try {
      // appendAuditFile itself throws: it does not catch persistence errors.
      await assert.rejects(
        appendAuditFile(file, [auditEntry("boot")]),
        (err) => err.code === "EACCES",
        "appendAuditFile must surface the EACCES error",
      );
      assert.equal(
        await readFile(file, "utf8"),
        previous,
        "previous audit file content must be intact after a failed append",
      );

      // Through the poller the failure is caught, logged redacted, and the
      // poller keeps running.
      const poller = createPoller({
        config: { ...baseConfig(), auditFile: file, persistAudit: true },
        server: emptyServer(),
        send: async () => undefined,
      });
      poller.audit.record(auditEntry("send_failed", { detail: `token ${BOT_TOKEN}` }));
      await poller.flushAuditFile();

      assert.ok(
        errors.some((e) => e.includes("could not append audit log")),
        "expected an audit append failure log",
      );
      assert.ok(
        !errors.some((e) => e.includes(BOT_TOKEN)),
        "bot token must not leak from the audit error log",
      );
      assert.equal(
        await readFile(file, "utf8"),
        previous,
        "audit file content must be intact",
      );
    } finally {
      restore();
      await chmod(file, 0o777).catch(() => {});
    }
  },
);

// ── Cursor file ──────────────────────────────────────────────────────────────

faultTest(
  "cursor save degrades on EACCES: logs redacted, keeps previous content, poller keeps running",
  async (dir) => {
    const cursorFile = path.join(dir, "cursor.json");
    const previous = JSON.stringify({
      version: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
      targets: { market: { cursor: "100-0", lastEventLedger: 99 } },
    });
    await writeFile(cursorFile, previous, "utf8");
    await chmod(dir, 0o555);

    const { errors, restore } = captureErrors();
    try {
      const poller = createPoller({
        config: { ...baseConfig(), cursorFile },
        server: emptyServer(),
        send: async () => undefined,
      });

      // runCycle always reaches saveCursors("cycle") in its finally block, so an
      // unwritable cursor directory surfaces there without crashing the cycle.
      await poller.runCycle();

      assert.ok(
        errors.some((e) => e.includes("could not persist cursor")),
        "expected a cursor persist failure log",
      );
      assert.ok(
        !errors.some((e) => e.includes(BOT_TOKEN)),
        "bot token must not leak from the cursor persist error log",
      );
      assert.equal(
        await readFile(cursorFile, "utf8"),
        previous,
        "previous cursor file content must be intact",
      );
    } finally {
      restore();
      await chmod(dir, 0o777).catch(() => {});
    }
  },
);

// ── State-write step fault injection & SIGKILL crash recovery (#1323) ────────

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CURSOR_WRITE_STEPS = [
  "cursor_temp_write",
  "cursor_rename",
  "cursor_backup_copy",
  "cursor_metadata_write",
];

/**
 * Deterministic cursor-aware mock RPC serving `events` for `MARKET_CONTRACT`.
 * Supports resuming from a committed cursor (`params.cursor`) or from
 * `params.startLedger`, returning only events strictly after `params.cursor`.
 */
function makeCursorAwareServer(events, latestLedger = 5_010, oldestLedger = 4_900) {
  return {
    getHealth: async () => ({
      status: "healthy",
      latestLedger,
      oldestLedger,
    }),
    getEvents: async (params) => {
      const contractId = params.filters?.[0]?.contractIds?.[0];
      if (contractId !== MARKET_CONTRACT) {
        return { events: [], cursor: params.cursor ?? null, latestLedger };
      }

      let filtered;
      if (params.cursor) {
        const idx = events.findIndex((ev) => ev.id === params.cursor);
        filtered = idx >= 0 ? events.slice(idx + 1) : events;
      } else {
        const startLedger = params.startLedger ?? oldestLedger;
        filtered = events.filter((ev) => ev.ledger >= startLedger);
      }
      const nextCursor =
        filtered.length > 0 ? filtered[filtered.length - 1].id : (params.cursor ?? null);
      return { events: filtered, cursor: nextCursor, latestLedger };
    },
  };
}

async function waitForCycleDone(poller, extraDone = () => true, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = poller.status();
    if (s.lastSuccessAt !== null && extraDone(s)) {
      // Allow the finally block (saveCursors / persistStatus) to settle.
      await new Promise((r) => setTimeout(r, 15));
      return;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(
    `Timed out waiting for poller cycle completion (cycles=${poller.status().cycles}, lastSuccessAt=${poller.status().lastSuccessAt})`,
  );
}

function crashRecoveryConfig(dir) {
  return {
    ...baseConfig(),
    marketContractId: MARKET_CONTRACT,
    squadContractId: SQUAD_CONTRACT,
    cursorFile: path.join(dir, "cursor.json"),
    countersFile: path.join(dir, "counters.json"),
    statusFile: path.join(dir, "status.json"),
    lockFile: path.join(dir, "poller.lock"),
    sendJournalFile: path.join(dir, "send-journal.jsonl"),
    pollIntervalMs: 60_000,
    startLookbackLedgers: 60,
  };
}

for (const failStep of [
  ...CURSOR_WRITE_STEPS,
  "counters_temp_write",
  "counters_rename",
]) {
  test(`state-write fault at ${failStep}: next start resumes from a valid cursor without replaying committed sends`, async () => {
    await withFaultDir(async (dir) => {
      const cfg = crashRecoveryConfig(dir);
      const ev1 = claimCreatedEvent({ claimId: 101, ledger: 5_001, id: "5001-0" });
      const ev2 = claimCreatedEvent({ claimId: 102, ledger: 5_002, id: "5002-0" });
      const ev3 = claimCreatedEvent({ claimId: 103, ledger: 5_003, id: "5003-0" });

      const delivered = [];
      const send = async (text) => {
        delivered.push(text);
      };

      // Phase 1: healthy cycle commits ev1 so cursor.json, .bak, .backup-meta.json exist.
      const poller1 = createPoller({
        config: cfg,
        server: makeCursorAwareServer([ev1]),
        send,
        sleep: async () => undefined,
        sendOptions: { maxRetries: 0, baseDelayMs: 1 },
      });
      await poller1.start();
      await waitForCycleDone(poller1, (s) => s.lastFlushAt !== null);
      await poller1.shutdown();
      assert.equal(delivered.length, 1, "phase 1 should deliver ev1 once");
      assert.match(delivered[0], /\\#101/);

      // Phase 2: ev2 arrives, is delivered, and then the injected fault fires at `failStep`.
      let injected = false;
      const poller2 = createPoller({
        config: cfg,
        server: makeCursorAwareServer([ev1, ev2]),
        send,
        sleep: async () => undefined,
        sendOptions: { maxRetries: 0, baseDelayMs: 1 },
        onStateWriteStep: (step) => {
          if (!injected && step === failStep) {
            injected = true;
            const err = new Error(`injected EIO at ${step}`);
            err.code = "EIO";
            throw err;
          }
        },
      });
      await poller2.start();
      await waitForCycleDone(poller2, () => injected);
      assert.equal(injected, true, `expected fault hook to fire at ${failStep}`);
      assert.equal(delivered.length, 2, "phase 2 should deliver ev2 before the write fault");
      assert.match(delivered[1], /\\#102/);

      // Simulate abrupt stop (release lock without flushing cursors cleanly).
      await poller2.stop();

      // Verify on-disk cursor.json is still valid JSON and parses cleanly.
      const onDiskRaw = await readFile(cfg.cursorFile, "utf8");
      const parsed = parseAndMigrateCursorFile(onDiskRaw);
      assert.equal(parsed.file.version, 1, `cursor.json must remain valid after ${failStep}`);
      const marketCursor = parsed.file.targets.market?.cursor;
      assert.ok(
        marketCursor === "5001-0" || marketCursor === "5002-0",
        `cursor must be either previous committed or new committed cursor, got ${marketCursor}`,
      );

      // Phase 3: fresh poller restarts against the same state dir and sees [ev1, ev2, ev3].
      // It MUST resume cleanly, NOT replay ev1 or ev2, and deliver only ev3.
      const poller3 = createPoller({
        config: cfg,
        server: makeCursorAwareServer([ev1, ev2, ev3]),
        send,
        sleep: async () => undefined,
        sendOptions: { maxRetries: 0, baseDelayMs: 1 },
      });
      await poller3.start();
      await waitForCycleDone(poller3, (s) => s.lastFlushAt !== null);
      await poller3.shutdown();

      assert.equal(
        delivered.length,
        3,
        `expected exactly 3 total deliveries (no replay after ${failStep}), got ${delivered.length}`,
      );
      assert.match(delivered[2], /\\#103/, "phase 3 should deliver only new ev3");

      const finalCursor = parseAndMigrateCursorFile(await readFile(cfg.cursorFile, "utf8"));
      assert.equal(finalCursor.file.targets.market?.cursor, "5003-0");
    });
  });
}

test("cold-start fault before first cursor rename still prevents replaying the committed send via send-journal", async () => {
  await withFaultDir(async (dir) => {
    const cfg = crashRecoveryConfig(dir);
    const ev1 = claimCreatedEvent({ claimId: 201, ledger: 5_001, id: "5001-0" });
    const ev2 = claimCreatedEvent({ claimId: 202, ledger: 5_002, id: "5002-0" });

    const delivered = [];
    const send = async (text) => {
      delivered.push(text);
    };

    // Cold start (no cursor.json exists yet): deliver ev1, then fail at cursor_rename.
    let injected = false;
    const poller1 = createPoller({
      config: cfg,
      server: makeCursorAwareServer([ev1]),
      send,
      sleep: async () => undefined,
      sendOptions: { maxRetries: 0, baseDelayMs: 1 },
      onStateWriteStep: (step) => {
        if (!injected && step === "cursor_rename") {
          injected = true;
          throw new Error("injected crash at cold-start cursor_rename");
        }
      },
    });
    await poller1.start();
    await waitForCycleDone(poller1, () => injected);
    assert.equal(injected, true);
    assert.equal(delivered.length, 1);
    await poller1.stop();

    // Restart with no committed cursor.json yet; send-journal must suppress ev1 replay.
    const poller2 = createPoller({
      config: cfg,
      server: makeCursorAwareServer([ev1, ev2]),
      send,
      sleep: async () => undefined,
      sendOptions: { maxRetries: 0, baseDelayMs: 1 },
    });
    await poller2.start();
    await waitForCycleDone(poller2, (s) => s.lastFlushAt !== null);
    await poller2.shutdown();

    assert.equal(delivered.length, 2, "ev1 must not be replayed after cold-start crash");
    assert.match(delivered[0], /\\#201/);
    assert.match(delivered[1], /\\#202/);
  });
});

for (const killStep of CURSOR_WRITE_STEPS) {
  test(
    `real SIGKILL at ${killStep}: stale lock reclaimed and restart resumes without replaying committed sends`,
    { skip: isWindows ? "POSIX SIGKILL is not supported on Windows" : false },
    async () => {
      await withFaultDir(async (dir) => {
        const cfg = crashRecoveryConfig(dir);
        const ev1 = claimCreatedEvent({ claimId: 301, ledger: 5_001, id: "5001-0" });
        const ev2 = claimCreatedEvent({ claimId: 302, ledger: 5_002, id: "5002-0" });
        const ev3 = claimCreatedEvent({ claimId: 303, ledger: 5_003, id: "5003-0" });

        // Phase 1: commit ev1 cleanly in-process.
        const delivered = [];
        const poller1 = createPoller({
          config: cfg,
          server: makeCursorAwareServer([ev1]),
          send: async (text) => {
            delivered.push(text);
          },
          sleep: async () => undefined,
          sendOptions: { maxRetries: 0, baseDelayMs: 1 },
        });
        await poller1.start();
        await waitForCycleDone(poller1, (s) => s.lastFlushAt !== null);
        await poller1.shutdown();
        assert.equal(delivered.length, 1);

        // Phase 2: spawn a real child process that delivers ev2 and immediately
        // sends SIGKILL to itself at `killStep` (uncatchable OS kill, leaving
        // stale poller.lock and any .tmp file behind).
        const childDeliveredFile = path.join(dir, "child-delivered.json");
        const childScript = `
          import { writeFileSync } from "node:fs";
          import { createPoller } from "./dist/poller.js";
          import { claimCreatedEvent, MARKET_CONTRACT, SQUAD_CONTRACT } from "./tests/fixtures/events.mjs";

          const dir = process.env.CRASH_DIR;
          const killStep = process.env.KILL_STEP;
          const deliveredFile = process.env.DELIVERED_FILE;
          const ev1 = claimCreatedEvent({ claimId: 301, ledger: 5001, id: "5001-0" });
          const ev2 = claimCreatedEvent({ claimId: 302, ledger: 5002, id: "5002-0" });
          const events = [ev1, ev2];
          const sent = [];

          const poller = createPoller({
            config: {
              marketContractId: MARKET_CONTRACT,
              squadContractId: SQUAD_CONTRACT,
              rpcUrl: "https://example.invalid/rpc",
              horizonUrl: "https://example.invalid/horizon",
              networkPassphrase: "Test SDF Network ; September 2015",
              botToken: "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw",
              chatIds: ["-1001234567890"],
              pollIntervalMs: 60000,
              startLookbackLedgers: 60,
              maxNotificationsPerCycle: 20,
              cursorFile: dir + "/cursor.json",
              countersFile: dir + "/counters.json",
              statusFile: dir + "/status.json",
              lockFile: dir + "/poller.lock",
              sendJournalFile: dir + "/send-journal.jsonl",
            },
            server: {
              getHealth: async () => ({ status: "healthy", latestLedger: 5010, oldestLedger: 4900 }),
              getEvents: async (params) => {
                const cid = params.filters?.[0]?.contractIds?.[0];
                if (cid !== MARKET_CONTRACT) return { events: [], cursor: params.cursor ?? null, latestLedger: 5010 };
                const idx = params.cursor ? events.findIndex((e) => e.id === params.cursor) : -1;
                const slice = idx >= 0 ? events.slice(idx + 1) : events;
                const nextCursor = slice.length > 0 ? slice[slice.length - 1].id : (params.cursor ?? null);
                return { events: slice, cursor: nextCursor, latestLedger: 5010 };
              },
            },
            send: async (text) => {
              sent.push(text);
              writeFileSync(deliveredFile, JSON.stringify(sent), "utf8");
            },
            sleep: async () => undefined,
            sendOptions: { maxRetries: 0, baseDelayMs: 1 },
            onStateWriteStep: (step) => {
              if (step === killStep) {
                process.kill(process.pid, "SIGKILL");
              }
            },
          });

          await poller.start();
        `;

        const child = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            CRASH_DIR: dir,
            KILL_STEP: killStep,
            DELIVERED_FILE: childDeliveredFile,
          },
          encoding: "utf8",
          timeout: 15_000,
        });
        assert.equal(
          child.signal,
          "SIGKILL",
          `child must terminate via SIGKILL at ${killStep} (status=${child.status}, stderr=${child.stderr})`,
        );

        const childSent = JSON.parse(await readFile(childDeliveredFile, "utf8"));
        assert.equal(childSent.length, 1, `child must have delivered ev2 before SIGKILL at ${killStep}`);
        assert.match(childSent[0], /\\#302/);

        // Phase 3: restarted poller must reclaim stale lock from SIGKILLed PID,
        // resume from a valid cursor, NEVER replay ev1 or ev2, and deliver only ev3.
        const recoveredDelivered = [];
        const poller3 = createPoller({
          config: cfg,
          server: makeCursorAwareServer([ev1, ev2, ev3]),
          send: async (text) => {
            recoveredDelivered.push(text);
          },
          sleep: async () => undefined,
          sendOptions: { maxRetries: 0, baseDelayMs: 1 },
        });
        await poller3.start();
        await waitForCycleDone(poller3, (s) => s.lastFlushAt !== null);
        await poller3.shutdown();

        assert.equal(
          recoveredDelivered.length,
          1,
          `after SIGKILL at ${killStep}, restart must deliver only ev3 (no replay of ev1/ev2), got ${recoveredDelivered.length}`,
        );
        assert.match(recoveredDelivered[0], /\\#303/);

        const finalCursor = parseAndMigrateCursorFile(await readFile(cfg.cursorFile, "utf8"));
        assert.equal(finalCursor.file.targets.market?.cursor, "5003-0");
      });
    },
  );
}
