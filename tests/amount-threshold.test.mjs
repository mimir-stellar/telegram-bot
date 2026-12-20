import assert from "node:assert/strict";
import test from "node:test";

import {
  InvalidThresholdError,
  compileAmountThresholdFilters,
  meetsThreshold,
  normalizeUsdcThreshold,
  parseUsdcThreshold,
} from "../dist/notifications/amount-threshold.js";
import { EVENT_PAYLOAD_SCHEMAS } from "../dist/notifications/filter-expr.js";

test("parseUsdcThreshold: parses whole integer USDC amounts (positive)", () => {
  assert.equal(parseUsdcThreshold("0"), 0n);
  assert.equal(parseUsdcThreshold("1"), 10_000_000n);
  assert.equal(parseUsdcThreshold("10"), 100_000_000n);
  assert.equal(parseUsdcThreshold("100"), 1_000_000_000n);
  assert.equal(parseUsdcThreshold("  25  "), 250_000_000n);
});

test("parseUsdcThreshold: parses fractional USDC amounts up to 7 decimals (positive)", () => {
  assert.equal(parseUsdcThreshold("0.5"), 5_000_000n);
  assert.equal(parseUsdcThreshold("0.05"), 500_000n);
  assert.equal(parseUsdcThreshold("0.0000001"), 1n);
  assert.equal(parseUsdcThreshold("1.0000001"), 10_000_001n);
  assert.equal(parseUsdcThreshold("123.4567890"), 1_234_567_890n);
  assert.equal(parseUsdcThreshold("0.1234567"), 1_234_567n);
});

test("parseUsdcThreshold: rejects negative amounts with InvalidThresholdError (negative)", () => {
  assert.throws(
    () => parseUsdcThreshold("-1"),
    (err) => err instanceof InvalidThresholdError && /negative/.test(err.message),
  );
  assert.throws(
    () => parseUsdcThreshold("-0.5"),
    (err) => err instanceof InvalidThresholdError && /negative/.test(err.message),
  );
  assert.throws(
    () => parseUsdcThreshold("  -10  "),
    (err) => err instanceof InvalidThresholdError && /negative/.test(err.message),
  );
});

test("parseUsdcThreshold: rejects malformed and non-decimal input (negative)", () => {
  const malformedInputs = [
    "",
    "   ",
    "abc",
    "12a3",
    "+5",
    "1.2.3",
    ".5",
    "5.",
    "1e6",
    "0x10",
    "NaN",
    "Infinity",
  ];

  for (const input of malformedInputs) {
    assert.throws(
      () => parseUsdcThreshold(input),
      (err) => err instanceof InvalidThresholdError,
      `Expected InvalidThresholdError for input: "${input}"`,
    );
  }
});

test("parseUsdcThreshold: rejects precision beyond 7 decimals (negative)", () => {
  assert.throws(
    () => parseUsdcThreshold("0.00000001"),
    (err) => err instanceof InvalidThresholdError && /precision/.test(err.message),
  );
  assert.throws(
    () => parseUsdcThreshold("1.12345678"),
    (err) => err instanceof InvalidThresholdError && /precision/.test(err.message),
  );
  assert.throws(
    () => parseUsdcThreshold("1.00000000"),
    (err) => err instanceof InvalidThresholdError && /precision/.test(err.message),
  );
});

test("normalizeUsdcThreshold & parseUsdcThreshold: treats canonical equivalent decimal strings identically", () => {
  const equivalentOnes = ["1", "01", "001", "1.0", "1.00", "1.0000000", " 01.00 "];
  for (const input of equivalentOnes) {
    assert.equal(normalizeUsdcThreshold(input), "1.0000000", `normalize failed for "${input}"`);
    assert.equal(parseUsdcThreshold(input), 10_000_000n, `parse failed for "${input}"`);
  }

  const equivalentZeros = ["0", "00", "0.0", "0.00", "0.0000000"];
  for (const input of equivalentZeros) {
    assert.equal(normalizeUsdcThreshold(input), "0.0000000", `normalize failed for "${input}"`);
    assert.equal(parseUsdcThreshold(input), 0n, `parse failed for "${input}"`);
  }

  const equivalentFractions = ["10.5", "010.5", "10.50", "10.5000000", " 010.500 "];
  for (const input of equivalentFractions) {
    assert.equal(normalizeUsdcThreshold(input), "10.5000000", `normalize failed for "${input}"`);
    assert.equal(parseUsdcThreshold(input), 105_000_000n, `parse failed for "${input}"`);
  }

  assert.throws(
    () => normalizeUsdcThreshold("1.00000000"),
    (err) => err instanceof InvalidThresholdError && /precision/.test(err.message),
  );
});

// Helper to construct a mock DecodedEvent
function mockEvent(source, payload) {
  return {
    source,
    contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    version: "v1",
    ledger: 1000,
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    at: 1700000000,
    eventId: "1000-1",
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload,
  };
}

test("meetsThreshold: 0 or unset means no filtering (boundary)", () => {
  const challengeEvent = mockEvent("market", {
    name: "claim_challenged",
    claimId: 1,
    challenger: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    stake: 5_000_000n, // 0.5 USDC
  });

  const depositEvent = mockEvent("squad", {
    name: "deposited",
    marketId: 1,
    side: 1,
    participant: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    amount: 1_000_000n, // 0.1 USDC
    shares: 1_000_000n,
  });

  // When thresholds object is undefined
  assert.equal(meetsThreshold(challengeEvent, undefined), true);
  assert.equal(meetsThreshold(depositEvent, undefined), true);

  // When thresholds are empty object / unset
  assert.equal(meetsThreshold(challengeEvent, {}), true);
  assert.equal(meetsThreshold(depositEvent, {}), true);

  // When thresholds are 0n
  assert.equal(
    meetsThreshold(challengeEvent, { marketChallenge: 0n, squadDeposit: 0n }),
    true,
  );
  assert.equal(
    meetsThreshold(depositEvent, { marketChallenge: 0n, squadDeposit: 0n }),
    true,
  );
});

test("meetsThreshold: filters market claim_challenged by stake (positive/boundary)", () => {
  const threshold = 10_000_000n; // 1 USDC
  const thresholds = { marketChallenge: threshold };

  const lowStakeEvent = mockEvent("market", {
    name: "claim_challenged",
    claimId: 1,
    challenger: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    stake: 9_999_999n,
  });

  const exactStakeEvent = mockEvent("market", {
    name: "claim_challenged",
    claimId: 1,
    challenger: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    stake: 10_000_000n,
  });

  const highStakeEvent = mockEvent("market", {
    name: "claim_challenged",
    claimId: 1,
    challenger: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    stake: 20_000_000n,
  });

  assert.equal(meetsThreshold(lowStakeEvent, thresholds), false);
  assert.equal(meetsThreshold(exactStakeEvent, thresholds), true);
  assert.equal(meetsThreshold(highStakeEvent, thresholds), true);
});

test("meetsThreshold: filters squad deposited by amount (positive/boundary)", () => {
  const threshold = 50_000_000n; // 5 USDC
  const thresholds = { squadDeposit: threshold };

  const lowDepositEvent = mockEvent("squad", {
    name: "deposited",
    marketId: 1,
    side: 1,
    participant: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    amount: 49_999_999n,
    shares: 49_999_999n,
  });

  const exactDepositEvent = mockEvent("squad", {
    name: "deposited",
    marketId: 1,
    side: 1,
    participant: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    amount: 50_000_000n,
    shares: 50_000_000n,
  });

  const highDepositEvent = mockEvent("squad", {
    name: "deposited",
    marketId: 1,
    side: 1,
    participant: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    amount: 100_000_000n,
    shares: 100_000_000n,
  });

  assert.equal(meetsThreshold(lowDepositEvent, thresholds), false);
  assert.equal(meetsThreshold(exactDepositEvent, thresholds), true);
  assert.equal(meetsThreshold(highDepositEvent, thresholds), true);
});

test("meetsThreshold: supports separate thresholds independently (positive)", () => {
  const thresholds = {
    marketChallenge: 10_000_000n, // 1 USDC
    squadDeposit: 50_000_000n,    // 5 USDC
  };

  const challengeEvent = mockEvent("market", {
    name: "claim_challenged",
    claimId: 1,
    challenger: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    stake: 15_000_000n, // meets 1 USDC
  });

  const depositEvent = mockEvent("squad", {
    name: "deposited",
    marketId: 1,
    side: 1,
    participant: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    amount: 20_000_000n, // fails 5 USDC
    shares: 20_000_000n,
  });

  assert.equal(meetsThreshold(challengeEvent, thresholds), true);
  assert.equal(meetsThreshold(depositEvent, thresholds), false);
});

test("meetsThreshold: other events always pass regardless of thresholds (boundary)", () => {
  const thresholds = {
    marketChallenge: 1_000_000_000n,
    squadDeposit: 1_000_000_000n,
  };

  const otherEvents = [
    mockEvent("market", {
      name: "claim_created",
      claimId: 1,
      creator: "G...",
      description: "test",
      deadline: 1700000000,
    }),
    mockEvent("market", {
      name: "claim_resolved",
      claimId: 1,
      side: 1,
    }),
    mockEvent("market", {
      name: "market_settled",
      marketId: 1,
      settledAt: 1700000000,
    }),
    mockEvent("squad", {
      name: "market_created",
      marketId: 1,
      name: "Squad A",
      metadata: "{}",
    }),
    mockEvent("squad", {
      name: "withdrawn",
      marketId: 1,
      participant: "G...",
      amount: 1n,
    }),
    mockEvent("squad", {
      name: "resolved",
      marketId: 1,
      winner: 1,
    }),
    mockEvent("market", {
      name: "unknown",
      eventName: "some_future_event",
    }),
  ];

  for (const event of otherEvents) {
    assert.equal(
      meetsThreshold(event, thresholds),
      true,
      `Event "${event.payload.name}" should always pass threshold`,
    );
  }
});

test("parseUsdcThreshold: errors include source ranges and stable machine-readable codes", () => {
  const neg = "  -10.5 ";
  assert.throws(
    () => parseUsdcThreshold(neg),
    (err) => {
      assert.ok(err instanceof InvalidThresholdError);
      assert.equal(err.code, "THRESHOLD_NEGATIVE");
      assert.deepEqual(err.range, { start: 2, end: 7 });
      assert.equal(neg.slice(err.range.start, err.range.end), "-10.5");
      return true;
    },
  );

  const prec = "1.12345678";
  assert.throws(
    () => parseUsdcThreshold(prec),
    (err) => {
      assert.ok(err instanceof InvalidThresholdError);
      assert.equal(err.code, "THRESHOLD_PRECISION_EXCEEDED");
      assert.deepEqual(err.range, { start: 9, end: 10 });
      assert.equal(prec.slice(err.range.start, err.range.end), "8");
      return true;
    },
  );

  assert.throws(
    () => parseUsdcThreshold("   "),
    (err) => {
      assert.ok(err instanceof InvalidThresholdError);
      assert.equal(err.code, "THRESHOLD_EMPTY");
      assert.deepEqual(err.range, { start: 0, end: 3 });
      return true;
    },
  );
});
// ----------------------------------------------------
// Amount Threshold Compilation Tests
// ----------------------------------------------------

test("compileAmountThresholdFilters: compiles thresholds to versioned and fingerprinted filter rules", () => {
  const thresholds = {
    marketChallenge: 100_000_000n, // 10 USDC
    squadDeposit: 55_000_000n,     // 5.5 USDC
  };

  const rules = compileAmountThresholdFilters(thresholds);
  assert.equal(rules.length, 2);

  const [marketRule, squadRule] = rules;

  assert.equal(marketRule.eventName, "claim_challenged");
  assert.equal(marketRule.schemaVersion, 1);
  assert.match(marketRule.digest, /^[a-f0-9]{64}$/);
  assert.equal(marketRule.rawExpression, "claim_challenged where stake >= 10 USDC");

  assert.equal(squadRule.eventName, "deposited");
  assert.equal(squadRule.schemaVersion, 1);
  assert.match(squadRule.digest, /^[a-f0-9]{64}$/);
  assert.equal(squadRule.rawExpression, "deposited where amount >= 5.5 USDC");

  // Evaluation parity with meetsThreshold
  const challengePass = mockEvent("market", {
    name: "claim_challenged",
    claimId: 1,
    challenger: "G...",
    stake: 100_000_000n,
  });
  const challengeFail = mockEvent("market", {
    name: "claim_challenged",
    claimId: 1,
    challenger: "G...",
    stake: 99_999_999n,
  });
  assert.equal(marketRule.evaluate(challengePass), true);
  assert.equal(marketRule.evaluate(challengeFail), false);

  const depositPass = mockEvent("squad", {
    name: "deposited",
    marketId: 1,
    side: 1,
    participant: "G...",
    amount: 55_000_000n,
  });
  const depositFail = mockEvent("squad", {
    name: "deposited",
    marketId: 1,
    side: 1,
    participant: "G...",
    amount: 54_999_999n,
  });
  assert.equal(squadRule.evaluate(depositPass), true);
  assert.equal(squadRule.evaluate(depositFail), false);

  // Fresh rules are not stale
  assert.equal(marketRule.isStale(), false);
  assert.equal(squadRule.isStale(), false);

  // Detects staleness when schema changes
  const modifiedSchemas = {
    ...EVENT_PAYLOAD_SCHEMAS,
    claim_challenged: {
      ...EVENT_PAYLOAD_SCHEMAS.claim_challenged,
      newProp: { type: "string" },
    },
  };
  assert.equal(marketRule.isStale(modifiedSchemas), true);
  // Unrelated squad rule is not stale
  assert.equal(squadRule.isStale(modifiedSchemas), false);
});

test("compileAmountThresholdFilters: empty or undefined thresholds return empty array", () => {
  assert.deepEqual(compileAmountThresholdFilters(undefined), []);
  assert.deepEqual(compileAmountThresholdFilters({}), []);
  assert.deepEqual(compileAmountThresholdFilters({ marketChallenge: 0n, squadDeposit: 0n }), []);
});
