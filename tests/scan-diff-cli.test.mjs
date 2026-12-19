import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ScanDiffValidationError,
  diffScans,
  formatDiffs,
  validateScanReport,
} from "../dist/scan-diff-cli.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_CLI = path.join(REPO_ROOT, "dist", "scan-diff-cli.js");

async function withFixtures(files, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "scan-diff-cli-test-"));
  try {
    const paths = {};
    for (const [name, content] of Object.entries(files)) {
      const filePath = path.join(dir, name);
      const serialized = typeof content === "string" ? content : JSON.stringify(content, null, 2);
      await writeFile(filePath, serialized, "utf8");
      paths[name] = filePath;
    }
    return await fn(paths);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runDistCli(args) {
  return spawnSync(process.execPath, [DIST_CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

function runNpmScript(args) {
  return spawnSync("npm", ["run", "--silent", "scan-diff", "--", ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
}

test("scan-diff CLI runs under ESM from dist on identical fixtures and exits 0", async () => {
  const report = {
    events: [
      { id: "evt-1", ledger: 100, payload: { amount: "1000", asset: "XLM" } },
    ],
  };

  await withFixtures({ "before.json": report, "after.json": report }, ({ "before.json": before, "after.json": after }) => {
    const res = runDistCli([before, after]);
    assert.equal(res.status, 0);
    assert.equal(res.stdout, "No differences.\n");
    assert.equal(res.stderr, "");
  });
});

test("scan-diff CLI runs under ESM from dist on differing fixtures and exits 1", async () => {
  const beforeReport = {
    events: [
      { id: "evt-1", ledger: 100, payload: { amount: "1000", status: "open" } },
      { id: "evt-2", ledger: 101, payload: { amount: "500" } },
    ],
  };
  const afterReport = {
    events: [
      { id: "evt-1", ledger: 100, payload: { amount: "1000", status: "resolved" } },
      { id: "evt-3", ledger: 102, payload: { amount: "250" } },
    ],
  };

  await withFixtures({ "before.json": beforeReport, "after.json": afterReport }, ({ "before.json": before, "after.json": after }) => {
    const res = runDistCli([before, after]);
    assert.equal(res.status, 1);
    assert.equal(res.stderr, "");
    const expected = formatDiffs(diffScans(beforeReport, afterReport));
    assert.equal(res.stdout, expected);
    assert.match(res.stdout, /\[CHANGED\] ledger=100 id=evt-1/);
    assert.match(res.stdout, /status: open -> resolved/);
    assert.match(res.stdout, /\[REMOVED\] ledger=101 id=evt-2/);
    assert.match(res.stdout, /\[ADDED\] ledger=102 id=evt-3/);
  });
});

test("npm run scan-diff executes the CLI on two fixtures", async () => {
  const beforeReport = {
    events: [{ id: "evt-1", ledger: 200, payload: { stake: "100" } }],
  };
  const afterReport = {
    events: [{ id: "evt-1", ledger: 200, payload: { stake: "200" } }],
  };

  await withFixtures({ "before.json": beforeReport, "after.json": afterReport }, ({ "before.json": before, "after.json": after }) => {
    const sameRes = runNpmScript([before, before]);
    assert.equal(sameRes.status, 0);
    assert.equal(sameRes.stdout, "No differences.\n");

    const diffRes = runNpmScript([before, after]);
    assert.equal(diffRes.status, 1);
    assert.match(diffRes.stdout, /\[CHANGED\] ledger=200 id=evt-1/);
    assert.match(diffRes.stdout, /stake: 100 -> 200/);
  });
});

test("scan-diff CLI exits 2 with usage on wrong argument count", () => {
  const res = runDistCli([]);
  assert.equal(res.status, 2);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /Usage: scan-diff <before\.json> <after\.json>/);
});

test("scan-diff CLI exits 2 on invalid JSON or invalid report shape", async () => {
  await withFixtures(
    {
      "valid.json": { events: [] },
      "bad.json": "{not-json",
      "array.json": [],
    },
    ({ "valid.json": valid, "bad.json": bad, "array.json": arr }) => {
      const badJsonRes = runDistCli([bad, valid]);
      assert.equal(badJsonRes.status, 2);
      assert.match(badJsonRes.stderr, /Invalid JSON/);

      const badShapeRes = runDistCli([valid, arr]);
      assert.equal(badShapeRes.status, 2);
      assert.match(badShapeRes.stderr, /expected an object/);
    },
  );
});

test("scan-diff reports duplicate event ids within one report instead of silently keeping the last", async () => {
  const dupBefore = {
    events: [
      { id: "evt-dup", ledger: 100, payload: { amount: "100" } },
      { id: "evt-dup", ledger: 101, payload: { amount: "200" } },
    ],
  };
  const validAfter = {
    events: [{ id: "evt-dup", ledger: 101, payload: { amount: "200" } }],
  };

  assert.throws(
    () => validateScanReport(dupBefore, "before"),
    (err) => {
      assert.ok(err instanceof ScanDiffValidationError);
      assert.match(err.message, /duplicate event id "evt-dup"/);
      assert.match(err.message, /first seen at events\[0\]/);
      return true;
    },
  );

  assert.throws(
    () => diffScans(dupBefore, validAfter),
    (err) => err instanceof ScanDiffValidationError && /duplicate event id "evt-dup"/.test(err.message),
  );

  // CLI exits 2 and reports the duplicate id cleanly on stderr.
  await withFixtures(
    { "dup.json": dupBefore, "valid.json": validAfter },
    ({ "dup.json": dupPath, "valid.json": validPath }) => {
      const res = runDistCli([dupPath, validPath]);
      assert.equal(res.status, 2);
      assert.equal(res.stdout, "");
      assert.match(res.stderr, /duplicate event id "evt-dup"/);
    },
  );
});

test("scan-diff rejects missing, non-numeric, negative, float, and unsafe ledgers instead of coercing to 0 or NaN", async () => {
  const invalidLedgers = [
    { label: "missing", event: { id: "evt-1", payload: {} } },
    { label: "null", event: { id: "evt-1", ledger: null, payload: {} } },
    { label: "string-alpha", event: { id: "evt-1", ledger: "abc", payload: {} } },
    { label: "string-digits", event: { id: "evt-1", ledger: "100", payload: {} } },
    { label: "boolean", event: { id: "evt-1", ledger: true, payload: {} } },
    { label: "negative", event: { id: "evt-1", ledger: -1, payload: {} } },
    { label: "float", event: { id: "evt-1", ledger: 100.5, payload: {} } },
    { label: "NaN", event: { id: "evt-1", ledger: Number.NaN, payload: {} } },
    { label: "Infinity", event: { id: "evt-1", ledger: Number.POSITIVE_INFINITY, payload: {} } },
    { label: "unsafe-int", event: { id: "evt-1", ledger: Number.MAX_SAFE_INTEGER + 1, payload: {} } },
  ];

  for (const { label, event } of invalidLedgers) {
    assert.throws(
      () => diffScans({ events: [event] }, { events: [] }),
      (err) => {
        assert.ok(err instanceof ScanDiffValidationError, `${label}: expected ScanDiffValidationError`);
        assert.match(err.message, /missing or invalid ledger/, `${label}: ${err.message}`);
        return true;
      },
    );
  }

  // Missing or empty event id is also rejected.
  assert.throws(
    () => diffScans({ events: [{ id: "   ", ledger: 100 }] }, { events: [] }),
    (err) => err instanceof ScanDiffValidationError && /missing or invalid event id/.test(err.message),
  );

  // CLI rejects bad ledger JSON with exit code 2.
  await withFixtures(
    {
      "bad-ledger.json": { events: [{ id: "evt-1", ledger: "not-a-number", payload: {} }] },
      "valid.json": { events: [] },
    },
    ({ "bad-ledger.json": badLedgerPath, "valid.json": validPath }) => {
      const res = runDistCli([badLedgerPath, validPath]);
      assert.equal(res.status, 2);
      assert.equal(res.stdout, "");
      assert.match(res.stderr, /missing or invalid ledger/);
    },
  );
});
