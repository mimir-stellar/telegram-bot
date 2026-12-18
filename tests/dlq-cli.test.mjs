/**
 * Tests for src/dlq-cli.ts.
 *
 * Covers the dead-letter inspection CLI (`list`, `show <id>`, and
 * `purge [--older-than <dur>] [--yes]`) using isolated temporary files for each
 * subcommand. Verifies chat id redaction (`redactChatId`), dry-run safety when
 * `--yes` is omitted, atomic persistence when `--yes` is passed, and exit code
 * 2 on unknown subcommands or bad arguments.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  classifyDeadLetterReason,
  classifyReasonCode,
  createDeadLetterQueue,
  DEAD_LETTER_MAX_ACK_IDS,
  loadRecoveryCheckpoint,
  saveRecoveryCheckpoint,
} from "../dist/deadLetter.js";
import {
  acknowledgeDeadLetters,
  DLQ_EXIT_CODES,
  exportDeadLetterBundle,
  getDeadLetterStatus,
  listDeadLetters,
  parseDurationMs,
  purgeDeadLetters,
  recoverDeadLetters,
  runDlqCli,
  showDeadLetter,
  USAGE,
} from "../dist/dlq-cli.js";
import { redactChatId } from "../dist/status.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve("dist/dlq-cli.js");

const RAW_CHAT_ID = "-1001234567890";
const REDACTED_CHAT_ID = redactChatId(RAW_CHAT_ID);
const RAW_CHANNEL = "@mimir_alerts";
const REDACTED_CHANNEL = redactChatId(RAW_CHANNEL);
const BOT_TOKEN = "1234567890:" + "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";

async function withTempDlq(run, seedEntries = []) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mimir-dlq-cli-"));
  const filePath = path.join(directory, "dead-letter.json");
  let clock = 1_700_000_000_000;

  try {
    if (seedEntries.length > 0) {
      const queue = createDeadLetterQueue({
        filePath,
        maxEntries: 50,
        maxAttempts: 10,
        now: () => clock,
      });
      await queue.load();
      for (const item of seedEntries) {
        if (typeof item.at === "number") clock = item.at;
        await queue.enqueue({
          source: item.source ?? "market",
          ledger: item.ledger,
          eventName: item.eventName ?? "claim_created",
          text: item.text ?? `Notification @ ledger ${item.ledger}`,
          error: item.error ?? `Telegram 429 for chat ${RAW_CHAT_ID}`,
        });
      }
    }
    return await run({ directory, filePath, baseClock: 1_700_000_000_000 });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function captureIo() {
  const stdout = [];
  const stderr = [];
  return {
    stdout,
    stderr,
    out: (line) => stdout.push(line),
    err: (line) => stderr.push(line),
  };
}

// ── list subcommand ───────────────────────────────────────────────────────────

test("list returns parked entries and redacts chat ids in output", async () => {
  await withTempDlq(
    async ({ filePath }) => {
      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: ["list", "--file", filePath, "--chat-id", RAW_CHAT_ID],
        stdout: io.out,
        stderr: io.err,
      });

      assert.equal(exitCode, 0);
      assert.equal(io.stderr.length, 0);
      const output = io.stdout.join("\n");
      assert.match(output, /2 entry\(s\)/);
      assert.match(output, /claim_created/);
      assert.match(output, /market_resolved/);
      assert.equal(output.includes(RAW_CHAT_ID), false, "raw numeric chat id must not leak");
      assert.equal(output.includes(REDACTED_CHAT_ID), true, "redacted chat id must appear");

      const entries = await listDeadLetters({ filePath, chatId: RAW_CHAT_ID });
      assert.equal(entries.length, 2);
      assert.equal(entries[0].chatId, REDACTED_CHAT_ID);
      assert.equal(entries[0].lastError?.includes(RAW_CHAT_ID), false);
      assert.equal(entries[0].lastError?.includes(REDACTED_CHAT_ID), true);
    },
    [
      { ledger: 101, eventName: "claim_created", text: "Claim #1 created" },
      { ledger: 102, eventName: "market_resolved", source: "squad", text: "Squad resolved" },
    ],
  );
});

test("list on a missing file succeeds with 0 entries", async () => {
  await withTempDlq(async ({ filePath }) => {
    const io = captureIo();
    const { exitCode } = await runDlqCli({
      argv: ["list", "--file", filePath, "--chat-id", RAW_CHANNEL],
      stdout: io.out,
      stderr: io.err,
    });

    assert.equal(exitCode, 0);
    const output = io.stdout.join("\n");
    assert.match(output, /0 entries/);
    assert.equal(output.includes(RAW_CHANNEL), false);
    assert.equal(output.includes(REDACTED_CHANNEL), true);
  });
});

test("list --json outputs structured JSON with redacted chat ids", async () => {
  await withTempDlq(
    async ({ filePath }) => {
      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: ["list", "--file", filePath, "--chat-id", RAW_CHAT_ID, "--json"],
        stdout: io.out,
        stderr: io.err,
      });

      assert.equal(exitCode, 0);
      const rawJson = io.stdout.join("\n");
      assert.equal(rawJson.includes(RAW_CHAT_ID), false);
      const parsed = JSON.parse(rawJson);
      assert.equal(parsed.depth, 1);
      assert.equal(parsed.chatId, REDACTED_CHAT_ID);
      assert.equal(parsed.entries[0].chatId, REDACTED_CHAT_ID);
      assert.equal(parsed.entries[0].ledger, 55);
    },
    [{ ledger: 55, text: `Hello ${RAW_CHAT_ID}` }],
  );
});

// ── show subcommand ───────────────────────────────────────────────────────────

test("show <id> prints entry details with redacted chat id and scrubbed secrets", async () => {
  await withTempDlq(
    async ({ filePath }) => {
      const entries = await listDeadLetters({ filePath, chatId: RAW_CHAT_ID });
      assert.equal(entries.length, 1);
      const targetId = entries[0].id;

      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: ["show", targetId, "--file", filePath, "--chat-id", RAW_CHAT_ID],
        stdout: io.out,
        stderr: io.err,
      });

      assert.equal(exitCode, 0);
      const output = io.stdout.join("\n");
      assert.ok(output.includes(targetId));
      assert.ok(output.includes("claim_challenged"));
      assert.ok(output.includes("Detailed MarkdownV2 body"));
      assert.equal(output.includes(RAW_CHAT_ID), false);
      assert.equal(output.includes(REDACTED_CHAT_ID), true);
      assert.equal(output.includes(BOT_TOKEN), false);

      const shown = await showDeadLetter({ filePath, id: targetId, chatId: RAW_CHAT_ID });
      assert.equal(shown.id, targetId);
      assert.equal(shown.chatId, REDACTED_CHAT_ID);
    },
    [
      {
        ledger: 77,
        eventName: "claim_challenged",
        text: `Detailed MarkdownV2 body for chat ${RAW_CHAT_ID}`,
        error: `send to chat ${RAW_CHAT_ID} failed via bot${BOT_TOKEN}`,
      },
    ],
  );
});

test("show returns exit code 1 when the entry id does not exist", async () => {
  await withTempDlq(
    async ({ filePath }) => {
      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: ["show", "market:999:missing:00000000", "--file", filePath],
        stdout: io.out,
        stderr: io.err,
      });

      assert.equal(exitCode, 1);
      assert.match(io.stderr.join("\n"), /not found/);
    },
    [{ ledger: 10 }],
  );
});

test("show without an <id> prints usage and exits 2", async () => {
  await withTempDlq(async ({ filePath }) => {
    const io = captureIo();
    const { exitCode } = await runDlqCli({
      argv: ["show", "--file", filePath],
      stdout: io.out,
      stderr: io.err,
    });

    assert.equal(exitCode, 2);
    assert.ok(io.stderr.join("\n").includes(USAGE));
  });
});

// ── ack subcommand ────────────────────────────────────────────────────────────

test("ack without --yes performs a dry run and leaves the file untouched", async () => {
  await withTempDlq(
    async ({ filePath }) => {
      const entries = await listDeadLetters({ filePath, chatId: RAW_CHAT_ID });
      const beforeRaw = await readFile(filePath, "utf8");
      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: [
          "ack",
          entries[0].id,
          "market:999:missing:00000000",
          "--file",
          filePath,
          "--chat-id",
          RAW_CHAT_ID,
        ],
        stdout: io.out,
        stderr: io.err,
      });

      assert.equal(exitCode, 0);
      const output = io.stdout.join("\n");
      assert.match(output, /dry-run/i);
      assert.match(output, /would acknowledge 1 entry\(s\), 1 unmatched, 1 remaining/);
      assert.equal(output.includes(RAW_CHAT_ID), false);
      assert.equal(output.includes(REDACTED_CHAT_ID), true);
      assert.equal(await readFile(filePath, "utf8"), beforeRaw);
    },
    [{ ledger: 1 }, { ledger: 2 }],
  );
});

test("ack --yes atomically acknowledges valid entries and preserves unmatched entries", async () => {
  await withTempDlq(
    async ({ filePath }) => {
      const before = await listDeadLetters({ filePath, chatId: RAW_CHAT_ID });
      assert.equal(before.length, 3);
      const [e1, e2, e3] = before;

      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: [
          "ack",
          e1.id,
          "market:999:missing:00000000",
          e3.id,
          "--yes",
          "--file",
          filePath,
          "--chat-id",
          RAW_CHAT_ID,
          "--json",
        ],
        stdout: io.out,
        stderr: io.err,
      });

      assert.equal(exitCode, 0);
      assert.equal(io.stderr.length, 0);
      const rawJson = io.stdout.join("\n");
      assert.equal(rawJson.includes(RAW_CHAT_ID), false);

      const parsed = JSON.parse(rawJson);
      assert.equal(parsed.dryRun, false);
      assert.equal(parsed.acknowledged, 2);
      assert.equal(parsed.remaining, 1);
      assert.deepEqual(parsed.acknowledgedIds, [e1.id, e3.id]);
      assert.deepEqual(parsed.unmatchedIds, ["market:999:missing:00000000"]);
      assert.equal(parsed.chatId, REDACTED_CHAT_ID);

      // Atomic write-then-rename leaves no .tmp file and preserves unmatched entry untouched.
      await assert.rejects(() => stat(`${filePath}.tmp`));
      const persisted = JSON.parse(await readFile(filePath, "utf8"));
      assert.equal(persisted.version, 1);
      assert.equal(persisted.entries.length, 1);
      assert.equal(persisted.entries[0].id, e2.id);
      assert.equal(persisted.entries[0].attempts, e2.attempts);

      // Direct API verification.
      const apiRes = await acknowledgeDeadLetters({
        filePath,
        ids: [e2.id],
        yes: false,
        chatId: RAW_CHAT_ID,
      });
      assert.equal(apiRes.dryRun, true);
      assert.equal(apiRes.acknowledged, 1);
      assert.equal(apiRes.remaining, 0);
      assert.deepEqual(apiRes.unmatchedIds, []);
    },
    [{ ledger: 10 }, { ledger: 20 }, { ledger: 30 }],
  );
});

test("ack rejects missing or over-limit id lists with exit code 2", async () => {
  await withTempDlq(async ({ filePath }) => {
    const emptyIo = captureIo();
    const emptyRes = await runDlqCli({
      argv: ["ack", "--file", filePath],
      stdout: emptyIo.out,
      stderr: emptyIo.err,
    });
    assert.equal(emptyRes.exitCode, 2);
    assert.ok(emptyIo.stderr.join("\n").includes(USAGE));

    const overLimit = Array.from(
      { length: DEAD_LETTER_MAX_ACK_IDS + 1 },
      (_, i) => `market:${i}:claim_created:00000000`,
    );
    const overIo = captureIo();
    const overRes = await runDlqCli({
      argv: ["ack", ...overLimit, "--yes", "--file", filePath],
      stdout: overIo.out,
      stderr: overIo.err,
    });
    assert.equal(overRes.exitCode, 2);
    assert.ok(overIo.stderr.join("\n").includes(USAGE));
  });
});

// ── purge subcommand ──────────────────────────────────────────────────────────

test("purge without --yes performs a dry run and leaves the file untouched", async () => {
  await withTempDlq(
    async ({ filePath }) => {
      const beforeRaw = await readFile(filePath, "utf8");
      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: ["purge", "--file", filePath, "--chat-id", RAW_CHAT_ID],
        stdout: io.out,
        stderr: io.err,
      });

      assert.equal(exitCode, 0);
      const output = io.stdout.join("\n");
      assert.match(output, /dry-run/i);
      assert.match(output, /would purge 2 entry\(s\), 0 remaining/);
      assert.equal(output.includes(RAW_CHAT_ID), false);
      assert.equal(output.includes(REDACTED_CHAT_ID), true);

      const afterRaw = await readFile(filePath, "utf8");
      assert.equal(afterRaw, beforeRaw, "dry-run must not modify the queue file");
    },
    [{ ledger: 1 }, { ledger: 2 }],
  );
});

test("purge --yes atomically removes all entries and leaves no .tmp file", async () => {
  await withTempDlq(
    async ({ filePath }) => {
      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: ["purge", "--yes", "--file", filePath, "--chat-id", RAW_CHAT_ID],
        stdout: io.out,
        stderr: io.err,
      });

      assert.equal(exitCode, 0);
      assert.match(io.stdout.join("\n"), /purged 2 entry\(s\), 0 remaining/);
      await assert.rejects(() => stat(`${filePath}.tmp`));

      const persisted = JSON.parse(await readFile(filePath, "utf8"));
      assert.equal(persisted.version, 1);
      assert.deepEqual(persisted.entries, []);
    },
    [{ ledger: 1 }, { ledger: 2 }],
  );
});

test("purge --older-than <dur> filters by age in dry-run and --yes modes", async () => {
  const t0 = 1_700_000_000_000;
  const hourMs = 3_600_000;

  await withTempDlq(
    async ({ filePath }) => {
      const now = () => t0 + 3 * hourMs;
      const beforeRaw = await readFile(filePath, "utf8");

      // Dry-run with --older-than 90m: only the two oldest entries (3h and 2h old) match.
      const dryIo = captureIo();
      const dryRes = await runDlqCli({
        argv: ["purge", "--older-than", "90m", "--file", filePath],
        now,
        stdout: dryIo.out,
        stderr: dryIo.err,
      });
      assert.equal(dryRes.exitCode, 0);
      assert.match(dryIo.stdout.join("\n"), /dry-run: would purge 2 entry\(s\), 1 remaining/);
      assert.equal(await readFile(filePath, "utf8"), beforeRaw);

      // Commit purge with --yes.
      const commitIo = captureIo();
      const commitRes = await runDlqCli({
        argv: ["purge", "--older-than", "90m", "--yes", "--file", filePath],
        now,
        stdout: commitIo.out,
        stderr: commitIo.err,
      });
      assert.equal(commitRes.exitCode, 0);
      assert.match(commitIo.stdout.join("\n"), /purged 2 entry\(s\), 1 remaining/);

      const remaining = await listDeadLetters({ filePath });
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].ledger, 30);

      // Direct API verification.
      const apiRes = await purgeDeadLetters({
        filePath,
        olderThan: "30m",
        yes: false,
        now,
      });
      assert.equal(apiRes.dryRun, true);
      assert.equal(apiRes.purged, 1);
      assert.equal(apiRes.remaining, 0);
    },
    [
      { ledger: 10, at: t0 },               // 3h old
      { ledger: 20, at: t0 + hourMs },      // 2h old
      { ledger: 30, at: t0 + 2 * hourMs },  // 1h old
    ],
  );
});

// ── Usage / unknown subcommands / invalid flags ───────────────────────────────

test("unknown subcommands and invalid flags print usage and exit 2", async () => {
  await withTempDlq(async ({ filePath }) => {
    for (const badArgv of [
      [],
      ["unknown"],
      ["resend"],
      ["list", "--unknown-flag"],
      ["list", "--yes"],
      ["list", "--older-than", "10m"],
      ["ack", "--older-than", "10m", "id-1"],
      ["purge", "--older-than", "not-a-duration"],
      ["purge", "--older-than"],
      ["show", "id-1", "extra-arg"],
    ]) {
      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: [...badArgv, "--file", filePath],
        stdout: io.out,
        stderr: io.err,
      });
      assert.equal(exitCode, 2, `expected exitCode 2 for argv=${JSON.stringify(badArgv)}`);
      assert.ok(
        io.stderr.join("\n").includes("usage:"),
        `expected usage in stderr for argv=${JSON.stringify(badArgv)}`,
      );
    }
  });
});

test("subprocess execution exits with code 2 on unknown subcommand", async () => {
  await assert.rejects(
    async () => {
      await execFileAsync(process.execPath, [CLI_PATH, "not-a-command"]);
    },
    (err) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /usage:/);
      return true;
    },
  );
});

test("parseDurationMs supports ms, s, m, h, d, w and compound durations", () => {
  assert.equal(parseDurationMs("500ms"), 500);
  assert.equal(parseDurationMs("30s"), 30_000);
  assert.equal(parseDurationMs("15m"), 900_000);
  assert.equal(parseDurationMs("2h"), 7_200_000);
  assert.equal(parseDurationMs("1d"), 86_400_000);
  assert.equal(parseDurationMs("1w"), 7 * 86_400_000);
  assert.equal(parseDurationMs("1h30m"), 5_400_000);
  assert.throws(() => parseDurationMs(""), /requires a duration/);
  assert.throws(() => parseDurationMs("abc"), /invalid --older-than/);
});

// ── Stable exit codes & machine-readable stdout ───────────────────────────────

test("malformed JSON and invalid schema exit with code 3 and keep stdout empty", async () => {
  await withTempDlq(async ({ filePath }) => {
    for (const badBody of ["{not-json", JSON.stringify({ version: 2, entries: [] }), JSON.stringify({ version: 1, entries: [{}] })]) {
      await writeFile(filePath, badBody, "utf8");
      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: ["list", "--file", filePath, "--json"],
        stdout: io.out,
        stderr: io.err,
      });

      assert.equal(exitCode, DLQ_EXIT_CODES.MALFORMED_FILE);
      assert.equal(io.stdout.length, 0, "stdout must remain empty on error");
      assert.match(io.stderr.join("\n"), /malformed/);
    }
  });
});

test("access failure (e.g. EISDIR) exits with code 4 and keeps stdout empty", async () => {
  await withTempDlq(async ({ directory }) => {
    const io = captureIo();
    const { exitCode } = await runDlqCli({
      argv: ["list", "--file", directory, "--json"],
      stdout: io.out,
      stderr: io.err,
    });

    assert.equal(exitCode, DLQ_EXIT_CODES.ACCESS_ERROR);
    assert.equal(io.stdout.length, 0, "stdout must remain empty on access failure");
    assert.match(io.stderr.join("\n"), /cannot read dead-letter file/);
  });
});

test("subprocess --json stdout is pure JSON without load logs, and exits 3/4 on failures", async () => {
  await withTempDlq(
    async ({ directory, filePath }) => {
      const { stdout, stderr } = await execFileAsync(process.execPath, [
        CLI_PATH,
        "list",
        "--file",
        filePath,
        "--json",
      ]);
      assert.equal(stderr.includes("[dlq]"), false);
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.depth, 1);

      await writeFile(filePath, "{broken", "utf8");
      await assert.rejects(
        () => execFileAsync(process.execPath, [CLI_PATH, "list", "--file", filePath, "--json"]),
        (err) => err.code === 3 && err.stdout === "" && /malformed/.test(err.stderr),
      );

      await assert.rejects(
        () => execFileAsync(process.execPath, [CLI_PATH, "list", "--file", directory, "--json"]),
        (err) => err.code === 4 && err.stdout === "" && /cannot read/.test(err.stderr),
      );
    },
    [{ ledger: 88 }],
  );
});
test("list and show surface stored networkPassphrase and purge --yes can still remove entries", async () => {
  await withTempDlq(async ({ filePath }) => {
    const queue = createDeadLetterQueue({
      filePath,
      maxEntries: 10,
      maxAttempts: 5,
      networkPassphrase: "Test SDF Network ; September 2015",
      now: () => 1_700_000_000_000,
    });
    await queue.load();
    const entry = await queue.enqueue({
      source: "market",
      ledger: 90,
      eventName: "claim_created",
      text: "cross-network entry",
      error: "Telegram 429",
    });

    const listIo = captureIo();
    const listRes = await runDlqCli({
      argv: ["list", "--file", filePath],
      stdout: listIo.out,
      stderr: listIo.err,
    });
    assert.equal(listRes.exitCode, 0);
    assert.match(listIo.stdout.join("\n"), /network=Test SDF Network ; September 2015/);

    const showIo = captureIo();
    const showRes = await runDlqCli({
      argv: ["show", entry.id, "--file", filePath],
      stdout: showIo.out,
      stderr: showIo.err,
    });
    assert.equal(showRes.exitCode, 0);
    assert.match(showIo.stdout.join("\n"), /network:\s+Test SDF Network ; September 2015/);

    const purgeRes = await purgeDeadLetters({ filePath, yes: true });
    assert.equal(purgeRes.purged, 1);
    assert.equal(purgeRes.remaining, 0);
  });
});
// ── bundle subcommand ─────────────────────────────────────────────────────────

test("bundle exports queue metadata and stable reason codes without credentials or destinations", async () => {
  const RAW_BODY = "PRIVATE-ALERT-PAYLOAD-98765";
  await withTempDlq(
    async ({ directory, filePath }) => {
      const outFile = path.join(directory, "incident-bundle.json");
      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: ["bundle", "--file", filePath, "--out", outFile, "--chat-id", RAW_CHAT_ID],
        stdout: io.out,
        stderr: io.err,
      });

      assert.equal(exitCode, 0);
      assert.equal(io.stderr.length, 0);
      assert.match(io.stdout.join("\n"), /exported incident bundle \(depth=2\)/);

      const bundleRaw = await readFile(outFile, "utf8");
      assert.equal(bundleRaw.includes(RAW_CHAT_ID), false, "raw chat id must be omitted");
      assert.equal(bundleRaw.includes(REDACTED_CHAT_ID), false, "chat id must not appear in bundle");
      assert.equal(bundleRaw.includes(RAW_CHANNEL), false, "channel handle must be omitted");
      assert.equal(bundleRaw.includes(BOT_TOKEN), false, "bot token must be omitted");
      assert.equal(bundleRaw.includes(RAW_BODY), false, "raw message body must be omitted");

      const bundle = JSON.parse(bundleRaw);
      assert.equal(bundle.schemaVersion, 1);
      assert.equal(bundle.queue.depth, 2);
      assert.deepEqual(bundle.queue.bySource, { market: 1, squad: 1 });
      assert.deepEqual(bundle.queue.byReasonCode, {
        DLQ_RATE_LIMITED: 1,
        DLQ_AUTH_ERROR: 1,
      });
      assert.equal(bundle.entries.length, 2);
      assert.equal(bundle.entries[0].reasonCode, "DLQ_RATE_LIMITED");
      assert.equal(bundle.entries[1].reasonCode, "DLQ_AUTH_ERROR");
      assert.equal(bundle.entries[0].text, undefined);
      assert.equal(bundle.entries[0].lastError, undefined);
      assert.ok(bundle.entries[0].textBytes > 0);
    },
    [
      {
        ledger: 201,
        source: "market",
        text: `${RAW_BODY} to ${RAW_CHAT_ID}`,
        error: `429 Too Many Requests for chat ${RAW_CHAT_ID} bot${BOT_TOKEN}`,
      },
      {
        ledger: 202,
        source: "squad",
        text: `${RAW_BODY} to ${RAW_CHANNEL}`,
        error: `403 Forbidden: bot was blocked by ${RAW_CHANNEL}`,
      },
    ],
  );
});

test("bundle on an empty or missing queue exports empty metadata cleanly", async () => {
  await withTempDlq(async ({ filePath }) => {
    const bundle = await exportDeadLetterBundle({ filePath });
    assert.equal(bundle.schemaVersion, 1);
    assert.equal(bundle.queue.depth, 0);
    assert.deepEqual(bundle.queue.byReasonCode, {});
    assert.deepEqual(bundle.entries, []);
    assert.equal(classifyReasonCode("ETIMEDOUT"), "DLQ_TIMEOUT");
    assert.equal(classifyReasonCode(null), "DLQ_UNKNOWN");
  });
});
// ── recover subcommand ────────────────────────────────────────────────────────

test("recover persists a bounded checkpoint and resumes without reprocessing acknowledged entries", async () => {
  await withTempDlq(
    async ({ directory, filePath }) => {
      const checkpointFile = path.join(directory, "recovery-checkpoint.json");
      const processedLedgers = [];

      // Dry run leaves queue and checkpoint untouched.
      const dryRun = await recoverDeadLetters({
        filePath,
        checkpointFile,
        limit: 2,
        chatId: RAW_CHAT_ID,
      });
      assert.equal(dryRun.dryRun, true);
      assert.equal(dryRun.recovered, 2);
      assert.equal(dryRun.interrupted, true);
      assert.equal(await loadRecoveryCheckpoint(checkpointFile), null);

      // First run: bounded to 2 entries (interrupted before processing all 4).
      const firstRun = await recoverDeadLetters({
        filePath,
        checkpointFile,
        limit: 2,
        maxAcknowledgedIds: 3,
        yes: true,
        chatId: RAW_CHAT_ID,
        send: async (_text, entry) => {
          processedLedgers.push(entry.ledger);
        },
      });
      assert.equal(firstRun.dryRun, false);
      assert.equal(firstRun.recovered, 2);
      assert.equal(firstRun.interrupted, true);
      assert.equal(firstRun.completed, false);
      assert.equal(firstRun.remaining, 2);
      assert.deepEqual(processedLedgers, [101, 102]);

      const checkpointAfterFirst = await loadRecoveryCheckpoint(checkpointFile, 3);
      assert.ok(checkpointAfterFirst);
      assert.equal(checkpointAfterFirst.completed, false);
      assert.equal(checkpointAfterFirst.acknowledgedIds.length, 2);

      // Re-add ledger 101 to simulate an interruption before queue persistence
      // or a stale copy; resuming must skip already-acknowledged entries.
      // Seeded entries use a fixed 2023 clock; disable age expiry so this real-clock queue keeps them.
      const queue = createDeadLetterQueue({ filePath, maxEntries: 50, maxAttempts: 10, maxAgeMs: null });
      await queue.load();
      await queue.enqueue({
        source: "market",
        ledger: 101,
        eventName: "claim_created",
        text: "Notification @ ledger 101",
        error: "re-injected",
      });

      const secondRun = await recoverDeadLetters({
        filePath,
        checkpointFile,
        maxAcknowledgedIds: 3,
        yes: true,
        chatId: RAW_CHAT_ID,
        send: async (_text, entry) => {
          processedLedgers.push(entry.ledger);
        },
      });
      assert.equal(secondRun.skippedAcknowledged, 1, "already-acknowledged entry 101 must be skipped");
      assert.equal(secondRun.recovered, 2);
      assert.equal(secondRun.interrupted, false);
      assert.equal(secondRun.completed, true);
      assert.equal(secondRun.remaining, 0);
      assert.deepEqual(processedLedgers, [101, 102, 103, 104]);

      // Checkpoint is bounded to maxAcknowledgedIds (3 of 4).
      const finalCheckpoint = await loadRecoveryCheckpoint(checkpointFile, 3);
      assert.ok(finalCheckpoint);
      assert.equal(finalCheckpoint.completed, true);
      assert.equal(finalCheckpoint.acknowledgedIds.length, 3);
    },
    [
      { ledger: 101 },
      { ledger: 102 },
      { ledger: 103 },
      { ledger: 104 },
    ],
  );
});

test("recover respects AbortSignal interruption and CLI --source / --limit / --reset-checkpoint", async () => {
  await withTempDlq(
    async ({ directory, filePath }) => {
      const checkpointFile = path.join(directory, "abort-checkpoint.json");
      await saveRecoveryCheckpoint(checkpointFile, {
        version: 1,
        updatedAt: new Date().toISOString(),
        acknowledgedIds: ["stale:0:none:00000000"],
        completed: false,
      });

      const controller = new AbortController();
      const processed = [];
      const res = await recoverDeadLetters({
        filePath,
        checkpointFile,
        source: "market",
        resetCheckpoint: true,
        yes: true,
        signal: controller.signal,
        send: async (_text, entry) => {
          processed.push(entry.ledger);
          controller.abort();
        },
      });
      assert.equal(res.recovered, 1);
      assert.equal(res.interrupted, true);
      assert.equal(res.remaining, 2); // 1 market left + 1 squad untouched
      assert.deepEqual(processed, [10]);

      // CLI invocation completes the remaining market entry without touching squad.
      const io = captureIo();
      const cliRes = await runDlqCli({
        argv: [
          "recover",
          "--file",
          filePath,
          "--checkpoint",
          checkpointFile,
          "--source",
          "market",
          "--yes",
          "--json",
        ],
        stdout: io.out,
        stderr: io.err,
      });
      assert.equal(cliRes.exitCode, 0);
      const parsed = JSON.parse(io.stdout.join("\n"));
      assert.equal(parsed.recovered, 1);
      assert.equal(parsed.completed, true);
      assert.equal(parsed.remaining, 1);
    },
    [
      { ledger: 10, source: "market" },
      { ledger: 20, source: "market" },
      { ledger: 30, source: "squad" },
    ],
  );
});
// ── status subcommand ─────────────────────────────────────────────────────────

test("status reports counts and reason categories without raw message text or destinations", async () => {
  const RAW_BODY = "RAW-NOTIFICATION-BODY-12345";
  await withTempDlq(
    async ({ filePath }) => {
      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: ["status", "--file", filePath],
        stdout: io.out,
        stderr: io.err,
      });

      assert.equal(exitCode, 0);
      assert.equal(io.stderr.length, 0);
      const output = io.stdout.join("\n");
      assert.match(output, /depth=3/);
      assert.match(output, /rate_limited=2/);
      assert.match(output, /network=1/);
      assert.equal(output.includes(RAW_BODY), false, "raw message text must not appear in status");
      assert.equal(output.includes(RAW_CHAT_ID), false, "raw chat id must not appear in status");
      assert.equal(output.includes(BOT_TOKEN), false, "bot token must not appear in status");

      const jsonIo = captureIo();
      const jsonRes = await runDlqCli({
        argv: ["status", "--file", filePath, "--json"],
        stdout: jsonIo.out,
        stderr: jsonIo.err,
      });
      assert.equal(jsonRes.exitCode, 0);
      const jsonRaw = jsonIo.stdout.join("\n");
      assert.equal(jsonRaw.includes(RAW_BODY), false);
      assert.equal(jsonRaw.includes(RAW_CHAT_ID), false);
      assert.equal(jsonRaw.includes(BOT_TOKEN), false);
      const parsed = JSON.parse(jsonRaw);
      assert.equal(parsed.depth, 3);
      assert.deepEqual(parsed.bySource, { market: 2, squad: 1 });
      assert.deepEqual(parsed.byReason, { rate_limited: 2, network: 1 });
      assert.equal(parsed.maxAttemptsSeen, 1);

      const summary = await getDeadLetterStatus({ filePath });
      assert.equal(summary.depth, 3);
    },
    [
      {
        ledger: 101,
        source: "market",
        text: `${RAW_BODY} for ${RAW_CHAT_ID}`,
        error: `Telegram 429 Too Many Requests for chat ${RAW_CHAT_ID} bot${BOT_TOKEN}`,
      },
      {
        ledger: 102,
        source: "market",
        text: `${RAW_BODY} second`,
        error: "429 retry after 5",
      },
      {
        ledger: 103,
        source: "squad",
        text: `${RAW_BODY} third`,
        error: "ECONNREFUSED 127.0.0.1:443",
      },
    ],
  );
});

test("status on an empty or missing queue reports depth=0", async () => {
  await withTempDlq(async ({ filePath }) => {
    const io = captureIo();
    const { exitCode } = await runDlqCli({
      argv: ["status", "--file", filePath],
      stdout: io.out,
      stderr: io.err,
    });
    assert.equal(exitCode, 0);
    assert.match(io.stdout.join("\n"), /depth=0/);
    assert.equal(classifyDeadLetterReason(null), "unknown");
    assert.equal(classifyDeadLetterReason("503 Service Unavailable"), "server_error");
  });
});
test("list displays dead-letter age from oldest retained failure rather than file mtime", async () => {
  const oldestAt = Date.parse("2026-10-18T10:00:00.000Z");
  const newerAt = Date.parse("2026-10-18T12:00:00.000Z");
  const nowAt = Date.parse("2026-10-18T12:15:00.000Z");

  await withTempDlq(
    async ({ filePath }) => {
      // Touch file mtime to `nowAt` so mtime-based age would be 0s, not 2h 15m.
      const touchTime = new Date(nowAt);
      await utimes(filePath, touchTime, touchTime);

      const textIo = captureIo();
      const textRes = await runDlqCli({
        argv: ["list", "--file", filePath],
        now: () => nowAt,
        stdout: textIo.out,
        stderr: textIo.err,
      });
      assert.equal(textRes.exitCode, 0);
      assert.match(textIo.stdout.join("\n"), /age=2h 15m/);

      const jsonIo = captureIo();
      const jsonRes = await runDlqCli({
        argv: ["list", "--file", filePath, "--json"],
        now: () => nowAt,
        stdout: jsonIo.out,
        stderr: jsonIo.err,
      });
      assert.equal(jsonRes.exitCode, 0);
      const parsed = JSON.parse(jsonIo.stdout.join("\n"));
      assert.equal(parsed.oldestEnqueuedAt, "2026-10-18T10:00:00.000Z");
      assert.equal(parsed.oldestAgeMs, 2 * 3_600_000 + 15 * 60_000);
      assert.equal(parsed.oldestAge, "2h 15m");
      assert.equal(parsed.missingTimestamps, 0);
    },
    [
      { ledger: 201, at: newerAt, text: "newer failure" },
      { ledger: 202, at: oldestAt, text: "oldest failure" },
    ],
  );
});

test("list and show handle missing legacy timestamps explicitly", async () => {
  const nowAt = Date.parse("2026-10-18T12:00:00.000Z");

  await withTempDlq(async ({ filePath }) => {
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        updatedAt: "2026-10-18T11:59:00.000Z",
        entries: [
          {
            id: "market:301:claim_created:00000001",
            source: "market",
            ledger: 301,
            eventName: "claim_created",
            text: "legacy entry without timestamp",
            attempts: 1,
            lastError: "429",
          },
        ],
      }),
      "utf8",
    );

    const listIo = captureIo();
    const listRes = await runDlqCli({
      argv: ["list", "--file", filePath],
      now: () => nowAt,
      stdout: listIo.out,
      stderr: listIo.err,
    });
    assert.equal(listRes.exitCode, 0);
    const listOut = listIo.stdout.join("\n");
    assert.match(listOut, /age=unknown \(missing legacy timestamp\)/);
    assert.match(listOut, /enqueued=unknown/);

    const listJsonIo = captureIo();
    await runDlqCli({
      argv: ["list", "--file", filePath, "--json"],
      now: () => nowAt,
      stdout: listJsonIo.out,
      stderr: listJsonIo.err,
    });
    const listParsed = JSON.parse(listJsonIo.stdout.join("\n"));
    assert.equal(listParsed.oldestEnqueuedAt, null);
    assert.equal(listParsed.oldestAgeMs, null);
    assert.equal(listParsed.oldestAge, null);
    assert.equal(listParsed.missingTimestamps, 1);
    assert.equal(listParsed.entries[0].enqueuedAt, null);

    const showIo = captureIo();
    const showRes = await runDlqCli({
      argv: ["show", "market:301:claim_created:00000001", "--file", filePath],
      now: () => nowAt,
      stdout: showIo.out,
      stderr: showIo.err,
    });
    assert.equal(showRes.exitCode, 0);
    const showOut = showIo.stdout.join("\n");
    assert.match(showOut, /enqueuedAt: unknown \(missing legacy timestamp\)/);
    assert.match(showOut, /age:\s+unknown \(missing legacy timestamp\)/);
  });
});
// ── Duplicate ID rejection ────────────────────────────────────────────────────

test("list, show, and purge --yes reject duplicate entry IDs and preserve the source file", async () => {
  await withTempDlq(async ({ filePath }) => {
    const duplicateId = `market:42:claim_created:${RAW_CHAT_ID}`;
    const raw = JSON.stringify(
      {
        version: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        entries: [
          {
            id: duplicateId,
            enqueuedAt: "2026-01-01T00:00:00.000Z",
            source: "market",
            ledger: 42,
            eventName: "claim_created",
            text: "first",
            attempts: 1,
            lastError: "Telegram 429",
          },
          {
            id: duplicateId,
            enqueuedAt: "2026-01-01T00:05:00.000Z",
            source: "market",
            ledger: 42,
            eventName: "claim_created",
            text: "second",
            attempts: 2,
            lastError: "Telegram 500",
          },
        ],
      },
      null,
      2,
    );
    await writeFile(filePath, raw, "utf8");

    for (const argv of [
      ["list", "--file", filePath, "--chat-id", RAW_CHAT_ID],
      ["show", duplicateId, "--file", filePath, "--chat-id", RAW_CHAT_ID],
      ["purge", "--yes", "--file", filePath, "--chat-id", RAW_CHAT_ID],
    ]) {
      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv,
        stdout: io.out,
        stderr: io.err,
      });

      assert.equal(exitCode, DLQ_EXIT_CODES.MALFORMED_FILE, `expected the malformed-file exit code for ${argv[0]}`);
      assert.equal(io.stdout.length, 0);
      const errText = io.stderr.join("\n");
      assert.match(errText, /duplicate dead-letter entry id\(s\)/);
      assert.equal(errText.includes(RAW_CHAT_ID), false, "raw chat id must not leak in error");
      assert.equal(errText.includes(REDACTED_CHAT_ID), true, "redacted chat id should appear");
      assert.equal(await readFile(filePath, "utf8"), raw, "source file must remain untouched");
    }
  });
});
test("list --json exposes expired counter when maxAgeMs is configured", async () => {
  const t0 = 1_700_000_000_000;
  await withTempDlq(
    async ({ filePath }) => {
      const io = captureIo();
      const { exitCode } = await runDlqCli({
        argv: ["list", "--file", filePath, "--json"],
        now: () => t0 + 120_000,
        stdout: io.out,
        stderr: io.err,
      });
      // Without DEAD_LETTER_MAX_AGE_MS set, offline list keeps all entries.
      assert.equal(exitCode, 0);
      const withoutLimit = JSON.parse(io.stdout.join("\n"));
      assert.equal(withoutLimit.depth, 2);
      assert.equal(withoutLimit.expired, 0);

      // With DEAD_LETTER_MAX_AGE_MS=60000, the 2-minute-old entry expires while the 30s-old entry stays.
      const prev = process.env.DEAD_LETTER_MAX_AGE_MS;
      process.env.DEAD_LETTER_MAX_AGE_MS = "60000";
      try {
        const io2 = captureIo();
        const res2 = await runDlqCli({
          argv: ["list", "--file", filePath, "--json"],
          now: () => t0 + 120_000,
          stdout: io2.out,
          stderr: io2.err,
        });
        assert.equal(res2.exitCode, 0);
        const withLimit = JSON.parse(io2.stdout.join("\n"));
        assert.equal(withLimit.depth, 1);
        assert.equal(withLimit.expired, 1);
        assert.equal(withLimit.entries[0].ledger, 20);
      } finally {
        if (prev === undefined) delete process.env.DEAD_LETTER_MAX_AGE_MS;
        else process.env.DEAD_LETTER_MAX_AGE_MS = prev;
      }
    },
    [
      { ledger: 10, at: t0 },
      { ledger: 20, at: t0 + 90_000 },
    ],
  );
});
