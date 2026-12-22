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
} from "../dist/scan-diff-cli.js";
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
