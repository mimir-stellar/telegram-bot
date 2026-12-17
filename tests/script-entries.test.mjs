import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  checkScripts,
  entryExists,
  extractEntryPaths,
} from "../scripts/check-script-entries.mjs";

function tempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "script-entries-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, entry) {
  const file = path.join(root, entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
}

test("extractEntryPaths picks only src/, scripts/ and dist/ paths", () => {
  const paths = extractEntryPaths(
    'node --import ./scripts/tsx-dist-loader.mjs --test tests/*.test.mjs && tsx watch "./src/index.ts" --file dist/cursor-cli.js',
  );
  assert.deepEqual(paths, [
    "scripts/tsx-dist-loader.mjs",
    "src/index.ts",
    "dist/cursor-cli.js",
  ]);
});

test("checkScripts passes when all referenced entries exist", (t) => {
  const root = tempRoot(t);
  write(root, "src/index.ts");
  write(root, "scripts/helper.mjs");
  const scripts = {
    dev: "tsx watch src/index.ts",
    check: "node ./scripts/helper.mjs --flag value",
  };
  assert.deepEqual(checkScripts(scripts, root), []);
});

test("checkScripts reports a missing src entry", (t) => {
  const root = tempRoot(t);
  write(root, "src/index.ts");
  const missing = checkScripts({ decode: "tsx src/decode-cli.ts" }, root);
  assert.deepEqual(missing, [
    { script: "decode", entry: "src/decode-cli.ts" },
  ]);
});

test("checkScripts reports a missing scripts entry", (t) => {
  const root = tempRoot(t);
  const missing = checkScripts({ scan: "node scripts/missing.mjs" }, root);
  assert.deepEqual(missing, [
    { script: "scan", entry: "scripts/missing.mjs" },
  ]);
});

test("dist entries pass with the built file or its src TypeScript source", (t) => {
  const root = tempRoot(t);
  assert.equal(entryExists(root, "dist/cursor-cli.js"), false);
  write(root, "src/cursor-cli.ts");
  assert.equal(entryExists(root, "dist/cursor-cli.js"), true);
  assert.deepEqual(checkScripts({ cursor: "node dist/cursor-cli.js" }, root), []);

  write(root, "dist/other.js");
  assert.equal(entryExists(root, "dist/other.js"), true);
  assert.equal(entryExists(root, "dist/missing.js"), false);
});

test("repository package.json scripts have no missing entries", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.deepEqual(checkScripts(pkg.scripts, root), []);
});
