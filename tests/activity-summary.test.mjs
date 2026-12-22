import test from "node:test";
import assert from "node:assert";
import { assertStrictMarkdownV2 } from "./helpers/markdown-v2-checker.mjs";
import {
  buildActivitySummary,
  activitySummaryMessage,
} from "../dist/notifications/activity-summary.js";

test("buildActivitySummary counts events within the window", () => {
  const events = [
    { type: "claim_created", at: 1000, stake: 100n },
    { type: "claim_challenged", at: 2000, stake: 50n },
    { type: "claim_resolved", at: 3000, stake: 20n },
    { type: "squad_deposit", at: 4000, amount: 500n },
    { type: "squad_withdrawal", at: 5000, amount: 200n },
  ];

  const summary = buildActivitySummary(events, { from: 1000, to: 5000 });

  assert.strictEqual(summary.claimsCreated, 1);
  assert.strictEqual(summary.claimsChallenged, 1);
  assert.strictEqual(summary.claimsResolved, 1);
  assert.strictEqual(summary.squadDeposits, 1);
  assert.strictEqual(summary.squadWithdrawals, 1);
  assert.strictEqual(summary.other, 0);
  assert.strictEqual(summary.totalStake, 170n);
  assert.strictEqual(summary.totalDepositVolume, 500n);
});

test("buildActivitySummary ignores events outside the window", () => {
  const events = [
    { type: "claim_created", at: 999, stake: 1000n },
    { type: "claim_created", at: 1000, stake: 10n },
    { type: "claim_created", at: 5000, stake: 20n },
    { type: "claim_created", at: 5001, stake: 3000n },
  ];

  const summary = buildActivitySummary(events, { from: 1000, to: 5000 });

  assert.strictEqual(summary.claimsCreated, 2);
  assert.strictEqual(summary.totalStake, 30n);
});

test("buildActivitySummary counts unknown and admin events as other", () => {
  const events = [
    { type: "admin_pause", at: 1000 },
    { type: "unknown_event", at: 2000 },
    { type: "claim_created", at: 3000, stake: 5n },
  ];

  const summary = buildActivitySummary(events, { from: 1000, to: 3000 });

  assert.strictEqual(summary.other, 2);
  assert.strictEqual(summary.claimsCreated, 1);
});

test("activitySummaryMessage renders counts and volumes", () => {
  const summary = buildActivitySummary(
    [
      { type: "claim_created", at: 1000, stake: 100n },
      { type: "squad_deposit", at: 2000, amount: 500n },
    ],
    { from: 1000, to: 2000 },
  );

  const message = activitySummaryMessage(summary);

  assert.match(message, /Claims created: 1/);
  assert.match(message, /Squad deposits: 1/);
  assert.match(message, /Total stake:/);
  assert.match(message, /Total deposit volume:/);
});

test("activity summary keeps its header and every list marker MarkdownV2-safe", () => {
  const summary = buildActivitySummary([
    { type: "claim_created", at: 1000, stake: 10_000_001n },
    { type: "claim_challenged", at: 1200, stake: 20_000_000n },
    { type: "claim_resolved", at: 1500 },
    { type: "squad_deposit", at: 1600, amount: 25_000_000n },
    { type: "squad_withdrawal", at: 1800 },
    { type: "unknown_event", at: 2000 },
    { type: "claim_created", at: 2001, stake: 999_000_000n },
  ], { from: 1000, to: 2000 });
  const message = activitySummaryMessage(summary);
  assertStrictMarkdownV2(message, "populated activity summary");
  const [header, window, ...rows] = message.split("\n");
  assert.strictEqual(header, "*Activity summary*", "single bold entity, no literal quotes");
  assert.strictEqual(window, "Window: 1000 — 2000");
  assert.strictEqual(rows.length, 8);
  for (const row of rows) assert.ok(row.startsWith("\\- "), `Unescaped list marker: ${row}`);
  // Decode only the literal escapes used by these rows: digits and punctuation
  // should remain readable after Telegram consumes MarkdownV2 escapes.
  assert.deepStrictEqual(rows.map((row) => row.replace(/\\([-\.])/g, "$1")), [
    "- Claims created: 1",
    "- Claims challenged: 1",
    "- Claims resolved: 1",
    "- Squad deposits: 1",
    "- Squad withdrawals: 1",
    "- Other events: 1",
    "- Total stake: 3.0000001",
    "- Total deposit volume: 2.5000000",
  ]);
});

test("empty activity window preserves zero counters and escapes negative bounds", () => {
  const message = activitySummaryMessage(buildActivitySummary([], { from: -1, to: 0 }));
  assertStrictMarkdownV2(message, "empty activity summary");
  assert.deepStrictEqual(message.split("\n"), [
    "*Activity summary*",
    "Window: \\-1 — 0",
    "\\- Claims created: 0",
    "\\- Claims challenged: 0",
    "\\- Claims resolved: 0",
    "\\- Squad deposits: 0",
    "\\- Squad withdrawals: 0",
    "\\- Other events: 0",
    "\\- Total stake: 0\\.0000000",
    "\\- Total deposit volume: 0\\.0000000",
  ]);
});
