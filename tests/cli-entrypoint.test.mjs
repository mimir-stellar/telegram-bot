/**
 * Shared CLI entry-point guard and usage-error helpers (issue #1357).
 *
 * Covers: direct execution matching across relative paths and symlinks,
 * CliUsageError formatting/exit-code mapping, and consistent EXIT_USAGE (4)
 * exits for argument errors across the CLIs that adopt the shared convention.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  CliUsageError,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_USAGE,
  exitCodeForCliError,
  formatCliError,
  isCliUsageError,
  isDirectExecution,
  runCliMain,
} from "../dist/cli.js";
import { runCursorCli } from "../dist/cursor-cli.js";

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

async function runNode(script, args = [], options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], {
      cwd: options.cwd ?? repoRoot,
      timeout: 30_000,
      ...options,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mimir-cli-entry-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ── isDirectExecution ───────────────────────────────────────────────────────

test("isDirectExecution matches direct paths, relative paths, and symlinks", async () => {
  const modulePath = path.resolve(repoRoot, "dist/doctor-cli.js");
  const moduleUrl = pathToFileURL(modulePath).href;

  assert.equal(isDirectExecution(moduleUrl, modulePath), true);
  assert.equal(isDirectExecution(moduleUrl, path.relative(repoRoot, modulePath)), true);
  assert.equal(isDirectExecution(moduleUrl, "./dist/doctor-cli.js"), true);

  await withTempDir(async (dir) => {
    const link = path.join(dir, "doctor-link.js");
    await symlink(modulePath, link);
    assert.equal(isDirectExecution(moduleUrl, link), true);
  });
});

test("isDirectExecution returns false for another script, blank argv, or bad URL", () => {
  const moduleUrl = pathToFileURL(path.resolve(repoRoot, "dist/doctor-cli.js")).href;
  assert.equal(isDirectExecution(moduleUrl, path.resolve(repoRoot, "dist/cursor-cli.js")), false);
  assert.equal(isDirectExecution(moduleUrl, undefined), false);
  assert.equal(isDirectExecution(moduleUrl, ""), false);
  assert.equal(isDirectExecution(moduleUrl, "   "), false);
  assert.equal(isDirectExecution("not a file url", "whatever"), false);
});

// ── CliUsageError / formatting / runner ─────────────────────────────────────

test("CliUsageError maps to EXIT_USAGE by default and keeps custom codes", () => {
  const usage = new CliUsageError("bad flag");
  assert.equal(isCliUsageError(usage), true);
  assert.equal(usage.exitCode, EXIT_USAGE);
  assert.equal(usage.exitCode, 4);
  assert.equal(exitCodeForCliError(usage), EXIT_USAGE);
  assert.equal(exitCodeForCliError(new Error("boom")), EXIT_ERROR);

  const documented = new CliUsageError("bad flag", { exitCode: 2 });
  assert.equal(documented.exitCode, 2);
  assert.equal(exitCodeForCliError(documented), 2);

  assert.equal(isCliUsageError(new Error("plain")), false);
});

test("formatCliError bounds messages and appends optional usage", () => {
  const plain = formatCliError(new Error("  one\n  two  "), "tool");
  assert.equal(plain, "[tool] one two");

  const usage = new CliUsageError("missing --file", { usage: "usage: tool <path>" });
  assert.equal(formatCliError(usage, "tool"), "[tool] missing --file\nusage: tool <path>");

  const long = formatCliError(new Error("x".repeat(500)));
  assert.equal(long.length, 300);
});

test("runCliMain runs only on direct execution and maps errors to exit codes", async () => {
  const modulePath = path.resolve(repoRoot, "dist/cli.js");
  const moduleUrl = pathToFileURL(modulePath).href;

  const skipped = runCliMain(moduleUrl, () => 7, { argv1: "/tmp/other.js" });
  assert.equal(skipped, undefined);

  const calls = [];
  await runCliMain(
    moduleUrl,
    () => {
      throw new CliUsageError("bad argument");
    },
    {
      argv1: modulePath,
      prefix: "tool",
      stderr: (line) => calls.push(["stderr", line]),
      exit: (code) => calls.push(["exit", code]),
    },
  );
  assert.deepEqual(calls, [
    ["stderr", "[tool] bad argument"],
    ["exit", EXIT_USAGE],
  ]);

  const okCalls = [];
  await runCliMain(moduleUrl, () => EXIT_OK, {
    argv1: modulePath,
    exit: (code) => okCalls.push(code),
  });
  assert.deepEqual(okCalls, []);

  const errorCalls = [];
  await runCliMain(
    moduleUrl,
    () => {
      throw new Error("boom");
    },
    {
      argv1: modulePath,
      stderr: () => {},
      exit: (code) => errorCalls.push(code),
    },
  );
  assert.deepEqual(errorCalls, [EXIT_ERROR]);
});

// ── Direct execution (relative path and symlink) ────────────────────────────

test("doctor CLI runs via a relative path and via a symlink", async () => {
  const relative = await runNode("dist/doctor-cli.js", ["--help"]);
  assert.equal(relative.code, 0, relative.stderr);
  assert.match(relative.stdout, /usage: npm run doctor/);

  await withTempDir(async (dir) => {
    const link = path.join(dir, "doctor-link.js");
    await symlink(path.resolve(repoRoot, "dist/doctor-cli.js"), link);
    const linked = await runNode(link, ["--help"]);
    assert.equal(linked.code, 0, linked.stderr);
    assert.match(linked.stdout, /usage: npm run doctor/);
  });
});

test("importing mock-run does not start the dry-run server", async () => {
  const result = await runNode(
    "--input-type=module",
    ["-e", "await import('./dist/mock-run.js'); console.log('IMPORTED_OK')"],
  );
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /IMPORTED_OK/);
  assert.doesNotMatch(result.stdout, /\[dry-run\]/);
});

// ── EXIT_USAGE across argument errors ───────────────────────────────────────

test("doctor CLI rejects unknown options with EXIT_USAGE", async () => {
  const result = await runNode("dist/doctor-cli.js", ["--unknown"]);
  assert.equal(result.code, EXIT_USAGE);
  assert.match(result.stderr, /unknown option: --unknown/);
});

test("config CLI rejects unknown options with EXIT_USAGE", async () => {
  const result = await runNode("dist/config-cli.js", ["--bogus-flag"]);
  assert.equal(result.code, EXIT_USAGE);
  assert.match(result.stderr, /unknown option: --bogus-flag/);
});

test("mock-run and mock-rpc reject argument errors with EXIT_USAGE", async () => {
  const poll = await runNode("dist/mock-run.js", ["--fail-events", "bogus"]);
  assert.equal(poll.code, EXIT_USAGE);
  assert.match(poll.stderr, /unknown failure kind "bogus"/);

  const rpc = await runNode("dist/stellar/mock-rpc.js", ["--port", "99999"]);
  assert.equal(rpc.code, EXIT_USAGE);
  assert.match(rpc.stderr, /0-65535/);
});

test("cursor CLI returns EXIT_USAGE for argument errors and keeps runtime errors at EXIT_ERROR", async () => {
  const unknownAction = await runCursorCli({
    argv: ["bogus-action"],
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(unknownAction.exitCode, EXIT_USAGE);

  const missingArchive = await runCursorCli({
    argv: ["check", "--file", "does-not-exist.json"],
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(missingArchive.exitCode, EXIT_USAGE);

  const missingFrom = await runCursorCli({
    argv: ["restore"],
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(missingFrom.exitCode, EXIT_USAGE);

  const badOption = await runCursorCli({
    argv: ["inspect", "--nope"],
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(badOption.exitCode, EXIT_USAGE);

  const missingBackup = await runCursorCli({
    argv: ["restore", "--from", path.join(os.tmpdir(), "mimir-no-such-backup.json")],
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(missingBackup.exitCode, EXIT_ERROR);
});

// ── Static invariant ────────────────────────────────────────────────────────

async function listTsFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listTsFiles(full)));
    } else if (entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

test("no per-file import.meta.url === pathToFileURL guards remain in src/", async () => {
  const files = await listTsFiles(path.join(repoRoot, "src"));
  const offenders = [];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    if (/import\.meta\.url\s*===?\s*pathToFileURL|pathToFileURL\([^)]*invokedPath/.test(text)) {
      offenders.push(path.relative(repoRoot, file));
    }
  }
  assert.deepEqual(offenders, []);
});
