/**
 * Tests for src/notifications/message-index.ts.
 *
 * Covers:
 * - record, lookup, and forget operations
 * - (chatId, ref) -> messageId mapping
 * - LRU eviction bounds on capacity
 * - Atomic persistence to disk and reload on restart
 * - Corrupt file recovery (moving aside to *.corrupt.<timestamp>, not fatal)
 * - Permission errors (EACCES/EPERM) leave the file in place and keep entries
 * - Input validation & sanitization (chatId, ref, messageId bounds)
 */

import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import test from "node:test";

import {
  MessageIndex,
  createMessageIndex,
  indexQuarantinePath,
} from "../dist/notifications/message-index.js";
import { withTempDataDir } from "./helpers/temp-data.mjs";

test("MessageIndex: record, lookup and forget in-memory", async () => {
  const index = new MessageIndex({ capacity: 5 });

  // Lookup non-existent
  assert.equal(index.lookup(12345, "market:1"), undefined);

  // Record market & squad
  await index.record(12345, "market:1", 101);
  await index.record(12345, "squad:42", 102);
  await index.record("-100987654321", "market:1", 201);

  assert.equal(index.size, 3);
  assert.equal(index.lookup(12345, "market:1"), 101);
  assert.equal(index.lookup(12345, "squad:42"), 102);
  assert.equal(index.lookup("-100987654321", "market:1"), 201);

  // Update existing key
  await index.record(12345, "market:1", 999);
  assert.equal(index.lookup(12345, "market:1"), 999);
  assert.equal(index.size, 3);

  // Forget
  const forgotten = await index.forget(12345, "market:1");
  assert.equal(forgotten, true);
  assert.equal(index.lookup(12345, "market:1"), undefined);
  assert.equal(index.size, 2);

  // Forget non-existent
  const forgottenAgain = await index.forget(12345, "market:1");
  assert.equal(forgottenAgain, false);
});

test("MessageIndex: validates and rejects invalid chatId, ref or messageId", async () => {
  const index = new MessageIndex();

  // Invalid ref: must start with market: or squad:
  await index.record(123, "invalid:1", 100);
  assert.equal(index.lookup(123, "invalid:1"), undefined);
  assert.equal(index.size, 0);

  // Invalid messageId: must be safe positive integer
  await index.record(123, "market:1", 0);
  await index.record(123, "market:1", -5);
  await index.record(123, "market:1", 1.5);
  assert.equal(index.lookup(123, "market:1"), undefined);
  assert.equal(index.size, 0);

  // Invalid chatId: empty string or non-integer number
  await index.record("", "market:1", 100);
  await index.record(1.23, "market:1", 100);
  assert.equal(index.size, 0);

  // Oversized ref or chatId
  await index.record("c".repeat(200), "market:1", 100);
  await index.record(123, `market:${"x".repeat(300)}`, 100);
  assert.equal(index.size, 0);
});

test("MessageIndex: LRU eviction bounds memory and file size", async () => {
  const index = new MessageIndex({ capacity: 3 });

  await index.record(1, "market:1", 101);
  await index.record(1, "market:2", 102);
  await index.record(1, "market:3", 103);
  assert.equal(index.size, 3);

  // Access market:1 so it becomes most recently used
  assert.equal(index.lookup(1, "market:1"), 101);

  // Add 4th item -> should evict market:2 (oldest LRU)
  await index.record(1, "market:4", 104);
  assert.equal(index.size, 3);
  assert.equal(index.lookup(1, "market:2"), undefined, "market:2 should have been evicted");

  // Order is now: market:3, market:1, market:4
  // If we add market:5 without looking up market:3, market:3 will be evicted
  await index.record(1, "market:5", 105);
  assert.equal(index.size, 3);
  assert.equal(index.lookup(1, "market:3"), undefined, "market:3 should be evicted");
  assert.equal(index.lookup(1, "market:1"), 101);
  assert.equal(index.lookup(1, "market:4"), 104);
  assert.equal(index.lookup(1, "market:5"), 105);
});

test("MessageIndex: persists to JSON atomically and reloads on restart", async () => {
  await withTempDataDir(async (dir) => {
    const filePath = dir.file("message-index.json");

    // First process instance
    const first = await createMessageIndex({ filePath, capacity: 5 });
    await first.record("chat-1", "market:claim-100", 1001);
    await first.record("chat-1", "squad:pool-200", 1002);

    // Verify file content is valid JSON
    const content = await readFile(filePath, "utf8");
    const parsed = JSON.parse(content);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.entries.length, 2);
    assert.deepEqual(parsed.entries[0], {
      chatId: "chat-1",
      ref: "market:claim-100",
      messageId: 1001,
    });

    // Forget one entry and verify file updates
    await first.forget("chat-1", "market:claim-100");
    const updatedContent = await readFile(filePath, "utf8");
    const updatedParsed = JSON.parse(updatedContent);
    assert.equal(updatedParsed.entries.length, 1);
    assert.equal(updatedParsed.entries[0].ref, "squad:pool-200");

    // Restart with second process instance
    const second = await createMessageIndex({ filePath, capacity: 5 });
    assert.equal(second.size, 1);
    assert.equal(second.lookup("chat-1", "market:claim-100"), undefined);
    assert.equal(second.lookup("chat-1", "squad:pool-200"), 1002);
  });
});

test("MessageIndex: corrupt JSON file is quarantined and not fatal", async () => {
  await withTempDataDir(async (dir) => {
    const filePath = dir.file("message-index.json");

    // Write malformed JSON
    await writeFile(filePath, "{ corrupt json ...", "utf8");

    // Load should not throw; should start empty and quarantine
    const index = await createMessageIndex({ filePath });
    assert.equal(index.size, 0);

    // The live file was moved aside
    const files = await readdir(dir.root);
    const quarantined = files.filter((f) => f.includes("message-index.json.corrupt."));
    assert.equal(quarantined.length, 1);

    // Verify the quarantined file contains the original corrupt content
    const corruptData = await readFile(dir.file(quarantined[0]), "utf8");
    assert.equal(corruptData, "{ corrupt json ...");

    // Index continues to work normally and can persist new records
    await index.record(12345, "market:1", 555);
    assert.equal(index.lookup(12345, "market:1"), 555);

    const newContent = await readFile(filePath, "utf8");
    const parsed = JSON.parse(newContent);
    assert.equal(parsed.entries.length, 1);
  });
});

test("MessageIndex: invalid schema version is quarantined as corrupt", async () => {
  await withTempDataDir(async (dir) => {
    const filePath = dir.file("message-index.json");

    // Wrong version or wrong structure
    await writeFile(
      filePath,
      JSON.stringify({ version: 99, entries: [{ chatId: 1, ref: "market:1", messageId: 10 }] }),
      "utf8",
    );

    const index = await createMessageIndex({ filePath });
    assert.equal(index.size, 0);

    const files = await readdir(dir.root);
    const quarantined = files.filter((f) => f.includes("message-index.json.corrupt."));
    assert.equal(quarantined.length, 1);
  });
});

test("MessageIndex: hand-edited file with oversized entries is bounded on load", async () => {
  await withTempDataDir(async (dir) => {
    const filePath = dir.file("message-index.json");

    const entries = [
      { chatId: 1, ref: "market:1", messageId: 101 },
      { chatId: 1, ref: "market:2", messageId: 102 },
      { chatId: 1, ref: "market:3", messageId: 103 },
      { chatId: 1, ref: "market:4", messageId: 104 },
    ];
    await writeFile(
      filePath,
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), entries }),
      "utf8",
    );

    // Capacity is 2
    const index = await createMessageIndex({ filePath, capacity: 2 });
    assert.equal(index.size, 2);
    // Oldest items (market:1 and market:2) evicted
    assert.equal(index.lookup(1, "market:1"), undefined);
    assert.equal(index.lookup(1, "market:2"), undefined);
    assert.equal(index.lookup(1, "market:3"), 103);
    assert.equal(index.lookup(1, "market:4"), 104);
  });
});

// ── Permission errors are not corruption (#1296) ─────────────────────────────

function errnoError(code) {
  const err = new Error(`${code}: simulated, open 'message-index.json'`);
  err.code = code;
  return err;
}

async function captureWarnings(fn) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return warnings;
}

for (const code of ["EACCES", "EPERM"]) {
  test(`MessageIndex: ${code} on load keeps the file in place and entries intact`, async () => {
    await withTempDataDir(async (dir) => {
      const filePath = dir.file("message-index.json");
      const seeded = await createMessageIndex({ filePath });
      await seeded.record(12345, "market:1", 101);
      await seeded.record(12345, "squad:2", 102);
      const before = await readFile(filePath, "utf8");

      let denied = false;
      const index = new MessageIndex({
        filePath,
        readFile: async (p, enc) => {
          if (denied) throw errnoError(code);
          return readFile(p, enc);
        },
      });
      await index.load();
      assert.equal(index.size, 2);

      denied = true;
      const warnings = await captureWarnings(async () => {
        await index.load();
        // A write while suspended must not clobber the unreadable file.
        await index.record(12345, "market:3", 103);
        await index.record(12345, "market:4", 104);
      });

      const files = await readdir(dir.root);
      assert.equal(files.filter((f) => f.includes(".corrupt.")).length, 0, "nothing quarantined");
      assert.equal(await readFile(filePath, "utf8"), before, "file on disk untouched");
      assert.equal(index.lookup(12345, "market:1"), 101, "loaded entries are not discarded");
      assert.equal(index.lookup(12345, "squad:2"), 102);
      assert.equal(index.lookup(12345, "market:3"), 103, "new records still work in memory");
      assert.equal(index.size, 4);
      assert.equal(index.persistenceSuspended, true);
      assert.deepEqual(index.loadIssue?.kind, "permission");
      assert.equal(index.loadIssue?.errno, code);

      assert.equal(warnings.length, 2, `one load warning and one write warning: ${warnings.join(" | ")}`);
      assert.match(warnings[0], new RegExp(`permission denied reading index file .*\\(${code}\\)`));
      assert.doesNotMatch(warnings[0], /quarantined/);
      assert.match(warnings[1], /not writing .*would be overwritten/);

      // Once readable again, a reload restores the on-disk entries and resumes persistence.
      denied = false;
      await index.load();
      assert.equal(index.persistenceSuspended, false);
      assert.equal(index.loadIssue, null);
      assert.equal(index.lookup(12345, "market:1"), 101);
      assert.equal(index.lookup(12345, "squad:2"), 102);
      await index.record(12345, "market:5", 105);
      const parsed = JSON.parse(await readFile(filePath, "utf8"));
      assert.deepEqual(
        parsed.entries.map((e) => e.ref),
        ["market:1", "squad:2", "market:5"],
      );
    });
  });
}

test("MessageIndex: non-permission read errors are still quarantined", async () => {
  await withTempDataDir(async (dir) => {
    const filePath = dir.file("message-index.json");
    await writeFile(filePath, JSON.stringify({ version: 1, entries: [] }), "utf8");

    const index = new MessageIndex({
      filePath,
      readFile: async () => {
        throw errnoError("EIO");
      },
    });
    const warnings = await captureWarnings(() => index.load());

    const files = await readdir(dir.root);
    assert.equal(files.filter((f) => f.includes("message-index.json.corrupt.")).length, 1);
    assert.equal(index.persistenceSuspended, false);
    assert.match(warnings.join("\n"), /quarantined to/);
  });
});

test(
  "MessageIndex: real unreadable file (chmod 000) is left in place",
  { skip: process.platform === "win32" || process.getuid?.() === 0 ? "file modes not enforced here" : false },
  async () => {
    const { chmod } = await import("node:fs/promises");
    await withTempDataDir(async (dir) => {
      const filePath = dir.file("message-index.json");
      const seeded = await createMessageIndex({ filePath });
      await seeded.record(1, "market:1", 11);
      await chmod(filePath, 0o000);
      try {
        let index;
        await captureWarnings(async () => {
          index = await createMessageIndex({ filePath });
        });
        assert.equal(index.loadIssue?.errno, "EACCES");
        const files = await readdir(dir.root);
        assert.equal(files.filter((f) => f.includes(".corrupt.")).length, 0);
      } finally {
        await chmod(filePath, 0o600);
      }
      assert.equal(JSON.parse(await readFile(filePath, "utf8")).entries.length, 1);
    });
  },
);
