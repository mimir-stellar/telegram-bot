import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { writeCursorBackup } from "../dist/cursor-backup.js";

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function withTempDir(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mimir-poller-backup-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("writes a complete cursor backup and leaves no temporary file", async () => {
  await withTempDir(async (directory) => {
    const backupFile = path.join(directory, "cursor.json.bak");
    const previous = '{"version":1,"updatedAt":"previous"}\n';
    const current = '{"version":1,"updatedAt":"current"}\n';

    await writeCursorBackup(backupFile, previous);
    await writeCursorBackup(backupFile, current);

    assert.equal(await readFile(backupFile, "utf8"), current);
    assert.deepEqual(
      (await readdir(directory)).filter((entry) => entry.includes(".tmp-")),
      [],
    );
  });
});

test("keeps .bak at least one generation behind the committed primary", async () => {
  await withTempDir(async (directory) => {
    const cursorFile = path.join(directory, "cursor.json");
    const backupFile = `${cursorFile}.bak`;
    const firstPrimary = '{"version":1,"updatedAt":"first"}\n';
    const secondPrimary = '{"version":1,"updatedAt":"second"}\n';

    await writeCursorBackup(cursorFile, firstPrimary);
    const previous = await readFile(cursorFile, "utf8");
    await writeCursorBackup(backupFile, previous);
    await writeCursorBackup(cursorFile, secondPrimary);

    assert.equal(await readFile(cursorFile, "utf8"), secondPrimary);
    assert.equal(await readFile(backupFile, "utf8"), firstPrimary);
  });
});

test("does not replace an existing backup when the atomic rename cannot complete", async () => {
  await withTempDir(async (directory) => {
    const backupFile = path.join(directory, "cursor.json.bak");
    await mkdir(backupFile);

    await assert.rejects(writeCursorBackup(backupFile, "new generation"));
    assert.equal(await exists(backupFile), true);
    assert.deepEqual(
      (await readdir(directory)).filter((entry) => entry.includes(".tmp-")),
      [],
    );
  });
});
