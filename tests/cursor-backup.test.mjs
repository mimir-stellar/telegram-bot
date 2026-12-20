import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  backupCursor,
  CursorConflictError,
  inspectCursor,
  restoreCursor,
  runCursorCli,
} from "../dist/cursor-cli.js";

async function withTempDir(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mimir-cursor-backup-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}



test("backup preserves a validated cursor and refuses overwrite by default", async () => {
  await withTempDir(async (directory) => {
    const cursorFile = path.join(directory, "cursor.json");
    const backupFile = path.join(directory, "backup.json");
    const raw = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      targets: { market: { cursor: "opaque-cursor", lastEventLedger: 42 } },
    }, null, 2)}\n`;
    await writeFile(cursorFile, raw);

    await backupCursor({ cursorFile, backupFile });
    assert.equal(await readFile(backupFile, "utf8"), raw);
    await assert.rejects(backupCursor({ cursorFile, backupFile }), /already exists/);
  });
});

test("backup writes through a temp file and renames, leaving no temp artifacts", async () => {
  await withTempDir(async (directory) => {
    const cursorFile = path.join(directory, "cursor.json");
    const backupFile = path.join(directory, "backup.json");
    const raw = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      targets: { market: { cursor: "opaque-cursor", lastEventLedger: 42 } },
    }, null, 2)}\n`;
    await writeFile(cursorFile, raw);

    await backupCursor({ cursorFile, backupFile });
    assert.equal(await readFile(backupFile, "utf8"), raw);

    const entries = await readdir(directory);
    const tempArtifacts = entries.filter((name) => name !== "cursor.json" && name !== "backup.json");
    assert.deepEqual(tempArtifacts, []);
  });
});

test("backup leaves no truncated destination when rename fails", async () => {
  await withTempDir(async (directory) => {
    const cursorFile = path.join(directory, "cursor.json");
    const backupFile = path.join(directory, "backup.json");
    const raw = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      targets: { market: { cursor: "opaque-cursor", lastEventLedger: 42 } },
    }, null, 2)}\n`;
    await writeFile(cursorFile, raw);

    await assert.rejects(
      backupCursor({
        cursorFile,
        backupFile,
        onBeforeRename: async () => {
          throw new Error("simulated crash before rename");
        },
      }),
      /simulated crash before rename/,
    );

    assert.equal(await exists(backupFile), false);
    const entries = await readdir(directory);
    const tempArtifacts = entries.filter((name) => name !== "cursor.json");
    assert.deepEqual(tempArtifacts, []);
  });
});

test("malformed cursor backup is rejected without creating a destination", async () => {
  await withTempDir(async (directory) => {
    const cursorFile = path.join(directory, "cursor.json");
    const backupFile = path.join(directory, "backup.json");
    await writeFile(cursorFile, "{not json");

    await assert.rejects(backupCursor({ cursorFile, backupFile }), /malformed|unsupported/);
    assert.equal(await exists(backupFile), false);
  });
});

test("restore requires force and atomically writes a compatible cursor under lock", async () => {
  await withTempDir(async (directory) => {
    const cursorFile = path.join(directory, "cursor.json");
    const backupFile = path.join(directory, "backup.json");
    const lockFile = path.join(directory, "poller.lock");
    const original = JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      targets: { market: { cursor: "restored-cursor", lastEventLedger: 42 } },
    });
    await writeFile(backupFile, original);
    await writeFile(cursorFile, "existing cursor");

    await assert.rejects(
      restoreCursor({ cursorFile, backupFile, lockFile }),
      /pass --force/,
    );
    assert.equal(await readFile(cursorFile, "utf8"), "existing cursor");

    await restoreCursor({ cursorFile, backupFile, lockFile, force: true });
    const restored = JSON.parse(await readFile(cursorFile, "utf8"));
    assert.equal(restored.version, 1);
    assert.equal(restored.targets.market.cursor, "restored-cursor");
    assert.equal(restored.targets.market.lastEventLedger, 42);
    assert.equal(await exists(lockFile), false);
  });
});

test("restore normalizes supported legacy cursor files to version 1", async () => {
  await withTempDir(async (directory) => {
    const cursorFile = path.join(directory, "cursor.json");
    const backupFile = path.join(directory, "legacy.json");
    const lockFile = path.join(directory, "poller.lock");
    await writeFile(backupFile, JSON.stringify({ market: "legacy-cursor" }));

    await restoreCursor({ cursorFile, backupFile, lockFile });
    const restored = JSON.parse(await readFile(cursorFile, "utf8"));
    assert.equal(restored.version, 1);
    assert.equal(restored.targets.market.cursor, "legacy-cursor");
    assert.equal(restored.targets.market.lastEventLedger, null);
  });
});

test("rejects backup and restore when symbolic-link aliases resolve to the same file", async (t) => {
  await withTempDir(async (directory) => {
    const realDir = path.join(directory, "real");
    const linkDir = path.join(directory, "alias");
    await mkdir(realDir);
    try {
      await symlink(realDir, linkDir);
    } catch (err) {
      if (err.code === "EPERM") {
        t.skip("symlink creation requires admin / developer privileges on Windows");
        return;
      }
      throw err;
    }

    const cursorFile = path.join(realDir, "cursor.json");
    const lockFile = path.join(realDir, "poller.lock");
    const raw = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      targets: { market: { cursor: "live-cursor", lastEventLedger: 99 } },
    }, null, 2)}\n`;
    await writeFile(cursorFile, raw);

    // 1. Direct file symlink alias
    const fileAlias = path.join(directory, "cursor-link.json");
    await symlink(cursorFile, fileAlias);
    await assert.rejects(
      restoreCursor({ cursorFile, backupFile: fileAlias, lockFile, force: true }),
      /must be different/,
    );
    await assert.rejects(
      backupCursor({ cursorFile, backupFile: fileAlias, force: true }),
      /must be different/,
    );
    // Live cursor must remain untouched and lock must not be left behind
    assert.equal(await readFile(cursorFile, "utf8"), raw);
    assert.equal(await exists(lockFile), false);

    // 2. Directory symlink alias (differently spelled path to same file)
    const dirAliasCursor = path.join(linkDir, "cursor.json");
    await assert.rejects(
      restoreCursor({ cursorFile, backupFile: dirAliasCursor, lockFile, force: true }),
      /must be different/,
    );
    assert.equal(await readFile(cursorFile, "utf8"), raw);

    // 3. Directory symlink alias when destination file does not exist yet
    const newInReal = path.join(realDir, "new-backup.json");
    const newInLink = path.join(linkDir, "new-backup.json");
    await writeFile(newInReal, raw);
    await assert.rejects(
      restoreCursor({ cursorFile: newInLink, backupFile: newInReal, lockFile, force: true }),
      /must be different/,
    );
  });
});
test("restore validates backup schema and target ownership before overwriting live cursor", async () => {
  await withTempDir(async (directory) => {
    const cursorFile = path.join(directory, "cursor.json");
    const backupFile = path.join(directory, "backup.json");
    const lockFile = path.join(directory, "poller.lock");

    const liveContent = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      network: "testnet",
      targets: {
        market: {
          cursor: "live-market-cursor",
          lastEventLedger: 100,
          contractId: "CDV6JXIJCALSXQELCS6YUEWJWG5DFXQK5PJ5I7MWI6KVMQJBC5DLPKZI",
        },
      },
    }, null, 2)}\n`;
    await writeFile(cursorFile, liveContent);

    // 1. Empty targets in backup must be rejected
    await writeFile(backupFile, JSON.stringify({ version: 1, updatedAt: "2026-09-29T00:00:00.000Z", targets: {} }));
    await assert.rejects(
      restoreCursor({ cursorFile, backupFile, lockFile, force: true }),
      /no targets/,
    );
    assert.equal(await readFile(cursorFile, "utf8"), liveContent);

    // 2. Unrelated target key in backup must be rejected even with --force
    await writeFile(backupFile, JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      targets: { squad: { cursor: "other-cursor", lastEventLedger: 50 } },
    }));
    await assert.rejects(
      restoreCursor({ cursorFile, backupFile, lockFile, force: true }),
      /does not match live cursor targets/,
    );
    assert.equal(await readFile(cursorFile, "utf8"), liveContent);

    // 3. Mismatched contractId ownership must be rejected
    await writeFile(backupFile, JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      targets: {
        market: {
          cursor: "foreign-cursor",
          lastEventLedger: 50,
          contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        },
      },
    }));
    await assert.rejects(
      restoreCursor({ cursorFile, backupFile, lockFile, force: true }),
      /contractId/,
    );
    assert.equal(await readFile(cursorFile, "utf8"), liveContent);

    // 4. Mismatched network ownership must be rejected
    await writeFile(backupFile, JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      network: "public",
      targets: { market: { cursor: "mainnet-cursor", lastEventLedger: 50 } },
    }));
    await assert.rejects(
      restoreCursor({ cursorFile, backupFile, lockFile, force: true }),
      /network/,
    );
    assert.equal(await readFile(cursorFile, "utf8"), liveContent);

    // 5. Matching ownership succeeds
    await writeFile(backupFile, JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      network: "testnet",
      targets: {
        market: {
          cursor: "valid-backup-cursor",
          lastEventLedger: 95,
          contractId: "CDV6JXIJCALSXQELCS6YUEWJWG5DFXQK5PJ5I7MWI6KVMQJBC5DLPKZI",
        },
      },
    }));
    await restoreCursor({ cursorFile, backupFile, lockFile, force: true });
    const restored = JSON.parse(await readFile(cursorFile, "utf8"));
    assert.equal(restored.targets.market.cursor, "valid-backup-cursor");
  });
});
test("restore refuses write with conflict when live cursor changed since inspection", async () => {
  await withTempDir(async (directory) => {
    const cursorFile = path.join(directory, "cursor.json");
    const backupFile = path.join(directory, "backup.json");
    const lockFile = path.join(directory, "poller.lock");
    const liveV1 = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      targets: { market: { cursor: "live-v1", lastEventLedger: 10 } },
    }, null, 2)}\n`;
    const liveV2 = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:01:00.000Z",
      targets: { market: { cursor: "live-v2", lastEventLedger: 11 } },
    }, null, 2)}\n`;
    const backupRaw = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-28T00:00:00.000Z",
      targets: { market: { cursor: "backup-cursor", lastEventLedger: 5 } },
    }, null, 2)}\n`;

    await writeFile(cursorFile, liveV1);
    await writeFile(backupFile, backupRaw);

    const inspected = await inspectCursor({ cursorFile });
    assert.equal(inspected.exists, true);
    assert.ok(inspected.digest);

    // Simulate another writer advancing the live cursor after inspection.
    await writeFile(cursorFile, liveV2);

    await assert.rejects(
      restoreCursor({
        cursorFile,
        backupFile,
        lockFile,
        force: true,
        expectedLiveDigest: inspected.digest,
      }),
      (err) => err instanceof CursorConflictError && err.target === "live",
    );

    // Live cursor must be preserved.
    assert.equal(await readFile(cursorFile, "utf8"), liveV2);
    assert.equal(await exists(lockFile), false);
  });
});

test("restore refuses write with conflict when source file changed since inspection", async () => {
  await withTempDir(async (directory) => {
    const cursorFile = path.join(directory, "cursor.json");
    const backupFile = path.join(directory, "backup.json");
    const lockFile = path.join(directory, "poller.lock");
    const liveRaw = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      targets: { market: { cursor: "live-cursor", lastEventLedger: 20 } },
    }, null, 2)}\n`;
    const backupV1 = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-28T00:00:00.000Z",
      targets: { market: { cursor: "backup-v1", lastEventLedger: 5 } },
    }, null, 2)}\n`;
    const backupV2 = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-28T00:05:00.000Z",
      targets: { market: { cursor: "backup-v2", lastEventLedger: 6 } },
    }, null, 2)}\n`;

    await writeFile(cursorFile, liveRaw);
    await writeFile(backupFile, backupV1);

    await assert.rejects(
      restoreCursor({
        cursorFile,
        backupFile,
        lockFile,
        force: true,
        onBeforeWrite: async () => {
          await writeFile(backupFile, backupV2);
        },
      }),
      (err) => err instanceof CursorConflictError && err.target === "source",
    );

    // Live cursor must remain untouched.
    assert.equal(await readFile(cursorFile, "utf8"), liveRaw);
  });
});

test("cursor CLI inspect and restore --if-match report conflict in JSON and preserve live cursor", async () => {
  await withTempDir(async (directory) => {
    const cursorFile = path.join(directory, "cursor.json");
    const backupFile = path.join(directory, "backup.json");
    const liveRaw = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-29T00:00:00.000Z",
      targets: { market: { cursor: "live-cursor", lastEventLedger: 20 } },
    }, null, 2)}\n`;
    const backupRaw = `${JSON.stringify({
      version: 1,
      updatedAt: "2026-09-28T00:00:00.000Z",
      targets: { market: { cursor: "backup-cursor", lastEventLedger: 5 } },
    }, null, 2)}\n`;

    await writeFile(cursorFile, liveRaw);
    await writeFile(backupFile, backupRaw);

    const outLines = [];
    const errLines = [];
    const inspectRes = await runCursorCli({
      argv: ["inspect", "--file", cursorFile, "--json"],
      stdout: (line) => outLines.push(line),
      stderr: (line) => errLines.push(line),
    });
    assert.equal(inspectRes.exitCode, 0);
    const inspected = JSON.parse(outLines.join("\n"));
    assert.equal(inspected.exists, true);
    assert.equal(inspected.targets, 1);

    const conflictOut = [];
    const conflictErr = [];
    const conflictRes = await runCursorCli({
      argv: [
        "restore",
        "--file",
        cursorFile,
        "--from",
        backupFile,
        "--if-match",
        "0".repeat(64),
        "--force",
        "--json",
      ],
      stdout: (line) => conflictOut.push(line),
      stderr: (line) => conflictErr.push(line),
    });
    assert.equal(conflictRes.exitCode, 1);
    const conflictPayload = JSON.parse(conflictOut.join("\n"));
    assert.equal(conflictPayload.status, "conflict");
    assert.equal(conflictPayload.target, "live");
    assert.equal(await readFile(cursorFile, "utf8"), liveRaw);

    // Matching --if-match succeeds.
    const okOut = [];
    const okRes = await runCursorCli({
      argv: [
        "restore",
        "--file",
        cursorFile,
        "--from",
        backupFile,
        "--if-match",
        inspected.digest,
        "--force",
        "--json",
      ],
      stdout: (line) => okOut.push(line),
      stderr: (line) => conflictErr.push(line),
    });
    assert.equal(okRes.exitCode, 0);
    const okPayload = JSON.parse(okOut.join("\n"));
    assert.equal(okPayload.status, "restored");
    const restored = JSON.parse(await readFile(cursorFile, "utf8"));
    assert.equal(restored.targets.market.cursor, "backup-cursor");
  });
});