import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { summarizeFees, feeSummaryMessage } from "../dist/notifications/fee-summary.js";

const CONTRACT_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const CONTRACT_B = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const RECIPIENT_A = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const RECIPIENT_B = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

describe("summarizeFees", () => {
  it("sums valid bigint, safe integer, and base-10 integer string amounts", () => {
    const summary = summarizeFees([
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: 10_000_000n },
      { kind: "squad", contractId: CONTRACT_A, recipient: RECIPIENT_B, amount: 5_000_000 },
      { kind: "market", contractId: CONTRACT_B, recipient: RECIPIENT_A, amount: " 2500000 " },
      {
        kind: "squad",
        payload: {
          name: "fees_claimed",
          recipient: RECIPIENT_B,
          amount: 1_000_000n,
        },
      },
    ]);

    assert.equal(summary.total, 18_500_000n);
    assert.equal(summary.count, 4);
    assert.equal(summary.skippedMalformed, 0);
    assert.deepEqual(summary.byContract, [
      { contractId: CONTRACT_A, total: 15_000_000n },
      { contractId: CONTRACT_B, total: 2_500_000n },
    ]);
    assert.deepEqual(summary.byRecipient, [
      { recipient: RECIPIENT_A, total: 12_500_000n },
      { recipient: RECIPIENT_B, total: 6_000_000n },
    ]);
  });

  it("rejects decimal strings instead of truncating them and reports skippedMalformed", () => {
    const summary = summarizeFees([
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: 10_000_000n },
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: "12.75" },
      { kind: "squad", contractId: CONTRACT_B, recipient: RECIPIENT_B, amount: "0.99" },
      { kind: "market", contractId: CONTRACT_B, recipient: RECIPIENT_B, amount: "1e7" },
    ]);

    assert.equal(summary.total, 10_000_000n);
    assert.equal(summary.count, 1);
    assert.equal(summary.skippedMalformed, 3);
    assert.deepEqual(summary.byContract, [{ contractId: CONTRACT_A, total: 10_000_000n }]);
    assert.deepEqual(summary.byRecipient, [{ recipient: RECIPIENT_A, total: 10_000_000n }]);
  });

  it("rejects fractional, unsafe, and non-finite numbers instead of truncating them", () => {
    const summary = summarizeFees([
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: Number.MAX_SAFE_INTEGER },
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: 12.75 },
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: Number.MAX_SAFE_INTEGER + 1 },
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: 1e21 },
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: Number.NaN },
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: Number.POSITIVE_INFINITY },
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: Number.NEGATIVE_INFINITY },
    ]);

    assert.equal(summary.total, BigInt(Number.MAX_SAFE_INTEGER));
    assert.equal(summary.count, 1);
    assert.equal(summary.skippedMalformed, 6);
  });

  it("rejects empty, non-numeric, hex strings, and nullish amounts on FeeEvent", () => {
    const summary = summarizeFees([
      { kind: "market", contractId: CONTRACT_A, amount: "" },
      { kind: "market", contractId: CONTRACT_A, amount: "   " },
      { kind: "market", contractId: CONTRACT_A, amount: "abc" },
      { kind: "market", contractId: CONTRACT_A, amount: "0x10" },
      { kind: "market", contractId: CONTRACT_A, amount: undefined },
      { kind: "market", contractId: CONTRACT_A, amount: null },
    ]);

    assert.equal(summary.total, 0n);
    assert.equal(summary.count, 0);
    assert.equal(summary.skippedMalformed, 6);
    assert.deepEqual(summary.byContract, []);
    assert.deepEqual(summary.byRecipient, []);
  });

  it("rejects malformed amounts inside payload inputs", () => {
    const summary = summarizeFees([
      {
        kind: "squad",
        payload: {
          name: "fees_claimed",
          recipient: RECIPIENT_A,
          amount: "99.5",
        },
      },
      {
        kind: "squad",
        payload: {
          name: "fees_claimed",
          recipient: RECIPIENT_B,
          amount: 20_000_000n,
        },
      },
    ]);

    assert.equal(summary.total, 20_000_000n);
    assert.equal(summary.count, 1);
    assert.equal(summary.skippedMalformed, 1);
    assert.deepEqual(summary.byRecipient, [{ recipient: RECIPIENT_B, total: 20_000_000n }]);
  });
});

describe("feeSummaryMessage", () => {
  it("omits skipped malformed line when skippedMalformed is 0", () => {
    const summary = summarizeFees([
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: 10_000_000n },
    ]);
    const msg = feeSummaryMessage(summary);

    assert.match(msg, /\*Fee summary\*/);
    assert.match(msg, /\*Total:\* 1\\\.0000000/);
    assert.match(msg, /\*Events:\* 1/);
    assert.doesNotMatch(msg, /Skipped malformed amounts/);
  });

  it("reports skipped malformed amounts separately from the summed total", () => {
    const summary = summarizeFees([
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: 10_000_000n },
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: "12.75" },
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: Number.MAX_SAFE_INTEGER + 1 },
    ]);
    const msg = feeSummaryMessage(summary);

    assert.match(msg, /\*Total:\* 1\\\.0000000/);
    assert.match(msg, /\*Events:\* 1/);
    assert.match(msg, /\*Skipped malformed amounts:\* 2/);
  });

  it("reports skipped malformed amounts even when no valid fees remain in window", () => {
    const summary = summarizeFees([
      { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: "12.75" },
    ]);
    const msg = feeSummaryMessage(summary);

    assert.match(msg, /No fees in window\\\./);
    assert.match(msg, /\*Skipped malformed amounts:\* 1/);
  });
});
