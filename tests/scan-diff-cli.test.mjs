import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  SCAN_DIFF_SCHEMA_VERSION,
  diffScans,
  formatDiffs,
  formatDiffsJson,
  streamDiffJsonlStreams,
} from "../dist/scan-diff-cli.js";
import { eventKey } from "../dist/dedup.js";
import {
  ScanDiffMemoryLimitError,
  ScanDiffRecordError,
} from "../dist/stellar/jsonl-stream.js";
import { validate } from "./helpers/json-schema-lite.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_CLI = path.join(REPO_ROOT, "dist", "scan-diff-cli.js");
const scanDiffSchema = JSON.parse(
  readFileSync(new URL("../docs/schemas/scan-diff.schema.json", import.meta.url), "utf8"),
);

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

function runDistCli(args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [DIST_CLI, ...args], {
    cwd,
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

const JSON_BEFORE = {
  events: [
    { id: "evt-1", ledger: 100, payload: { stake: "9007199254740993", memo: null, old: "gone" } },
    { id: "evt-2", ledger: 101, payload: { amount: "500" } },
  ],
};
const JSON_AFTER = {
  events: [
    { id: "evt-1", ledger: 100, payload: { stake: "9007199254740995", memo: null, fresh: null } },
    { id: "evt-3", ledger: 102, payload: { amount: "250" } },
  ],
};

test("scan-diff --json prints the versioned document and exits 1 on differences", async () => {
  await withFixtures({ "before.json": JSON_BEFORE, "after.json": JSON_AFTER }, ({ "before.json": before }) => {
    const res = runDistCli(["before.json", "after.json", "--json"], path.dirname(before));
    assert.equal(res.status, 1);
    assert.equal(res.stderr, "");
    assert.ok(res.stdout.endsWith("}\n"));
    assert.deepEqual(JSON.parse(res.stdout), {
      schemaVersion: 1,
      before: "before.json",
      after: "after.json",
      diffs: [
        {
          id: "evt-1",
          ledger: 100,
          status: "changed",
          fields: [
            { field: "fresh", after: null },
            { field: "old", before: "gone" },
            { field: "stake", before: "9007199254740993", after: "9007199254740995" },
          ],
        },
        { id: "evt-2", ledger: 101, status: "removed" },
        { id: "evt-3", ledger: 102, status: "added" },
      ],
    });
  });
});

test("scan-diff --json reports an empty diffs array and exits 0 on identical reports", async () => {
  await withFixtures({ "before.json": JSON_BEFORE }, ({ "before.json": before }) => {
    const res = runDistCli([before, before, "--json"]);
    assert.equal(res.status, 0);
    assert.equal(res.stderr, "");
    assert.equal(res.stdout, formatDiffsJson([], { before, after: before }));
    assert.deepEqual(JSON.parse(res.stdout), {
      schemaVersion: SCAN_DIFF_SCHEMA_VERSION,
      before,
      after: before,
      diffs: [],
    });
  });
});

test("scan-diff accepts --json before, between and after the paths", async () => {
  await withFixtures({ "before.json": JSON_BEFORE, "after.json": JSON_AFTER }, ({ "before.json": before, "after.json": after }) => {
    const outputs = [
      ["--json", before, after],
      [before, "--json", after],
      [before, after, "--json"],
      ["--json", before, after, "--json"],
    ].map((args) => runDistCli(args));
    for (const res of outputs) {
      assert.equal(res.status, 1);
      assert.equal(res.stderr, "");
      assert.equal(res.stdout, outputs[0].stdout);
    }
    assert.equal(
      outputs[0].stdout,
      formatDiffsJson(diffScans(JSON_BEFORE, JSON_AFTER), { before, after }),
    );
  });
});

test("formatDiffsJson writes real bigints, including nested ones, as decimal strings", () => {
  const out = formatDiffsJson(
    [
      {
        id: "evt-9",
        ledger: 7,
        status: "changed",
        fields: [
          { field: "stake", before: 9007199254740993n, after: 9007199254740995n },
          { field: "pool", before: { totals: [1n, 2n] }, after: { totals: [3n, -18446744073709551616n] } },
        ],
      },
    ],
    { before: "a.json", after: "b.json" },
  );
  assert.equal(out, JSON.stringify(JSON.parse(out), null, 2) + "\n");
  assert.deepEqual(JSON.parse(out).diffs[0].fields, [
    { field: "stake", before: "9007199254740993", after: "9007199254740995" },
    { field: "pool", before: { totals: ["1", "2"] }, after: { totals: ["3", "-18446744073709551616"] } },
  ]);
});

test("scan-diff --json omits the side where a field is absent and keeps a real null", async () => {
  await withFixtures({ "before.json": JSON_BEFORE, "after.json": JSON_AFTER }, ({ "before.json": before, "after.json": after }) => {
    const res = runDistCli([before, after, "--json"]);
    const fields = JSON.parse(res.stdout).diffs[0].fields;
    const fresh = fields.find((f) => f.field === "fresh");
    const old = fields.find((f) => f.field === "old");
    assert.equal(Object.hasOwn(fresh, "before"), false);
    assert.equal(Object.hasOwn(fresh, "after"), true);
    assert.equal(fresh.after, null);
    assert.equal(Object.hasOwn(old, "after"), false);
    assert.equal(old.before, "gone");
  });
});

test("scan-diff exits 2 with usage on an unknown option or --json with one path", async () => {
  await withFixtures({ "before.json": JSON_BEFORE }, ({ "before.json": before }) => {
    for (const args of [[before, before, "--yaml"], ["-x", before, before], [before, "--json"]]) {
      const res = runDistCli(args);
      assert.equal(res.status, 2, args.join(" "));
      assert.equal(res.stdout, "");
      assert.equal(res.stderr, "Usage: scan-diff <before.json> <after.json> [--json]\n");
    }
  });
});

test("scan-diff --json reports invalid JSON as text on stderr and exits 2", async () => {
  await withFixtures({ "valid.json": { events: [] }, "bad.json": "{not-json" }, ({ "valid.json": valid, "bad.json": bad }) => {
    const res = runDistCli([bad, valid, "--json"]);
    assert.equal(res.status, 2);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /^Invalid JSON in /);
  });
});

test("scan-diff --json output conforms to docs/schemas/scan-diff.schema.json", async () => {
  await withFixtures({ "before.json": JSON_BEFORE, "after.json": JSON_AFTER }, ({ "before.json": before, "after.json": after }) => {
    for (const args of [[before, after, "--json"], [before, before, "--json"]]) {
      const doc = JSON.parse(runDistCli(args).stdout);
      assert.deepEqual(validate(scanDiffSchema, doc), []);
    }
    assert.notDeepEqual(
      validate(scanDiffSchema, { schemaVersion: 1, before: "a", after: "b", diffs: [{ id: "x", ledger: 1, status: "moved" }] }),
      [],
    );
  });
});

test("npm run scan-diff -- a.json b.json --json prints JSON", async () => {
  await withFixtures({ "before.json": JSON_BEFORE, "after.json": JSON_AFTER }, ({ "before.json": before, "after.json": after }) => {
    const res = runNpmScript([before, after, "--json"]);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, formatDiffsJson(diffScans(JSON_BEFORE, JSON_AFTER), { before, after }));
  });
});

async function* chunksOf(text, chunkSize = 32) {
  const buf = Buffer.from(text, "utf8");
  for (let i = 0; i < buf.length; i += chunkSize) {
    yield buf.subarray(i, i + chunkSize);
  }
}

test("scan-diff streams JSONL archives keyed by canonical eventKey (eventId + v2 composite) with --json", async () => {
  const compositeBefore = {
    type: "event",
    source: "market",
    contractId: "CMARKET",
    version: "v1",
    ledger: 102,
    txHash: "tx-composite",
    transactionIndex: 0,
    operationIndex: 1,
    topic: ["market", "settled"],
    eventType: "market_settled",
    payload: { totalPaid: "100" },
  };
  const compositeAfter = {
    ...compositeBefore,
    payload: { totalPaid: "125" },
  };
  const expectedCompositeKey = eventKey(compositeBefore);
  assert.ok(expectedCompositeKey?.startsWith("v2:102:tx-composite:"));

  const beforeJsonl = [
    JSON.stringify({ type: "schema", format: "mimir-scan-jsonl", schemaVersion: 1 }),
    JSON.stringify({
      type: "event",
      source: "market",
      contractId: "CMARKET",
      version: "v1",
      ledger: 100,
      eventId: "000100-00001",
      txHash: "tx-1",
      eventType: "market_created",
      payload: { title: "A" },
    }),
    JSON.stringify({
      type: "event",
      source: "market",
      contractId: "CMARKET",
      version: "v1",
      ledger: 101,
      eventId: "000101-00001",
      txHash: "tx-2",
      eventType: "bet_placed",
      payload: { amount: "50" },
    }),
    JSON.stringify(compositeBefore),
    JSON.stringify({ type: "summary", eventCount: 3, histogram: {} }),
  ].join("\n") + "\n";

  const afterJsonl = [
    JSON.stringify({ type: "schema", format: "mimir-scan-jsonl", schemaVersion: 1 }),
    JSON.stringify({
      type: "event",
      source: "market",
      contractId: "CMARKET",
      version: "v1",
      ledger: 100,
      eventId: "000100-00001",
      txHash: "tx-1",
      eventType: "market_created",
      payload: { title: "A" },
    }),
    JSON.stringify(compositeAfter),
    JSON.stringify({
      type: "event",
      source: "squad",
      contractId: "CSQUAD",
      version: "v1",
      ledger: 103,
      eventId: "000103-00001",
      txHash: "tx-4",
      eventType: "claim_opened",
      payload: { stake: "25" },
    }),
    JSON.stringify({ type: "summary", eventCount: 3, histogram: {} }),
  ].join("\n") + "\n";

  await withFixtures(
    { "before.jsonl": beforeJsonl, "after.jsonl": afterJsonl },
    ({ "before.jsonl": before, "after.jsonl": after }) => {
      const sameRes = runDistCli([before, before, "--json"]);
      assert.equal(sameRes.status, 0);
      const sameParsed = JSON.parse(sameRes.stdout);
      assert.deepEqual(validate(scanDiffSchema, sameParsed), []);
      assert.equal(sameParsed.schemaVersion, SCAN_DIFF_SCHEMA_VERSION);
      assert.equal(sameParsed.mode, "jsonl");
      assert.equal(sameParsed.diffs.length, 0);
      assert.equal(sameParsed.summary.unchanged, 3);

      const diffRes = runDistCli([before, after, "--json"]);
      assert.equal(diffRes.status, 1);
      assert.equal(diffRes.stderr, "");
      const parsed = JSON.parse(diffRes.stdout);
      assert.deepEqual(validate(scanDiffSchema, parsed), []);
      assert.equal(parsed.schemaVersion, SCAN_DIFF_SCHEMA_VERSION);
      assert.equal(parsed.mode, "jsonl");
      assert.deepEqual(parsed.summary, {
        beforeEvents: 3,
        afterEvents: 3,
        added: 1,
        removed: 1,
        changed: 1,
        unchanged: 1,
        peakBufferedEvents: 2,
      });
      assert.deepEqual(parsed.diffs, [
        { id: "000101-00001", ledger: 101, status: "removed" },
        {
          id: expectedCompositeKey,
          ledger: 102,
          status: "changed",
          fields: [{ field: "totalPaid", before: "100", after: "125" }],
        },
        { id: "000103-00001", ledger: 103, status: "added" },
      ]);
    },
  );
});

test("streamDiffJsonlStreams processes 200 monotonic ledgers with tiny bounded memory cap", async () => {
  const beforeLines = [];
  const afterLines = [];
  for (let ledger = 1; ledger <= 200; ledger += 1) {
    for (let i = 0; i < 2; i += 1) {
      const ev = {
        type: "event",
        ledger,
        eventId: `${ledger}-${i}`,
        payload: { v: ledger * 10 + i },
      };
      beforeLines.push(JSON.stringify(ev));
      afterLines.push(
        JSON.stringify(
          ledger === 150 && i === 1 ? { ...ev, payload: { v: 999999 } } : ev,
        ),
      );
    }
  }

  const result = await streamDiffJsonlStreams(
    chunksOf(`${beforeLines.join("\n")}\n`, 128),
    chunksOf(`${afterLines.join("\n")}\n`, 128),
    { maxBufferedEvents: 10 },
  );

  assert.equal(result.summary.beforeEvents, 400);
  assert.equal(result.summary.afterEvents, 400);
  assert.equal(result.summary.changed, 1);
  assert.equal(result.summary.unchanged, 399);
  assert.ok(
    result.summary.peakBufferedEvents <= 4,
    `expected bounded peak <= 4, got ${result.summary.peakBufferedEvents}`,
  );
  assert.equal(result.diffs[0].id, "150-1");
});

test("scan-diff JSONL rejects buffer overflow, oversized lines, missing identity, and unsupported schema with exit 2", async () => {
  // 1. Memory cap overflow on a single ledger exceeding maxBufferedEvents
  const denseLines = Array.from({ length: 6 }, (_, i) =>
    JSON.stringify({ type: "event", ledger: 50, eventId: `dense-${i}`, payload: { i } }),
  ).join("\n") + "\n";

  await assert.rejects(
    () =>
      streamDiffJsonlStreams(chunksOf(denseLines), chunksOf(denseLines), {
        maxBufferedEvents: 4,
      }),
    ScanDiffMemoryLimitError,
  );

  // 2. Missing canonical identity (no id/eventId and no txHash+topic)
  const noId = `${JSON.stringify({ type: "event", ledger: 10, payload: { x: 1 } })}\n`;
  await assert.rejects(
    () => streamDiffJsonlStreams(chunksOf(noId), chunksOf("")),
    ScanDiffRecordError,
  );

  // 3. CLI exit code 2 for memory overflow, oversized line, and unsupported schema version
  const badSchema = `${JSON.stringify({ type: "schema", format: "mimir-scan-jsonl", schemaVersion: 99 })}\n`;
  await withFixtures(
    { "dense.jsonl": denseLines, "schema99.jsonl": badSchema, "empty.jsonl": "" },
    ({ "dense.jsonl": dense, "schema99.jsonl": s99, "empty.jsonl": empty }) => {
      const memRes = runDistCli([dense, dense, "--max-buffered-events", "4"]);
      assert.equal(memRes.status, 2);
      assert.match(memRes.stderr, /max buffered events/);

      const lineRes = runDistCli([dense, dense, "--max-line-bytes", "20"]);
      assert.equal(lineRes.status, 2);
      assert.match(lineRes.stderr, /exceeds max line size/);

      const schemaRes = runDistCli([s99, empty]);
      assert.equal(schemaRes.status, 2);
      assert.match(schemaRes.stderr, /Unsupported|schema/i);
    },
  );
});

test("diffScans rejects duplicate event ids within one report instead of keeping the last", () => {
  const duplicateBefore = {
    events: [
      { id: "evt-1", ledger: 100, payload: { value: "first" } },
      { id: "evt-1", ledger: 100, payload: { value: "last" } },
    ],
  };
  assert.throws(
    () => diffScans(duplicateBefore, { events: [] }),
    /Duplicate event id "evt-1" in before report at index 1/,
  );

  const duplicateAfter = {
    events: [
      { eventId: "evt-2", ledger: 101, payload: { value: "first" } },
      { eventId: "evt-2", ledger: 101, payload: { value: "last" } },
    ],
  };
  assert.throws(
    () => diffScans({ events: [] }, duplicateAfter),
    /Duplicate event id "evt-2" in after report at index 1/,
  );

  // The same id on both sides is the normal comparison case, not a duplicate.
  assert.deepEqual(
    diffScans(
      { events: [{ id: "evt-1", ledger: 100, payload: { value: "same" } }] },
      { events: [{ id: "evt-1", ledger: 100, payload: { value: "same" } }] },
    ),
    [],
  );
});

test("diffScans rejects missing or non-numeric ledgers instead of using 0 or NaN", () => {
  const invalidLedgers = [undefined, null, "100", "abc", Number.NaN, Infinity, -1, 1.5];
  for (const ledger of invalidLedgers) {
    const report = {
      events: [{ id: "evt-1", ...(ledger !== undefined ? { ledger } : {}) }],
    };
    assert.throws(
      () => diffScans(report, { events: [] }),
      /Invalid ledger for event "evt-1" in before report at index 0/,
      `before ledger=${String(ledger)}`,
    );
    assert.throws(
      () => diffScans({ events: [] }, report),
      /Invalid ledger for event "evt-1" in after report at index 0/,
      `after ledger=${String(ledger)}`,
    );
  }

  // Ledger 0 is a valid numeric boundary value and must not be replaced or reordered as NaN.
  assert.deepEqual(
    diffScans({ events: [{ id: "evt-0", ledger: 0 }] }, { events: [] }),
    [{ id: "evt-0", ledger: 0, status: "removed" }],
  );
});

test("diffScans rejects events without a usable event id", () => {
  assert.throws(
    () => diffScans({ events: [{ ledger: 100 }] }, { events: [] }),
    /Missing or invalid event id in before report at index 0/,
  );
});

test("scan-diff CLI exits 2 and reports duplicate event ids and invalid ledgers on stderr", async () => {
  const valid = { events: [{ id: "evt-1", ledger: 100 }] };
  await withFixtures(
    {
      "valid.json": valid,
      "duplicates.json": {
        events: [
          { id: "evt-1", ledger: 100 },
          { id: "evt-1", ledger: 101 },
        ],
      },
      "missing-ledger.json": { events: [{ id: "evt-1" }] },
      "string-ledger.json": { events: [{ id: "evt-1", ledger: "abc" }] },
    },
    ({ "valid.json": ok, "duplicates.json": dup, "missing-ledger.json": missing, "string-ledger.json": bad }) => {
      for (const args of [
        [dup, ok],
        [ok, dup],
        [missing, ok],
        [ok, bad],
      ]) {
        const res = runDistCli([...args, "--json"]);
        assert.equal(res.status, 2);
        assert.equal(res.stdout, "");
      }

      const dupRes = runDistCli([dup, ok]);
      assert.equal(dupRes.status, 2);
      assert.match(dupRes.stderr, /Duplicate event id "evt-1" in before report/);

      const ledgerRes = runDistCli([ok, bad]);
      assert.equal(ledgerRes.status, 2);
      assert.match(ledgerRes.stderr, /Invalid ledger for event "evt-1" in after report/);
    },
  );
});

test("scan-diff JSONL rejects duplicate event ids within one capture", async () => {
  const duplicateLines = [
    JSON.stringify({ type: "event", ledger: 100, eventId: "dup-1", payload: { v: 1 } }),
    JSON.stringify({ type: "event", ledger: 100, eventId: "dup-1", payload: { v: 2 } }),
  ].join("\n") + "\n";

  await assert.rejects(
    () => streamDiffJsonlStreams(chunksOf(duplicateLines), chunksOf("")),
    (err) => err instanceof ScanDiffRecordError && /duplicate event id "dup-1"/.test(err.message),
  );

  await withFixtures({ "duplicate.jsonl": duplicateLines, "empty.jsonl": "" }, ({ "duplicate.jsonl": dup, "empty.jsonl": empty }) => {
    const res = runDistCli([dup, empty]);
    assert.equal(res.status, 2);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /duplicate event id "dup-1"/);
  });
});
