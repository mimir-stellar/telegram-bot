import assert from "node:assert/strict";
import test from "node:test";

import {
  feeSummaryMessage,
  summarizeFees,
} from "../dist/notifications/fee-summary.js";

const CONTRACT_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1";
const CONTRACT_B = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2";
const RECIPIENT_A = "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAA";
const RECIPIENT_B = "GB7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVBBB";

test("feeSummaryMessage renders valid MarkdownV2 for an empty summary", () => {
  const summary = summarizeFees([]);
  const message = feeSummaryMessage(summary);

  assert.equal(message, "*Fee summary*\nNo fees in window\\.");
  assert.doesNotMatch(message, /\*\*/);
  assert.doesNotMatch(message, /(?<!\\)\./);
});

test("feeSummaryMessage renders valid MarkdownV2 when events sum to zero", () => {
  const summary = summarizeFees([
    { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT_A, amount: 0n },
  ]);
  const message = feeSummaryMessage(summary);

  assert.equal(message, "*Fee summary*\nNo fees in window\\.");
});

test("feeSummaryMessage pins MarkdownV2 bold markers, escaped bullets, and escaped amounts", () => {
  const summary = summarizeFees([
    {
      kind: "market",
      contractId: CONTRACT_A,
      recipient: RECIPIENT_A,
      amount: 50_000_000n, // 5.00 USDC
    },
    {
      kind: "squad",
      contractId: CONTRACT_B,
      recipient: RECIPIENT_B,
      amount: 75_000_000n, // 7.50 USDC
    },
  ]);

  const message = feeSummaryMessage(summary);

  const expected = [
    "*Fee summary*",
    "*Total:* 12\\.5000000",
    "*Events:* 2",
    "",
    "*By contract:*",
    "\\- CAAAA…AAA1: 5\\.0000000",
    "\\- CBBBB…BBB2: 7\\.5000000",
    "",
    "*By recipient:*",
    "\\- GA7QY…VAAA: 5\\.0000000",
    "\\- GB7QY…VBBB: 7\\.5000000",
  ].join("\n");

  assert.equal(message, expected);
  assert.doesNotMatch(message, /\*\*/);
  assert.doesNotMatch(message, /(?<!\\)\./);
  assert.doesNotMatch(message, /(?<!\\)-/);
});

test("feeSummaryMessage omits breakdown sections when contract and recipient are absent", () => {
  const summary = summarizeFees([
    { kind: "market", amount: 12_345_678n },
  ]);

  const message = feeSummaryMessage(summary);

  const expected = [
    "*Fee summary*",
    "*Total:* 1\\.2345678",
    "*Events:* 1",
  ].join("\n");

  assert.equal(message, expected);
});

test("feeSummaryMessage escapes MarkdownV2 reserved characters in identifiers", () => {
  const summary = summarizeFees([
    {
      kind: "market",
      contractId: "mkt_v1.0-beta",
      recipient: "user_1.test",
      amount: 10_000_000n,
    },
  ]);

  const message = feeSummaryMessage(summary);

  const expected = [
    "*Fee summary*",
    "*Total:* 1\\.0000000",
    "*Events:* 1",
    "",
    "*By contract:*",
    "\\- mkt\\_v…beta: 1\\.0000000",
    "",
    "*By recipient:*",
    "\\- user\\_1\\.test: 1\\.0000000",
  ].join("\n");

  assert.equal(message, expected);
  assert.doesNotMatch(message, /(?<!\\)[._-]/);
});
