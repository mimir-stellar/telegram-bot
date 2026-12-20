/**
 * Tests for src/deadLetter.ts.
 *
 * The queue sits between the poller and a file on disk, so every case here is
 * about a boundary: bounded depth, bounded attempts, bounded text, a truncated
 * and redacted error, and a file that is missing, corrupt, or absent by
 * configuration. No Telegram, no RPC, no repo `data/` directory.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";

import {
  createDeadLetterQueue,
  DEAD_LETTER_MAX_ACK_IDS,
  DeadLetterDuplicateIdError,
  findDuplicateEntryIds,
  makeEntryId,
  summarizeDeadLetterAge,
} from "../dist/deadLetter.js";

const BOT_TOKEN = "1234567890:" + "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";

async function withQueue(run, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mimir-dlq-"));
  const filePath = path.join(directory, "dead-letter.json");
  let clock = 1_700_000_000_000;
  const queue = createDeadLetterQueue({
    filePath,
    maxEntries: options.maxEntries ?? 3,
    maxAttempts: options.maxAttempts ?? 3,
    secrets: options.secrets,
    now: () => clock,
  });
  try {
    await queue.load();
    return await run({
      queue,
      filePath,
      directory,
      tick: (ms = 1_000) => {
        clock += ms;
      },
    });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

const parked = (ledger, text = "cancelled message", error = "Telegram 429") => ({
  source: "market",
  ledger,
  eventName: "claim_cancelled",
  text,
  error,
});

// ── Persistence and restart ───────────────────────────────────────────────────

test("enqueue persists a parked send and a fresh queue reads it back", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mimir-dlq-restart-"));
  const filePath = path.join(directory, "dead-letter.json");
  try {
    const first = createDeadLetterQueue({
      filePath,
      maxEntries: 10,
      maxAttempts: 5,
      now: () => 1_700_000_000_000,
    });
    await first.load();
    await first.enqueue({
      source: "market",
      ledger: 42,
      eventName: "claim_cancelled",
      text: "cancelled message",
      error: new Error("Telegram 429"),
    });
    assert.equal(first.stats().depth, 1);
    assert.equal(first.stats().enqueued, 1);

    const raw = await readFile(filePath, "utf8");
    assert.match(raw, /"version": 1/);
    assert.match(raw, /claim_cancelled/);
    // Write-then-rename leaves no temporary file behind.
    await assert.rejects(() => stat(`${filePath}.tmp`));

    const second = createDeadLetterQueue({
      filePath,
      maxEntries: 10,
      maxAttempts: 5,
      now: () => 1_700_000_001_000,
    });
    await second.load();
    assert.equal(second.stats().depth, 1);
    assert.equal(second.snapshot()[0].ledger, 42);
    assert.equal(second.snapshot()[0].text, "cancelled message");
    // A restart resets the counters but not the queue.
    assert.equal(second.stats().enqueued, 0);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a missing file is a cold start, not an error", async () => {
  await withQueue(async ({ queue }) => {
    assert.equal(queue.stats().depth, 0);
  });
});

test("a corrupt queue file starts empty without throwing", async () => {
  await withQueue(async ({ queue, filePath }) => {
    await writeFile(filePath, "{not-json", "utf8");
    await queue.load();
    assert.equal(queue.stats().depth, 0);
    await queue.enqueue(parked(7));
    assert.equal(queue.stats().depth, 1);
  });
});

test("an unknown schema version is treated as corrupt, not parsed", async () => {
  await withQueue(async ({ queue, filePath }) => {
    await writeFile(filePath, JSON.stringify({ version: 99, entries: [parked(1)] }), "utf8");
    await queue.load();
    assert.equal(queue.stats().depth, 0);
  });
});

test("legacy entries without a correlation id still load and replay", async () => {
  await withQueue(async ({ queue, filePath }) => {
    const legacy = {
      id: "legacy-entry",
      enqueuedAt: "2026-01-01T00:00:00.000Z",
      source: "market",
      ledger: 42,
      eventName: "claim_cancelled",
      text: "cancelled message",
      attempts: 1,
      lastError: null,
    };
    await writeFile(
      filePath,
      JSON.stringify({ version: 1, updatedAt: "", entries: [legacy] }),
      "utf8",
    );
    await queue.load();
    assert.equal(queue.snapshot()[0].correlationId, undefined);

    const replayed = [];
    await queue.flush(async (_text, entry) => replayed.push(entry.correlationId), 1);
    assert.deepEqual(replayed, [undefined]);
  });
});

test("loaded entries redact errors and bound remote metadata", async () => {
  await withQueue(async ({ queue, filePath }) => {
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        updatedAt: "",
        entries: [{
          id: "hand-edited",
          enqueuedAt: "",
          source: "market" + "x".repeat(100),
          ledger: 42,
          eventName: "claim_cancelled" + "y".repeat(100),
          correlationId: "evt_0123456789abcdef01234567",
          text: "hand-edited message",
          attempts: 1,
          lastError: `Telegram failed for bot${BOT_TOKEN}`,
        }],
      }),
      "utf8",
    );

    await queue.load();
    const entry = queue.snapshot()[0];
    assert.equal(entry.source.length, 32);
    assert.equal(entry.eventName.length, 80);
    assert.equal(entry.lastError.includes(BOT_TOKEN), false);
    assert.match(entry.lastError, /\[REDACTED\]/);
  }, { secrets: [BOT_TOKEN] });
});

test("entries that are not shaped like entries are dropped on load", async () => {
  await withQueue(async ({ queue, filePath }) => {
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        entries: [
          { id: "a", text: "keep", ledger: 1 },
          { id: 2, text: "drop (id is not a string)", ledger: 2 },
          { id: "c", ledger: 3 },
          null,
        ],
      }),
      "utf8",
    );
    await queue.load();
    assert.equal(queue.stats().depth, 1);
    assert.equal(queue.snapshot()[0].id, "a");
  });
});

test("loading a hand-edited oversized file drops the excess oldest first", async () => {
  await withQueue(async ({ queue, filePath }) => {
    const entries = [1, 2, 3, 4, 5].map((ledger) => ({
      ...parked(ledger, `msg-${ledger}`),
      id: `market:${ledger}:claim_cancelled:00000000`,
      enqueuedAt: "2026-01-01T00:00:00.000Z",
      attempts: 1,
      lastError: null,
    }));
    await writeFile(filePath, JSON.stringify({ version: 1, updatedAt: "", entries }), "utf8");
    await queue.load();
    assert.equal(queue.stats().depth, 3);
    assert.deepEqual(queue.snapshot().map((e) => e.ledger), [3, 4, 5]);
    assert.equal(queue.stats().dropped, 2);
  }, { maxEntries: 3 });
});

// ── Disabled queue ────────────────────────────────────────────────────────────

test("filePath null keeps the queue in memory and touches no file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mimir-dlq-off-"));
  try {
    const queue = createDeadLetterQueue({
      filePath: null,
      maxEntries: 5,
      maxAttempts: 3,
      now: () => 1_700_000_000_000,
    });
    await queue.load();
    await queue.enqueue(parked(1));
    assert.equal(queue.stats().depth, 1);

    const sent = [];
    const result = await queue.flush(async (text) => {
      sent.push(text);
    }, 10);
    assert.equal(result.sent, 1);
    assert.deepEqual(sent, ["cancelled message"]);
    // Nothing was written: the only file in the directory would be one we made.
    await assert.rejects(() => stat(path.join(directory, "dead-letter.json")));
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// ── Flush ─────────────────────────────────────────────────────────────────────

test("flush replays oldest first and removes what was accepted", async () => {
  await withQueue(async ({ queue }) => {
    await queue.enqueue(parked(1, "one"));
    await queue.enqueue(parked(2, "two"));

    const sent = [];
    const result = await queue.flush(async (text) => {
      sent.push(text);
    }, 10);

    assert.deepEqual(sent, ["one", "two"]);
    assert.equal(result.sent, 2);
    assert.equal(result.remaining, 0);
    assert.equal(queue.stats().replayed, 2);
    assert.equal(queue.stats().depth, 0);
  });
});

test("flush respects its budget and keeps the remainder in order", async () => {
  await withQueue(async ({ queue }) => {
    await queue.enqueue(parked(1, "one"));
    await queue.enqueue(parked(2, "two"));

    const sent = [];
    const result = await queue.flush(async (text) => {
      sent.push(text);
    }, 1);

    assert.deepEqual(sent, ["one"]);
    assert.equal(result.sent, 1);
    assert.equal(result.remaining, 1);
    assert.equal(queue.snapshot()[0].text, "two");
  });
});

test("a zero budget replays nothing", async () => {
  await withQueue(async ({ queue }) => {
    await queue.enqueue(parked(1));
    const result = await queue.flush(async () => {
      throw new Error("must not be called");
    }, 0);
    assert.equal(result.sent, 0);
    assert.equal(result.remaining, 1);
  });
});

test("the callback sees the entry, so the destination survives the round trip", async () => {
  await withQueue(async ({ queue }) => {
    await queue.enqueue({ ...parked(5, "squad message"), source: "squad" });
    const seen = [];
    await queue.flush(async (text, entry) => {
      seen.push([entry.source, entry.eventName, text]);
    }, 10);
    assert.deepEqual(seen, [["squad", "claim_cancelled", "squad message"]]);
  });
});

test("a failed replay increments attempts and a poison entry is dropped at maxAttempts", async () => {
  await withQueue(async ({ queue }) => {
    await queue.enqueue(parked(9, "poison", "first"));
    // attempts starts at 1 from enqueue; maxAttempts=3 → drop after two failures.
    await queue.flush(async () => {
      throw new Error("still down");
    }, 10);
    assert.equal(queue.stats().depth, 1);
    assert.equal(queue.snapshot()[0].attempts, 2);

    const result = await queue.flush(async () => {
      throw new Error("still down");
    }, 10);
    assert.equal(result.remaining, 0);
    assert.equal(queue.stats().depth, 0);
    assert.equal(queue.stats().dropped, 1);
    assert.equal(queue.stats().replayed, 0);
  }, { maxAttempts: 3 });
});

test("a failed replay keeps its position while its neighbour is removed", async () => {
  await withQueue(async ({ queue }) => {
    await queue.enqueue(parked(1, "one"));
    await queue.enqueue(parked(2, "two"));
    await queue.enqueue(parked(3, "three"));
    await queue.flush(async (text) => {
      if (text === "one") throw new Error("one is still failing");
    }, 10);
    // "two" and "three" were accepted; "one" is still parked, first in line for
    // the next attempt rather than moved to the back.
    assert.deepEqual(queue.snapshot().map((e) => e.text), ["one"]);
    assert.equal(queue.stats().replayed, 2);
    assert.equal(queue.stats().depth, 1);
  });
});

// ── Bounds ────────────────────────────────────────────────────────────────────

test("the queue drops the oldest entry when full", async () => {
  await withQueue(async ({ queue }) => {
    for (let ledger = 1; ledger <= 4; ledger++) {
      await queue.enqueue(parked(ledger, `msg-${ledger}`));
    }
    assert.equal(queue.stats().depth, 3);
    assert.equal(queue.stats().dropped, 1);
    assert.deepEqual(
      queue.snapshot().map((e) => e.ledger),
      [2, 3, 4],
    );
  }, { maxEntries: 3 });
});

test("the same event failing twice is one entry with two attempts", async () => {
  await withQueue(async ({ queue }) => {
    await queue.enqueue(parked(11, "same body"));
    await queue.enqueue(parked(11, "same body"));
    assert.equal(queue.stats().depth, 1);
    assert.equal(queue.stats().enqueued, 1);
    assert.equal(queue.snapshot()[0].attempts, 2);
  });
});

test("a long message body is truncated before it is stored", async () => {
  await withQueue(async ({ queue, filePath }) => {
    await queue.enqueue(parked(1, "x".repeat(9_000)));
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    assert.ok(parsed.entries[0].text.length <= 4_001, `${parsed.entries[0].text.length}`);
    assert.equal(queue.snapshot()[0].text.endsWith("…"), true);
  });
});

// ── Redaction ─────────────────────────────────────────────────────────────────

test("a configured secret in an error is redacted, not merely truncated", async () => {
  // The realistic case: a Telegram send failure carries the token in the request
  // URL, and the queue is the last place it would ever be useful.
  const directory = await mkdtemp(path.join(os.tmpdir(), "mimir-dlq-redact-"));
  const filePath = path.join(directory, "dead-letter.json");
  try {
    const queue = createDeadLetterQueue({
      filePath,
      maxEntries: 5,
      maxAttempts: 3,
      secrets: [BOT_TOKEN],
    });
    await queue.load();
    await queue.enqueue({
      ...parked(1),
      error: new Error(
        `call to https://api.telegram.org/bot${BOT_TOKEN}/sendMessage failed after 3 attempts`,
      ),
    });
    const raw = await readFile(filePath, "utf8");
    assert.equal(raw.includes(BOT_TOKEN), false);
    assert.equal(raw.includes("[REDACTED]"), true);
    assert.equal(queue.snapshot()[0].lastError.includes(BOT_TOKEN), false);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("an unregistered token-shaped error is still caught by shape", async () => {
  await withQueue(async ({ queue, filePath }) => {
    // No secrets configured: the shape rule is the fallback, so a token pasted
    // into an error outside a `bot…` URL is still scrubbed.
    await queue.enqueue({ ...parked(2), error: `getMe failed for ${BOT_TOKEN}` });
    const raw = await readFile(filePath, "utf8");
    assert.equal(raw.includes(BOT_TOKEN), false);
    assert.equal(raw.includes("[REDACTED]"), true);
  });
});

test("a stored error is bounded even when redaction shortens it", async () => {
  await withQueue(async ({ queue, filePath }) => {
    await queue.enqueue({ ...parked(3), error: new Error(`fail-${"x".repeat(500)}`) });
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    assert.ok(parsed.entries[0].lastError.length <= 201, `${parsed.entries[0].lastError.length}`);
  });
});

// ── Persistence failures ──────────────────────────────────────────────────────

test("an unwritable queue logs and degrades instead of throwing", async () => {
  const warnings = [];
  const errors = [];
  const correlationId = "evt_0123456789abcdef01234567";
  mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  mock.method(console, "error", (...args) => errors.push(args.join(" ")));
  try {
    const queue = createDeadLetterQueue({
      // A directory can never be reopened as a file, so every persist fails.
      filePath: os.tmpdir(),
      maxEntries: 5,
      maxAttempts: 3,
    });
    await queue.load();
    const entry = await queue.enqueue({ ...parked(1), correlationId });
    assert.equal(entry.ledger, 1, "the entry is still queued in memory");
    assert.equal(queue.stats().depth, 1);
    assert.equal(
      errors.some((line) => line.includes("could not persist queue")),
      true,
    );
    assert.equal(
      errors.some((line) => line.includes(`correlation=${correlationId}`)),
      true,
    );
    assert.equal(
      warnings.some((line) => line.includes("parked")),
      true,
    );
  } finally {
    mock.restoreAll();
  }
});

test("makeEntryId is stable for identical payloads and differs on content", () => {
  const a = makeEntryId("market", 1, "claim_cancelled", "hello");
  const b = makeEntryId("market", 1, "claim_cancelled", "hello");
  const c = makeEntryId("market", 1, "claim_cancelled", "other");
  const d = makeEntryId("squad", 1, "claim_cancelled", "hello");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
});

test("flush rejects replay of an entry from another network and leaves it unchanged", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mimir-dlq-net-"));
  const filePath = path.join(directory, "dead-letter.json");
  try {
    const testnetQueue = createDeadLetterQueue({
      filePath,
      maxEntries: 10,
      maxAttempts: 5,
      networkPassphrase: "Test SDF Network ; September 2015",
      now: () => 1_700_000_000_000,
    });
    await testnetQueue.load();
    await testnetQueue.enqueue({
      source: "market",
      ledger: 42,
      eventName: "claim_created",
      text: "testnet notification",
      error: new Error("Telegram 429"),
    });

    // Switch active configuration to mainnet and also add a legacy entry without networkPassphrase
    // plus a mainnet entry to verify budget & compatibility.
    const rawOnDisk = JSON.parse(await readFile(filePath, "utf8"));
    rawOnDisk.entries.push({
      id: "market:43:claim_created:11111111",
      enqueuedAt: "2026-10-18T10:00:00.000Z",
      source: "market",
      ledger: 43,
      eventName: "claim_created",
      text: "legacy entry",
      attempts: 1,
      lastError: "Telegram 429",
    });
    await writeFile(filePath, JSON.stringify(rawOnDisk, null, 2), "utf8");

    const mainnetQueue = createDeadLetterQueue({
      filePath,
      maxEntries: 10,
      maxAttempts: 5,
      networkPassphrase: "Public Global Stellar Network ; September 2015",
      now: () => 1_700_000_005_000,
    });
    await mainnetQueue.load();
    await mainnetQueue.enqueue({
      source: "market",
      ledger: 44,
      eventName: "claim_created",
      text: "mainnet notification",
      error: new Error("Telegram 503"),
    });

    const sentLedgers = [];
    const result = await mainnetQueue.flush(async (_text, entry) => {
      sentLedgers.push(entry.ledger);
    }, 2);

    // Legacy (43) and matching mainnet (44) replayed; testnet (42) rejected and left untouched.
    assert.deepEqual(sentLedgers, [43, 44]);
    assert.equal(result.sent, 2);
    assert.equal(result.remaining, 1);
    assert.equal(result.rejectedNetworkMismatch, 1);

    const persisted = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(persisted.entries.length, 1);
    assert.deepEqual(persisted.entries[0], {
      id: rawOnDisk.entries[0].id,
      enqueuedAt: rawOnDisk.entries[0].enqueuedAt,
      source: "market",
      ledger: 42,
      eventName: "claim_created",
      text: "testnet notification",
      attempts: 1,
      lastError: "Telegram 429",
      networkPassphrase: "Test SDF Network ; September 2015",
    });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
test("legacy entries missing or invalid enqueuedAt load as null and summarizeDeadLetterAge uses oldest failure", async () => {
  await withQueue(async ({ queue, filePath }) => {
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        updatedAt: "2026-10-18T12:00:00.000Z",
        entries: [
          {
            id: "market:10:claim_created:00000001",
            source: "market",
            ledger: 10,
            eventName: "claim_created",
            text: "legacy missing timestamp",
            attempts: 1,
            lastError: "429",
          },
          {
            id: "market:11:claim_created:00000002",
            enqueuedAt: "2026-10-18T10:00:00.000Z",
            source: "market",
            ledger: 11,
            eventName: "claim_created",
            text: "newer failure",
            attempts: 1,
            lastError: "429",
          },
          {
            id: "market:12:claim_created:00000003",
            enqueuedAt: "2026-10-18T08:00:00.000Z",
            source: "market",
            ledger: 12,
            eventName: "claim_created",
            text: "oldest failure",
            attempts: 2,
            lastError: "429",
          },
          {
            id: "market:13:claim_created:00000004",
            enqueuedAt: "not-a-timestamp",
            source: "market",
            ledger: 13,
            eventName: "claim_created",
            text: "legacy invalid timestamp",
            attempts: 1,
            lastError: "429",
          },
        ],
      }),
      "utf8",
    );

    await queue.load();
    const loaded = queue.snapshot();
    assert.equal(loaded.length, 3); // maxEntries is 3; drops index 0 (ledger 10)
    assert.equal(loaded[0].enqueuedAt, "2026-10-18T10:00:00.000Z");
    assert.equal(loaded[1].enqueuedAt, "2026-10-18T08:00:00.000Z");
    assert.equal(loaded[2].enqueuedAt, null);

    const nowMs = Date.parse("2026-10-18T11:30:00.000Z");
    const summary = summarizeDeadLetterAge(loaded, nowMs);
    assert.equal(summary.oldestEnqueuedAt, "2026-10-18T08:00:00.000Z");
    assert.equal(summary.ageMs, 3.5 * 3_600_000);
    assert.equal(summary.missingTimestamps, 1);

    const onlyMissing = summarizeDeadLetterAge([{ enqueuedAt: null }], nowMs);
    assert.equal(onlyMissing.oldestEnqueuedAt, null);
    assert.equal(onlyMissing.ageMs, null);
    assert.equal(onlyMissing.missingTimestamps, 1);
  });
});
// ── Bulk acknowledge ──────────────────────────────────────────────────────────

test("acknowledge removes matched entries atomically and preserves unmatched entries", async () => {
  await withQueue(
    async ({ queue, filePath }) => {
      const e1 = await queue.enqueue(parked(1, "one", "err-1"));
      const e2 = await queue.enqueue(parked(2, "two", "err-2"));
      const e3 = await queue.enqueue(parked(3, "three", "err-3"));

      const result = await queue.acknowledge([e1.id, "market:999:missing:00000000", e3.id, e1.id]);

      assert.deepEqual(result.acknowledgedIds, [e1.id, e3.id]);
      assert.deepEqual(result.unmatchedIds, ["market:999:missing:00000000"]);
      assert.equal(result.remaining, 1);
      assert.equal(queue.stats().depth, 1);

      // Unmatched queued entry is preserved untouched (same attempts, lastError, text).
      const remaining = queue.snapshot();
      assert.equal(remaining.length, 1);
      assert.deepEqual(remaining[0], e2);

      // Atomic write-then-rename leaves no .tmp file and persists only the remaining entry.
      await assert.rejects(() => stat(`${filePath}.tmp`));
      const persisted = JSON.parse(await readFile(filePath, "utf8"));
      assert.equal(persisted.version, 1);
      assert.deepEqual(persisted.entries.map((e) => e.id), [e2.id]);
    },
    { maxEntries: 5 },
  );
});

test("acknowledge with only unmatched ids leaves the queue and file untouched", async () => {
  await withQueue(async ({ queue, filePath }) => {
    const e1 = await queue.enqueue(parked(1, "one"));
    const beforeRaw = await readFile(filePath, "utf8");

    const result = await queue.acknowledge(["market:999:missing:00000000"]);
    assert.deepEqual(result.acknowledgedIds, []);
    assert.deepEqual(result.unmatchedIds, ["market:999:missing:00000000"]);
    assert.equal(result.remaining, 1);
    assert.equal(queue.snapshot()[0].id, e1.id);
    assert.equal(await readFile(filePath, "utf8"), beforeRaw);
  });
});

test("acknowledge rejects empty, blank, or oversized id lists without mutating state", async () => {
  await withQueue(async ({ queue, filePath }) => {
    const e1 = await queue.enqueue(parked(1, "one"));
    const beforeRaw = await readFile(filePath, "utf8");

    await assert.rejects(() => queue.acknowledge([]), RangeError);
    await assert.rejects(() => queue.acknowledge(["   "]), RangeError);

    const tooMany = Array.from(
      { length: DEAD_LETTER_MAX_ACK_IDS + 1 },
      (_, i) => `market:${i}:claim_cancelled:00000000`,
    );
    await assert.rejects(() => queue.acknowledge(tooMany), RangeError);

    assert.equal(queue.stats().depth, 1);
    assert.equal(queue.snapshot()[0].id, e1.id);
    assert.equal(await readFile(filePath, "utf8"), beforeRaw);
  });
});
// ── Duplicate ID validation ───────────────────────────────────────────────────

test("findDuplicateEntryIds returns unique conflicting IDs in first-seen order", () => {
  assert.deepEqual(findDuplicateEntryIds([{ id: "a" }, { id: "b" }, { id: "c" }]), []);
  assert.deepEqual(
    findDuplicateEntryIds([
      { id: "a" },
      { id: "b" },
      { id: "a" },
      { id: "c" },
      { id: "b" },
      { id: "a" },
    ]),
    ["a", "b"],
  );
});

test("load rejects duplicate IDs and preserves the source file rather than overwriting it", async () => {
  const warnings = [];
  mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  try {
    await withQueue(async ({ queue, filePath }) => {
      const duplicatePayload = JSON.stringify(
        {
          version: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
          entries: [
            {
              id: "market:10:claim_created:11111111",
              enqueuedAt: "2026-01-01T00:00:00.000Z",
              source: "market",
              ledger: 10,
              eventName: "claim_created",
              text: "first body",
              attempts: 1,
              lastError: "Telegram 429",
            },
            {
              id: "market:10:claim_created:11111111",
              enqueuedAt: "2026-01-01T00:01:00.000Z",
              source: "market",
              ledger: 10,
              eventName: "claim_created",
              text: "conflicting body",
              attempts: 2,
              lastError: "Telegram 500",
            },
          ],
        },
        null,
        2,
      );
      await writeFile(filePath, duplicatePayload, "utf8");

      await queue.load();
      assert.equal(queue.stats().depth, 0);
      assert.ok(
        warnings.some((w) => w.includes("duplicate dead-letter entry id(s)")),
        "expected duplicate ID warning",
      );

      // Enqueuing a new message must not overwrite the preserved source file.
      await queue.enqueue(parked(99, "new message"));
      assert.equal(queue.stats().depth, 1);
      const onDisk = await readFile(filePath, "utf8");
      assert.equal(onDisk, duplicatePayload, "source file must remain untouched for inspection");
      assert.ok(
        warnings.some((w) => w.includes("refusing to overwrite")),
        "expected refusal warning when persisting over preserved file",
      );

      // Once the operator fixes the file, a subsequent load() re-enables persistence.
      await writeFile(
        filePath,
        JSON.stringify({ version: 1, updatedAt: "2026-01-01T00:02:00.000Z", entries: [] }),
        "utf8",
      );
      await queue.load();
      await queue.enqueue(parked(100, "after fix"));
      const afterFix = JSON.parse(await readFile(filePath, "utf8"));
      assert.equal(afterFix.entries.length, 1);
      assert.equal(afterFix.entries[0].ledger, 100);
    });
  } finally {
    mock.restoreAll();
  }
});

test("load with strict: true throws DeadLetterDuplicateIdError before maxEntries trimming", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mimir-dlq-dup-strict-"));
  const filePath = path.join(directory, "dead-letter.json");
  try {
    // Duplicate appears in the oldest entries that would otherwise be trimmed when maxEntries=2.
    const raw = JSON.stringify(
      {
        version: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        entries: [
          { id: "dup-id", text: "first", ledger: 1 },
          { id: "dup-id", text: "second", ledger: 2 },
          { id: "unique-3", text: "third", ledger: 3 },
          { id: "unique-4", text: "fourth", ledger: 4 },
        ],
      },
      null,
      2,
    );
    await writeFile(filePath, raw, "utf8");

    const queue = createDeadLetterQueue({
      filePath,
      maxEntries: 2,
      maxAttempts: 3,
      strict: true,
    });

    await assert.rejects(
      () => queue.load(),
      (err) => {
        assert.ok(err instanceof DeadLetterDuplicateIdError);
        assert.deepEqual(err.duplicateIds, ["dup-id"]);
        assert.equal(err.filePath, filePath);
        assert.match(err.message, /dup-id/);
        assert.match(err.message, /preserved for inspection/);
        return true;
      },
    );

    assert.equal(await readFile(filePath, "utf8"), raw, "source file must remain untouched");
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
// ── Age-based retention & expiry counters ─────────────────────────────────────

test("expired entries are evicted on load and flush while newly failed entries are preserved", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mimir-dlq-age-"));
  const filePath = path.join(directory, "dead-letter.json");
  let clock = 1_700_000_000_000;
  const maxAgeMs = 60_000;

  try {
    const first = createDeadLetterQueue({
      filePath,
      maxEntries: 2,
      maxAttempts: 3,
      maxAgeMs,
      now: () => clock,
    });
    await first.load();
    await first.enqueue(parked(1, "msg-1"));
    clock += 30_000;
    await first.enqueue(parked(2, "msg-2"));
    assert.equal(first.stats().depth, 2);
    assert.equal(first.stats().expired, 0);

    // Advance so ledger 1 (70s old) is expired, while ledger 2 (40s old) is still valid.
    clock += 40_000;
    // Enqueueing ledger 3 should evict expired ledger 1 first instead of dropping valid ledger 2.
    await first.enqueue(parked(3, "msg-3"));
    assert.equal(first.stats().expired, 1);
    assert.equal(first.stats().dropped, 0);
    assert.equal(first.stats().depth, 2);
    assert.deepEqual(
      first.snapshot().map((e) => e.ledger),
      [2, 3],
    );

    // Advance so ledger 2 (70s old) expires, while ledger 3 (30s old) remains.
    clock += 30_000;
    const flushed = [];
    const res = await first.flush(async (_text, entry) => {
      flushed.push(entry.ledger);
    }, 10);
    assert.deepEqual(flushed, [3]);
    assert.equal(res.sent, 1);
    assert.equal(res.remaining, 0);
    assert.equal(first.stats().expired, 2);

    // Reloading a file with an expired entry evicts it on load and counts it.
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        updatedAt: new Date(clock).toISOString(),
        entries: [
          {
            id: makeEntryId("market", 10, "claim_cancelled", "old"),
            enqueuedAt: new Date(clock - maxAgeMs - 1).toISOString(),
            source: "market",
            ledger: 10,
            eventName: "claim_cancelled",
            text: "old",
            attempts: 1,
            lastError: "err",
          },
          {
            id: makeEntryId("market", 11, "claim_cancelled", "exact-boundary"),
            enqueuedAt: new Date(clock - maxAgeMs).toISOString(),
            source: "market",
            ledger: 11,
            eventName: "claim_cancelled",
            text: "exact-boundary",
            attempts: 1,
            lastError: "err",
          },
        ],
      }),
    );

    const reloaded = createDeadLetterQueue({
      filePath,
      maxEntries: 5,
      maxAttempts: 3,
      maxAgeMs,
      now: () => clock,
    });
    await reloaded.load();
    assert.equal(reloaded.stats().expired, 1);
    assert.deepEqual(
      reloaded.snapshot().map((e) => e.ledger),
      [11],
    );
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
