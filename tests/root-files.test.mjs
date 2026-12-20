import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { findUnexpectedRootFiles, formatUnexpectedRootFiles } from "../scripts/check-root-files.mjs";

const execFileP = promisify(execFile);

async function makeTempRepo() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "root-files-test-"));
  await execFileP("git", ["init"], { cwd: tmpDir });
  return tmpDir;
}

test("tracked allowlisted root files and arbitrary nested files pass", async () => {
  const repo = await makeTempRepo();
  try {
    await fs.writeFile(path.join(repo, "README.md"), "docs\n");
    await fs.mkdir(path.join(repo, "nested"));
    await fs.writeFile(path.join(repo, "nested", "new-config.json"), "{}\n");
    await execFileP("git", ["add", "README.md", "nested/new-config.json"], { cwd: repo });

    assert.deepEqual(await findUnexpectedRootFiles(repo), []);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test("an unexpected staged root-level file is reported with allowlist guidance", async () => {
  const repo = await makeTempRepo();
  try {
    await fs.writeFile(path.join(repo, "new-config.json"), "{}\n");
    await execFileP("git", ["add", "new-config.json"], { cwd: repo });

    const unexpected = await findUnexpectedRootFiles(repo);
    assert.deepEqual(unexpected, ["new-config.json"]);
    assert.equal(
      formatUnexpectedRootFiles(unexpected),
      [
        "Unexpected tracked root-level file(s):",
        "  new-config.json",
        "Add reviewed filenames to scripts/root-files-allowlist.mjs to allow them.",
      ].join("\n"),
    );
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
