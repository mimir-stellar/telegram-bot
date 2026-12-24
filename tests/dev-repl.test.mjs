import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { startRepl, render, scan, sampleConfig } from "../dist/dev/repl.js";
import { MOCK_MARKET_CONTRACT_ID } from "../dist/stellar/mock-constants.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPL_BIN = path.resolve(ROOT, "dist/dev/repl.js");
const REPL_SRC = path.resolve(ROOT, "src/dev/repl.ts");
const TSX_CLI = path.resolve(ROOT, "node_modules/tsx/dist/cli.mjs");
const SRC_DECODE_STATS_JS = path.resolve(ROOT, "src/stellar/decode-stats.js");
const DIST_DECODE_STATS_JS = path.resolve(ROOT, "dist/stellar/decode-stats.js");

function runReplWithArgs(args, inputCommands, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        NODE_NO_WARNINGS: "1",
        ...env,
      },
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", reject);

    child.on("close", (exitCode) => {
      resolve({ exitCode, stdout, stderr });
    });

    child.stdin.write(inputCommands.join("\n") + "\n.exit\n");
    child.stdin.end();
  });
}

function runReplPiped(inputCommands, env = {}) {
  return runReplWithArgs([REPL_BIN], inputCommands, env);
}

// ── Acceptance Criteria: Starts Without .env or Network Access ──────────────

test("dev-repl: starts without .env or network credentials in empty environment", async () => {
  const { exitCode, stdout } = await runReplPiped(["help()"], {
    // Strip any possible Telegram or Stellar env vars
    BOT_TOKEN: undefined,
    TELEGRAM_CHAT_ID: undefined,
    STELLAR_RPC_URL: undefined,
  });

  assert.equal(exitCode, 0);
  assert.ok(stdout.includes("mimir>"));
  assert.ok(stdout.includes("Mimir Developer REPL"));
  assert.ok(stdout.includes("render(name, overrides?)"));
  assert.ok(stdout.includes("scan(n?)"));
});

// ── Piped Input: render Helper ──────────────────────────────────────────────

test("dev-repl: render helper formats market claim_created event from mock scenario", async () => {
  const { exitCode, stdout } = await runReplPiped(['render("claim_created")']);

  assert.equal(exitCode, 0);
  assert.ok(stdout.includes("mimir>"));
  assert.ok(stdout.includes("New claim"));
  assert.ok(stdout.includes("#7"));
  assert.ok(stdout.includes("crypto"));
});

test("dev-repl: render helper formats squad market_created event from mock scenario", async () => {
  const { exitCode, stdout } = await runReplPiped(['render("market_created")']);

  assert.equal(exitCode, 0);
  assert.ok(stdout.includes("New squad market"));
  assert.ok(stdout.includes("#5"));
  assert.ok(stdout.includes("Will Mimir settle its first claim on"));
});

test("dev-repl: render helper applies field overrides correctly", async () => {
  const { exitCode, stdout } = await runReplPiped([
    'render("claim_created", { claimId: 42, category: "sports" })',
  ]);

  assert.equal(exitCode, 0);
  assert.ok(stdout.includes("#42"));
  assert.ok(stdout.includes("Category: ⚽ sports"));
});

test("dev-repl: render helper formats fixture events not present in default scenario", async () => {
  const { exitCode, stdout } = await runReplPiped([
    'render("claim_cancelled")',
    'render("withdrawal")',
  ]);

  assert.equal(exitCode, 0);
  assert.ok(stdout.includes("cancelled"));
  assert.ok(stdout.includes("Withdrawal"));
});

// ── Piped Input: scan Helper ────────────────────────────────────────────────

test("dev-repl: scan helper decodes and logs events from in-process mock scenario", async () => {
  const { exitCode, stdout } = await runReplPiped(["scan(3)"]);

  assert.equal(exitCode, 0);
  assert.ok(stdout.includes("[ledger 990] market: claim_created #7"));
  assert.ok(stdout.includes("[ledger 992] market: claim_challenged #7"));
  assert.ok(stdout.includes("[ledger 993] market: oracle_changed"));
});

test("dev-repl: scan helper defaults to full mock scenario when n is omitted", async () => {
  const { exitCode, stdout } = await runReplPiped(["scan().length"]);

  assert.equal(exitCode, 0);
  // Default mock scenario contains 10 events
  assert.ok(stdout.includes("10"));
});

// ── Preloaded Context Exploration ───────────────────────────────────────────

test("dev-repl: preloaded with decode, format, and mock constants", async () => {
  const { exitCode, stdout } = await runReplPiped([
    "formatUsdc(25000000n)",
    "MOCK_MARKET_CONTRACT_ID",
    "typeof claimCreatedEvent",
    "config.network",
  ]);

  assert.equal(exitCode, 0);
  assert.ok(stdout.includes("2.5000000"));
  assert.ok(stdout.includes(MOCK_MARKET_CONTRACT_ID));
  assert.ok(stdout.includes("function"));
  assert.ok(stdout.includes("testnet"));
});

// ── In-Process API Verification ─────────────────────────────────────────────

test("dev-repl: in-process startRepl populates context and executes commands", async () => {
  let outputBuffer = "";

  const inputStream = new Readable({
    read() {
      this.push('formatUsdc(10000000n)\n');
      this.push('scan(1)\n');
      this.push(null);
    },
  });

  const outputStream = new Writable({
    write(chunk, encoding, callback) {
      outputBuffer += chunk.toString("utf8");
      callback();
    },
  });

  const server = startRepl({
    input: inputStream,
    output: outputStream,
    terminal: false,
    useColors: false,
  });

  // Verify server context bindings
  assert.ok(server.context.decode);
  assert.equal(typeof server.context.decodeEvent, "function");
  assert.equal(typeof server.context.formatUsdc, "function");
  assert.ok(server.context.format);
  assert.equal(typeof server.context.formatEvent, "function");
  assert.ok(server.context.mockConstants);
  assert.equal(server.context.MOCK_MARKET_CONTRACT_ID, MOCK_MARKET_CONTRACT_ID);
  assert.ok(server.context.config);
  assert.equal(server.context.sampleConfig.marketContractId, MOCK_MARKET_CONTRACT_ID);
  assert.ok(server.context.fixtures);
  assert.equal(typeof server.context.claimCreatedEvent, "function");
  assert.equal(typeof server.context.render, "function");
  assert.equal(typeof server.context.scan, "function");

  // Wait for stream to finish
  await new Promise((resolve) => inputStream.on("end", resolve));

  assert.ok(outputBuffer.includes("1.0000000"));
});

test("dev-repl: in-process render and scan functions work directly", () => {
  const claimCreatedOutput = render("claim_created", { claimId: 101 });
  assert.ok(claimCreatedOutput.includes("#101"));

  const squadMarketOutput = render("market_created");
  assert.ok(squadMarketOutput.includes("#5"));

  const scanned = scan(2);
  assert.equal(scanned.length, 2);
  assert.equal(scanned[0].payload.name, "claim_created");
  assert.equal(scanned[1].payload.name, "claim_challenged");
});

// ── No Import-Time Stub Writes (tsx, dist, and partial build boundary) ──────

test("dev-repl: runs from tsx without writing a stub src/stellar/decode-stats.js", async () => {
  assert.equal(
    fs.existsSync(SRC_DECODE_STATS_JS),
    false,
    "precondition: src/stellar/decode-stats.js must not exist before tsx launch",
  );

  const { exitCode, stdout, stderr } = await runReplWithArgs(
    [TSX_CLI, REPL_SRC],
    ["help()", 'render("claim_created")', "scan(1)"],
    {
      BOT_TOKEN: undefined,
      TELEGRAM_CHAT_ID: undefined,
      STELLAR_RPC_URL: undefined,
    },
  );

  assert.equal(exitCode, 0, `expected tsx REPL to exit 0, stderr: ${stderr}`);
  assert.ok(stdout.includes("mimir>"));
  assert.ok(stdout.includes("Mimir Developer REPL"));
  assert.ok(stdout.includes("New claim"));
  assert.ok(stdout.includes("[ledger 990] market: claim_created #7"));
  assert.equal(
    fs.existsSync(SRC_DECODE_STATS_JS),
    false,
    "tsx REPL must not write a stub decode-stats.js into src/stellar/",
  );
});

test("dev-repl: runs from dist without modifying dist/stellar/decode-stats.js", async () => {
  const beforeContent = fs.readFileSync(DIST_DECODE_STATS_JS, "utf8");
  const beforeMtimeMs = fs.statSync(DIST_DECODE_STATS_JS).mtimeMs;

  assert.ok(
    beforeContent.includes("DecodeOutcomeStats"),
    "dist/stellar/decode-stats.js should be the compiled module, not a stub",
  );

  const { exitCode, stdout, stderr } = await runReplPiped(['render("claim_created")']);

  assert.equal(exitCode, 0, `expected dist REPL to exit 0, stderr: ${stderr}`);
  assert.ok(stdout.includes("New claim"));
  assert.equal(fs.readFileSync(DIST_DECODE_STATS_JS, "utf8"), beforeContent);
  assert.equal(fs.statSync(DIST_DECODE_STATS_JS).mtimeMs, beforeMtimeMs);
});

test("dev-repl: fails cleanly without writing a stub when compiled decode-stats.js is missing", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mimir-repl-no-stub-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
    fs.cpSync(path.resolve(ROOT, "dist"), path.join(tmpDir, "dist"), { recursive: true });
    fs.symlinkSync(path.resolve(ROOT, "node_modules"), path.join(tmpDir, "node_modules"), "junction");
    fs.symlinkSync(path.resolve(ROOT, "tests"), path.join(tmpDir, "tests"), "junction");

    const missingStatsPath = path.join(tmpDir, "dist/stellar/decode-stats.js");
    fs.rmSync(missingStatsPath);
    assert.equal(fs.existsSync(missingStatsPath), false);

    const { exitCode, stderr } = await runReplWithArgs(
      [path.join(tmpDir, "dist/dev/repl.js")],
      ["help()"],
    );

    assert.notEqual(exitCode, 0, "partial dist build missing decode-stats.js must fail");
    assert.match(stderr, /ERR_MODULE_NOT_FOUND/);
    assert.match(stderr, /decode-stats\.js/);
    assert.equal(
      fs.existsSync(missingStatsPath),
      false,
      "dev REPL must not write a stub decode-stats.js into the build output",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
