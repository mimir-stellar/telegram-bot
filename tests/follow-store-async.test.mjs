/**
 * Focused coverage for issue #1297: follow-store writes use fs/promises,
 * serialize per path, preserve atomic temp+rename semantics, and clean up on
 * failure without corrupting the previous file.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createFollowStore } from "../dist/subscriptions/store.js";

async function withTempDir(fn) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "follow-async-test-"));
  try {
    return await fn(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

test("follow waits for async writeFile/rename instead of blocking the caller", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "follows.json");
    let releaseWrite;
    const writeGate = new Promise((resolve) => {
      releaseWrite = resolve;
    });
    let markWriteStarted;
    const writeStarted = new Promise((resolve) => {
      markWriteStarted = resolve;
    });
    const store = createFollowStore({
      filePath,
      fs: {
        writeFile: async (p, data, enc) => {
          markWriteStarted();
          await writeGate;
          await fs.promises.writeFile(p, data, enc);
        },
      },
    });

    let settled = false;
    const pending = store.follow("chat:1", "market:abc").then((added) => {
      settled = true;
      return added;
    });

    await Promise.race([
      writeStarted,
      new Promise((_, reject) => setTimeout(() => reject(new Error("write did not start")), 1000)),
    ]);
    assert.equal(settled, false, "follow must not settle before the write completes");
    await assert.rejects(fs.promises.readFile(filePath, "utf8"));

    releaseWrite();
    assert.equal(await pending, true);
    assert.deepEqual(await store.list("chat:1"), ["market:abc"]);
  });
});

test("concurrent updates serialize per path and preserve every update", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "follows.json");
    let activeWrites = 0;
    let maxActiveWrites = 0;
    const operations = [];
    let delay = 15;
    const store = createFollowStore({
      filePath,
      fs: {
        writeFile: async (p, data, enc) => {
          activeWrites += 1;
          maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
          operations.push("write-start");
          const wait = delay;
          delay = Math.max(1, delay - 4);
          await new Promise((resolve) => setTimeout(resolve, wait));
          await fs.promises.writeFile(p, data, enc);
          operations.push("write-end");
          activeWrites -= 1;
        },
        rename: async (from, to) => {
          operations.push("rename");
          await fs.promises.rename(from, to);
        },
      },
    });

    const results = await Promise.all([
      store.follow("chat:1", "market:a"),
      store.follow("chat:1", "market:b"),
      store.follow("chat:2", "market:c"),
      store.follow("chat:1", "market:a"),
    ]);

    assert.deepEqual(results, [true, true, true, false]);
    assert.equal(maxActiveWrites, 1, "writes for the same path must not overlap");
    assert.deepEqual(operations, [
      "write-start", "write-end", "rename",
      "write-start", "write-end", "rename",
      "write-start", "write-end", "rename",
    ]);
    assert.deepEqual(await store.list("chat:1"), ["market:a", "market:b"]);
    assert.deepEqual(await store.list("chat:2"), ["market:c"]);
    assert.deepEqual(await fs.promises.readdir(dir), ["follows.json"]);
  });
});

test("separate store instances on the same path are serialized", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "follows.json");
    const a = createFollowStore({ filePath });
    const b = createFollowStore({ filePath });
    await Promise.all([
      a.follow("chat:1", "market:a"),
      b.follow("chat:2", "market:b"),
    ]);
    assert.deepEqual(await a.list("chat:1"), ["market:a"]);
    assert.deepEqual(await b.list("chat:2"), ["market:b"]);
  });
});

test("rename failure keeps the previous file intact and leaves no temp file", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "follows.json");
    const seed = createFollowStore({ filePath });
    await seed.follow("chat:1", "market:old");
    const previous = await fs.promises.readFile(filePath, "utf8");

    const failing = createFollowStore({
      filePath,
      fs: {
        rename: async () => {
          throw new Error("EROFS: simulated rename failure");
        },
      },
    });

    await assert.rejects(
      () => failing.follow("chat:1", "market:new"),
      /simulated rename failure/,
    );
    assert.equal(await fs.promises.readFile(filePath, "utf8"), previous);
    assert.deepEqual(await fs.promises.readdir(dir), ["follows.json"]);
    assert.deepEqual(await seed.list("chat:1"), ["market:old"]);
  });
});

test("partial write failure keeps the previous file intact and cleans the temp file", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "follows.json");
    const seed = createFollowStore({ filePath });
    await seed.follow("chat:1", "market:old");
    const previous = await fs.promises.readFile(filePath, "utf8");

    const failing = createFollowStore({
      filePath,
      fs: {
        writeFile: async (p, data, enc) => {
          const half = String(data).slice(0, Math.max(1, Math.floor(String(data).length / 2)));
          await fs.promises.writeFile(p, half, enc);
          throw new Error("ENOSPC: simulated partial write");
        },
      },
    });

    await assert.rejects(
      () => failing.follow("chat:1", "market:new"),
      /simulated partial write/,
    );
    assert.equal(await fs.promises.readFile(filePath, "utf8"), previous);
    assert.deepEqual(await fs.promises.readdir(dir), ["follows.json"]);
  });
});

test("later updates still succeed after a failed write", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "follows.json");
    let failNextRename = true;
    const store = createFollowStore({
      filePath,
      fs: {
        rename: async (from, to) => {
          if (failNextRename) {
            failNextRename = false;
            throw new Error("EIO: transient rename failure");
          }
          await fs.promises.rename(from, to);
        },
      },
    });

    await assert.rejects(() => store.follow("chat:1", "market:a"), /transient rename failure/);
    assert.equal(await store.follow("chat:1", "market:b"), true);
    assert.deepEqual(await store.list("chat:1"), ["market:b"]);
  });
});
