import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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
import { runConfigCli } from "../dist/config-cli.js";
import { runCursorCli } from "../dist/cursor-cli.js";
import { parseDoctorArgs } from "../dist/doctor-cli.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIST_DOCTOR = path.join(REPO_ROOT, "dist", "doctor-cli.js");
const DIST_CURSOR = path.join(REPO_ROOT, "dist", "cursor-cli.js");
const DIST_CONFIG = path.join(REPO_ROOT, "dist", "config-cli.js");
const DIST_MOCK_RUN = path.join(REPO_ROOT, "dist", "mock-run.js");
const DIST_MOCK_RPC = path.join(REPO_ROOT, "dist", "stellar", "mock-rpc.js");

async function listTsFiles(dir) {
  const results = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listTsFiles(full)));
    } else if (entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

test("isDirectExecution matches absolute, relative, and symlinked paths", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mimir-cli-entry-"));
  try {
    const target = path.join(dir, "tool.js");
    const link = path.join(dir, "tool-link.js");
    const other = path.join(dir, "other.js");
    await writeFile(target, "// tool\n", "utf8");
    await writeFile(other, "// other\n", "utf8");
    await symlink(target, link);

    const moduleUrl = pathToFileURL(target).href;

    // Exact absolute path
    assert.equal(isDirectExecution(moduleUrl, target), true);
    // Relative path from CWD
    assert.equal(isDirectExecution(moduleUrl, path.relative(process.cwd(), target)), true);
    // Symlink pointing to target
    assert.equal(isDirectExecution(moduleUrl, link), true);
    // Symlinked moduleUrl vs direct target argv1
    assert.equal(isDirectExecution(pathToFileURL(link).href, target), true);

    // Negative / boundary cases
    assert.equal(isDirectExecution(moduleUrl, other), false);
    assert.equal(isDirectExecution(moduleUrl, undefined), false);
    assert.equal(isDirectExecution(moduleUrl, ""), false);
    assert.equal(isDirectExecution(moduleUrl, "   "), false);
    assert.equal(isDirectExecution("not-a-file-url", target), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CliUsageError defaults to EXIT_USAGE and formats bounded errors", () => {
  const err = new CliUsageError("unknown flag --foo", { usage: "Usage: tool [--bar]" });
  assert.equal(isCliUsageError(err), true);
  assert.equal(err.exitCode, EXIT_USAGE);
  assert.equal(EXIT_USAGE, 4);
  assert.equal(exitCodeForCliError(err), EXIT_USAGE);
  assert.equal(exitCodeForCliError(new Error("boom")), EXIT_ERROR);
  assert.equal(
    formatCliError(err, "tool"),
    "[tool] unknown flag --foo\nUsage: tool [--bar]",
  );

  // Whitespace collapsed and long messages bounded.
  const longErr = new CliUsageError(`bad\n\t${"x".repeat(500)}`);
  const formatted = formatCliError(longErr);
  assert.ok(!formatted.includes("\n"));
  assert.ok(formatted.length <= 300);
});

test("runCliMain skips when imported and maps usage vs runtime errors when direct", async () => {
  const moduleUrl = pathToFileURL(DIST_DOCTOR).href;

  // Not direct execution -> does not run fn.
  let called = false;
  const skipped = runCliMain(
    moduleUrl,
    () => {
      called = true;
    },
    { argv1: DIST_CURSOR },
  );
  assert.equal(skipped, undefined);
  assert.equal(called, false);

  // Direct execution throwing CliUsageError -> EXIT_USAGE (4).
  const stderrLines = [];
  const exitCodes = [];
  await runCliMain(
    moduleUrl,
    () => {
      throw new CliUsageError("bad flag", { usage: "Usage: doctor" });
    },
    {
      argv1: DIST_DOCTOR,
      prefix: "doctor",
      stderr: (line) => stderrLines.push(line),
      exit: (code) => exitCodes.push(code),
    },
  );
  assert.deepEqual(exitCodes, [EXIT_USAGE]);
  assert.deepEqual(stderrLines, ["[doctor] bad flag\nUsage: doctor"]);

  // Direct execution throwing plain Error -> EXIT_ERROR (1).
  const runtimeExits = [];
  await runCliMain(
    moduleUrl,
    () => {
      throw new Error("boom");
    },
    {
      argv1: DIST_DOCTOR,
      stderr: () => undefined,
      exit: (code) => runtimeExits.push(code),
    },
  );
  assert.deepEqual(runtimeExits, [EXIT_ERROR]);
});

test("doctor-cli runs when invoked via relative path and via symlink, and exits EXIT_USAGE on bad args", async () => {
  // Relative path invocation
  const rel = spawnSync(process.execPath, ["dist/doctor-cli.js", "--help"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(rel.status, EXIT_OK, `relative invocation failed: ${rel.stderr}`);
  assert.match(rel.stdout, /Usage: npm run doctor/);

  // Symlink invocation
  const dir = await mkdtemp(path.join(os.tmpdir(), "mimir-cli-symlink-"));
  try {
    const link = path.join(dir, "doctor-symlink.js");
    await symlink(DIST_DOCTOR, link);
    const sym = spawnSync(process.execPath, [link, "--help"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(sym.status, EXIT_OK, `symlink invocation failed: ${sym.stderr}`);
    assert.match(sym.stdout, /Usage: npm run doctor/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Bad argument -> EXIT_USAGE (4)
  assert.throws(() => parseDoctorArgs(["--unknown"]), CliUsageError);
  const bad = spawnSync(process.execPath, [DIST_DOCTOR, "--unknown"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(bad.status, EXIT_USAGE, `expected EXIT_USAGE (4), got ${bad.status}: ${bad.stderr}`);
  assert.match(bad.stderr, /Unknown argument: --unknown/);
});

test("mock-run, mock-rpc, cursor-cli, and config-cli exit EXIT_USAGE (4) on argument errors", async () => {
  // mock-run bad --fail-events kind and invalid --port
  const mockRun = spawnSync(process.execPath, [DIST_MOCK_RUN, "--fail-events", "bogus"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(mockRun.status, EXIT_USAGE, `mock-run expected EXIT_USAGE (4), got ${mockRun.status}`);
  assert.match(mockRun.stderr, /\[dry-run\]/);

  // mock-rpc invalid --port
  const mockRpc = spawnSync(process.execPath, [DIST_MOCK_RPC, "--port", "99999"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(mockRpc.status, EXIT_USAGE, `mock-rpc expected EXIT_USAGE (4), got ${mockRpc.status}`);
  assert.match(mockRpc.stderr, /\[mock-rpc\]/);

  // cursor-cli bad action and missing --archive
  const cursorBadAction = await runCursorCli({ argv: ["bogus-action"], stderr: () => undefined });
  assert.equal(cursorBadAction.exitCode, EXIT_USAGE);
  const cursorMissingArchive = await runCursorCli({ argv: ["check"], stderr: () => undefined });
  assert.equal(cursorMissingArchive.exitCode, EXIT_USAGE);

  const cursorSub = spawnSync(process.execPath, [DIST_CURSOR, "bogus-action"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(cursorSub.status, EXIT_USAGE);

  // config-cli unknown flag
  assert.equal(await runConfigCli(["--bogus-flag"]), EXIT_USAGE);
  const configSub = spawnSync(process.execPath, [DIST_CONFIG, "--bogus-flag"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(configSub.status, EXIT_USAGE);
});

test("importing dist/mock-run.js does not auto-execute main()", async () => {
  // Before #1357, mock-run.ts had no direct-execution guard and booted servers on import.
  await assert.doesNotReject(async () => {
    await import("../dist/mock-run.js");
  });
});

test("no per-file import.meta.url === pathToFileURL guards remain in src/", async () => {
  const files = await listTsFiles(path.join(REPO_ROOT, "src"));
  const offenders = [];
  for (const file of files) {
    const content = await readFile(file, "utf8");
    if (content.includes("pathToFileURL(")) {
      offenders.push(path.relative(REPO_ROOT, file));
    }
  }
  assert.deepEqual(offenders, [], `Found per-file pathToFileURL guards: ${offenders.join(", ")}`);
});
