import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  compactArchive,
  createEventArchive,
  readArchive,
  validateLedgerRange,
} from "../dist/stellar/archive.js";
import { compactScanJsonl, formatScanJsonl } from "../dist/stellar/scan-jsonl.js";
import { withTempDataDir } from "./helpers/temp-data.mjs";

function makeEvent(id, ledger) {
  return {
    source: "market",
    ledger,
    txHash: `0xdeadbeef${id}`,
    eventId: `event-${id}`,
    txIndex: 1,
    operationIndex: 1,
    topicName: "claim_created",
    contractId: "C1234567890",
    blockTime: 1700000000 + ledger,
    payload: {
      name: "claim_created",
      claimId: id,
      creator: "GABCD",
      stake: BigInt(id * 1000),
      question: `Question ${id}`,
      deadline: 1700001000,
      feeBps: 100,
    },
  };
}

async function buildArchive(archiveDir, ledgers) {
  const archive = createEventArchive({ dir: archiveDir });
  for (let i = 0; i < ledgers.length; i += 1) {
    await archive.append([makeEvent(i + 1, ledgers[i])]);
  }
  await archive.close();
}

async function drainArchive(archiveDir) {
  const events = [];
  for await (const event of readArchive(archiveDir)) {
    events.push(event);
  }
  return events;
}

async function snapshotDir(dir) {
  const entries = (await readdir(dir)).sort();
  const snapshot = {};
  for (const entry of entries) {
    snapshot[entry] = await readFile(path.join(dir, entry), "utf8");
  }
  return snapshot;
}

const INVALID_BOUNDARY_CASES = [
  {
    label: "ledger 0 lower bound with ledger 0 upper bound",
    range: { firstLedger: 0, lastLedger: 0 },
    expectedMessage: "firstLedger must be >= 1, got 0",
  },
  {
    label: "ledger 0 lower bound with positive upper bound",
    range: { firstLedger: 0, lastLedger: 100 },
    expectedMessage: "firstLedger must be >= 1, got 0",
  },
  {
    label: "negative lower bound",
    range: { firstLedger: -1, lastLedger: 100 },
    expectedMessage: "firstLedger must be >= 1, got -1",
  },
  {
    label: "inverted bounds (200 > 100)",
    range: { firstLedger: 200, lastLedger: 100 },
    expectedMessage: "firstLedger (200) must be <= lastLedger (100)",
  },
  {
    label: "inverted bounds at ledger 1 (1 > 0)",
    range: { firstLedger: 1, lastLedger: 0 },
    expectedMessage: "firstLedger (1) must be <= lastLedger (0)",
  },
  {
    label: "unsafe integer above MAX_SAFE_INTEGER on lastLedger",
    range: { firstLedger: 1, lastLedger: Number.MAX_SAFE_INTEGER + 1 },
    expectedMessage: "firstLedger and lastLedger must be integers",
  },
  {
    label: "unsafe integer above MAX_SAFE_INTEGER on both bounds",
    range: {
      firstLedger: Number.MAX_SAFE_INTEGER + 1,
      lastLedger: Number.MAX_SAFE_INTEGER + 2,
    },
    expectedMessage: "firstLedger and lastLedger must be integers",
  },
  {
    label: "unsafe integer below MIN_SAFE_INTEGER on firstLedger",
    range: { firstLedger: Number.MIN_SAFE_INTEGER - 1, lastLedger: 10 },
    expectedMessage: "firstLedger and lastLedger must be integers",
  },
  {
    label: "non-integer fractional bound",
    range: { firstLedger: 1.5, lastLedger: 10 },
    expectedMessage: "firstLedger and lastLedger must be integers",
  },
  {
    label: "NaN bound",
    range: { firstLedger: 1, lastLedger: Number.NaN },
    expectedMessage: "firstLedger and lastLedger must be integers",
  },
  {
    label: "Infinity bound",
    range: { firstLedger: 1, lastLedger: Number.POSITIVE_INFINITY },
    expectedMessage: "firstLedger and lastLedger must be integers",
  },
];

test("validateLedgerRange accepts equal bounds and safe integer boundaries", () => {
  assert.doesNotThrow(() => validateLedgerRange({ firstLedger: 1, lastLedger: 1 }));
  assert.doesNotThrow(() => validateLedgerRange({ firstLedger: 100, lastLedger: 100 }));
  assert.doesNotThrow(() =>
    validateLedgerRange({
      firstLedger: Number.MAX_SAFE_INTEGER,
      lastLedger: Number.MAX_SAFE_INTEGER,
    }),
  );
  assert.doesNotThrow(() =>
    validateLedgerRange({
      firstLedger: 1,
      lastLedger: Number.MAX_SAFE_INTEGER,
    }),
  );
});

test("validateLedgerRange rejects ledger 0, inverted bounds, and unsafe integers with exact RangeError messages", () => {
  for (const { label, range, expectedMessage } of INVALID_BOUNDARY_CASES) {
    assert.throws(
      () => validateLedgerRange(range),
      (err) => {
        assert.ok(err instanceof RangeError, `${label}: expected RangeError`);
        assert.equal(err.message, expectedMessage, `${label}: unexpected RangeError message`);
        return true;
      },
    );
  }
});

test("compactArchive surfaces the exact same RangeError messages as validateLedgerRange without modifying source", async () => {
  await withTempDataDir(async (tmp) => {
    const archiveDir = tmp.file("archive");
    await buildArchive(archiveDir, [1, 100, 200]);
    const before = await snapshotDir(archiveDir);

    for (const { label, range } of INVALID_BOUNDARY_CASES) {
      let expectedMessage;
      try {
        validateLedgerRange(range);
      } catch (err) {
        assert.ok(err instanceof RangeError);
        expectedMessage = err.message;
      }
      assert.ok(expectedMessage, `${label}: validateLedgerRange must throw`);

      await assert.rejects(compactArchive(archiveDir, range), (err) => {
        assert.ok(err instanceof RangeError, `${label}: compactArchive must throw RangeError`);
        assert.equal(
          err.message,
          expectedMessage,
          `${label}: compactArchive RangeError message must match validateLedgerRange`,
        );
        return true;
      });
    }

    assert.deepEqual(await snapshotDir(archiveDir), before);
  });
});

test("compactScanJsonl surfaces the exact same RangeError messages as validateLedgerRange", () => {
  const input = formatScanJsonl([makeEvent(1, 1), makeEvent(2, 100)]);

  for (const { label, range } of INVALID_BOUNDARY_CASES) {
    let expectedMessage;
    try {
      validateLedgerRange(range);
    } catch (err) {
      assert.ok(err instanceof RangeError);
      expectedMessage = err.message;
    }
    assert.ok(expectedMessage, `${label}: validateLedgerRange must throw`);

    assert.throws(
      () => compactScanJsonl(input, range),
      (err) => {
        assert.ok(err instanceof RangeError, `${label}: compactScanJsonl must throw RangeError`);
        assert.equal(
          err.message,
          expectedMessage,
          `${label}: compactScanJsonl RangeError message must match validateLedgerRange`,
        );
        return true;
      },
    );
  }
});

test("compactArchive accepts equal bounds at ledger 1 and MAX_SAFE_INTEGER boundaries", async () => {
  await withTempDataDir(async (tmp) => {
    const archiveDir = tmp.file("archive-min");
    await buildArchive(archiveDir, [1, 2, 3]);

    const result = await compactArchive(archiveDir, { firstLedger: 1, lastLedger: 1 });
    assert.equal(result.retained, 1);
    assert.equal(result.dropped, 2);
    assert.deepEqual(
      (await drainArchive(archiveDir)).map((event) => event.ledger),
      [1],
    );
  });

  await withTempDataDir(async (tmp) => {
    const archiveDir = tmp.file("archive-max");
    await buildArchive(archiveDir, [1, Number.MAX_SAFE_INTEGER]);

    const result = await compactArchive(archiveDir, {
      firstLedger: Number.MAX_SAFE_INTEGER,
      lastLedger: Number.MAX_SAFE_INTEGER,
    });
    assert.equal(result.retained, 1);
    assert.equal(result.dropped, 1);
    assert.deepEqual(
      (await drainArchive(archiveDir)).map((event) => event.ledger),
      [Number.MAX_SAFE_INTEGER],
    );
  });
});
