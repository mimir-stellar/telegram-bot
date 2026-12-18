/**
 * Tests for digest-grouping.ts and the grouped mode of formatDigest.
 *
 * Coverage:
 *   - groupDigestEvents: key derivation, First-Seen Order, intra-group sort,
 *     count invariant, empty input
 *   - formatDigest: flat (no options) regression guard, grouped headers,
 *     singleton rendering, { grouped: false } equality, empty → null
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDigestPeriod,
  formatCompletenessLabel,
  groupDigestEvents,
  partitionDigestEvents,
  DigestDeferralBuffer,
  normalizeDigestCompleteness,
  pruneExpiredDigestEntries,
} from "../dist/notifications/digest-grouping.js";
import { formatDigest } from "../dist/notifications/format.js";

// ---------------------------------------------------------------------------
// Minimal DecodedEvent factory
// ---------------------------------------------------------------------------

let nextId = 1;

/**
 * Build the smallest DecodedEvent that satisfies the grouper and formatDigest.
 *
 * `source` must be "market" | "squad".
 * `payload` is merged on top of a default `{ name: "unknown", eventName: "test" }`.
 * `ledger` defaults to 1000 + an auto-incrementing offset so events are
 * distinguishable without explicit ledger values.
 */
function makeEvent(overrides = {}) {
  const id = nextId++;
  return {
    source: "market",
    contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB",
    version: "v1",
    ledger: 1000 + id,
    txHash: "",
    at: 0,
    eventId: `evt-${id}`,
    eventType: "contract",
    transactionIndex: id,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload: { name: "unknown", eventName: "test_event" },
    ...overrides,
  };
}

/** Market event with a claimId. */
function marketEvent(claimId, ledger, extra = {}) {
  return makeEvent({
    source: "market",
    ledger,
    payload: { name: "claim_created", claimId, category: "test", creator: "GBMGZ3D6JXIJCALSXQELCS6YUEWJWG5DFXQK5PJ5I7MWI6KVMQJBC5DLPKZI" },
    ...extra,
  });
}

/** Squad event with a marketId. */
function squadEvent(marketId, ledger, extra = {}) {
  return makeEvent({
    source: "squad",
    ledger,
    payload: { name: "market_created", marketId, question: "Q?", captain: "GBMGZ3D6JXIJCALSXQELCS6YUEWJWG5DFXQK5PJ5I7MWI6KVMQJBC5DLPKZI", feeBps: 100, deadline: 1000000 },
    ...extra,
  });
}

/** Admin / unknown event — ungroupable. */
function unknownEvent(ledger) {
  return makeEvent({ source: "market", ledger, payload: { name: "unknown", eventName: "oracle_changed" } });
}

// ---------------------------------------------------------------------------
// groupDigestEvents
// ---------------------------------------------------------------------------

test("groupDigestEvents: empty input returns empty array", () => {
  assert.deepEqual(groupDigestEvents([]), []);
});

test("groupDigestEvents: single market event produces key market:<claimId>", () => {
  const e = marketEvent(1, 1000);
  const groups = groupDigestEvents([e]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].key, "market:1");
  assert.equal(groups[0].events.length, 1);
  assert.equal(groups[0].events[0].eventId, e.eventId);
});

test("groupDigestEvents: single squad event produces key squad:<marketId>", () => {
  const e = squadEvent(7, 1001);
  const groups = groupDigestEvents([e]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].key, "squad:7");
  assert.equal(groups[0].events.length, 1);
});

test("groupDigestEvents: ungroupable event produces key starting with ungroupable:", () => {
  const e = unknownEvent(1002);
  const groups = groupDigestEvents([e]);
  assert.equal(groups.length, 1);
  assert.ok(groups[0].key.startsWith("ungroupable:"), `key was "${groups[0].key}"`);
  assert.equal(groups[0].events.length, 1);
});

test("groupDigestEvents: market event without claimId is ungroupable", () => {
  const e = makeEvent({ source: "market", ledger: 1050, payload: { name: "fee_claimed", recipient: "GBMGZ3D6JXIJCALSXQELCS6YUEWJWG5DFXQK5PJ5I7MWI6KVMQJBC5DLPKZI", amount: 100n } });
  const groups = groupDigestEvents([e]);
  assert.equal(groups.length, 1);
  assert.ok(groups[0].key.startsWith("ungroupable:"), `key was "${groups[0].key}"`);
});

test("groupDigestEvents: mixed burst — correct keys, First-Seen Order, count invariant", () => {
  // Burst: market#1, squad#7, market#1 again, ungroupable
  const e1 = marketEvent(1, 1000);
  const e2 = squadEvent(7, 1001);
  const e3 = marketEvent(1, 1002);   // same claim as e1
  const e4 = unknownEvent(1003);

  const groups = groupDigestEvents([e1, e2, e3, e4]);

  // 3 distinct keys: market:1, squad:7, ungroupable:<...>
  assert.equal(groups.length, 3, "expected 3 groups");

  // First-Seen Order: market:1 first, squad:7 second, ungroupable third
  assert.equal(groups[0].key, "market:1");
  assert.equal(groups[1].key, "squad:7");
  assert.ok(groups[2].key.startsWith("ungroupable:"));

  // market:1 has 2 events; others have 1 each
  assert.equal(groups[0].events.length, 2);
  assert.equal(groups[1].events.length, 1);
  assert.equal(groups[2].events.length, 1);

  // Count invariant: total = input length
  const total = groups.reduce((sum, g) => sum + g.events.length, 0);
  assert.equal(total, 4);
});

test("groupDigestEvents: interleaved keys A,B,A,B → 2 groups in First-Seen Order", () => {
  const a1 = marketEvent(1, 1000);
  const b1 = marketEvent(2, 1001);
  const a2 = marketEvent(1, 1002);
  const b2 = marketEvent(2, 1003);

  const groups = groupDigestEvents([a1, b1, a2, b2]);

  assert.equal(groups.length, 2);
  assert.equal(groups[0].key, "market:1");
  assert.equal(groups[0].events.length, 2);
  assert.equal(groups[1].key, "market:2");
  assert.equal(groups[1].events.length, 2);
});

test("groupDigestEvents: intra-group events are sorted by ledger (compareEvents)", () => {
  // Intentionally insert in reverse ledger order — grouper must sort within group.
  const high = makeEvent({ source: "market", ledger: 1010, transactionIndex: 1, payload: { name: "claim_challenged", claimId: 5, challenger: "GBMGZ3D6JXIJCALSXQELCS6YUEWJWG5DFXQK5PJ5I7MWI6KVMQJBC5DLPKZI", stake: 1000n } });
  const low  = makeEvent({ source: "market", ledger: 1005, transactionIndex: 0, payload: { name: "claim_created",   claimId: 5, category: "test", creator: "GBMGZ3D6JXIJCALSXQELCS6YUEWJWG5DFXQK5PJ5I7MWI6KVMQJBC5DLPKZI" } });

  const groups = groupDigestEvents([high, low]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0].events[0].ledger, 1005, "lower-ledger event should come first");
  assert.equal(groups[0].events[1].ledger, 1010);
});

test("groupDigestEvents: count invariant for N=1, N=2, N=3", () => {
  for (const n of [1, 2, 3]) {
    const events = Array.from({ length: n }, (_, i) => unknownEvent(2000 + i));
    const groups = groupDigestEvents(events);
    const total = groups.reduce((sum, g) => sum + g.events.length, 0);
    assert.equal(total, n, `N=${n}: sum of group lengths should equal ${n}`);
  }
});

// ---------------------------------------------------------------------------
// formatDigest — flat (no options) regression guard
// ---------------------------------------------------------------------------

test("formatDigest: null for empty array (no options)", () => {
  assert.equal(formatDigest([]), null);
});

test("formatDigest: flat output — contains header and one bullet per event", () => {
  const e1 = marketEvent(1, 1100);
  const e2 = squadEvent(3, 1101);
  const result = formatDigest([e1, e2]);

  assert.ok(result !== null);
  assert.ok(result.includes("*Mimir Digest*"), "should contain digest header");
  assert.ok(result.includes("2 events in this cycle"), "should contain event count");

  // Two bullet lines (· mimir\-...)
  const bullets = result.split("\n").filter((l) => l.startsWith("·"));
  assert.equal(bullets.length, 2, "flat mode should have one bullet per event");

  // No group headers (lines that look like "market:..." or "squad:...")
  const headers = result.split("\n").filter((l) => /^(market|squad):/.test(l));
  assert.equal(headers.length, 0, "flat mode should have no group headers");
});

// ---------------------------------------------------------------------------
// formatDigest — grouped mode
// ---------------------------------------------------------------------------

test("formatDigest: null for empty array ({ grouped: true })", () => {
  assert.equal(formatDigest([], { grouped: true }), null);
});

test("formatDigest grouped: multi-event group has header + indented lines", () => {
  const e1 = makeEvent({ source: "market", ledger: 1200, transactionIndex: 0, payload: { name: "claim_created", claimId: 10, category: "test", creator: "GBMGZ3D6JXIJCALSXQELCS6YUEWJWG5DFXQK5PJ5I7MWI6KVMQJBC5DLPKZI" } });
  const e2 = makeEvent({ source: "market", ledger: 1201, transactionIndex: 1, payload: { name: "claim_challenged", claimId: 10, challenger: "GBMGZ3D6JXIJCALSXQELCS6YUEWJWG5DFXQK5PJ5I7MWI6KVMQJBC5DLPKZI", stake: 500n } });

  const result = formatDigest([e1, e2], { grouped: true });

  assert.ok(result !== null);
  assert.ok(result.includes("*Mimir Digest*"), "should contain digest header");
  assert.ok(result.includes("2 events in this cycle"), "should count all events");

  const lines = result.split("\n");

  // There should be a header line for the group (escaped "market:10")
  const headerLine = lines.find((l) => l.includes("market") && l.includes("10"));
  assert.ok(headerLine !== undefined, "grouped output should contain a group header for market:10");

  // The two event lines should be indented with two spaces
  const indented = lines.filter((l) => l.startsWith("  ·"));
  assert.equal(indented.length, 2, "both events in the group should be indented");
});

test("formatDigest grouped: singleton events render without a group header", () => {
  const e = unknownEvent(1300);
  const result = formatDigest([e], { grouped: true });

  assert.ok(result !== null);
  const lines = result.split("\n").filter((l) => l.trim().length > 0);

  // Only the header line and one bullet — no group key line
  const bullets = lines.filter((l) => l.startsWith("·"));
  assert.equal(bullets.length, 1, "singleton should produce exactly one bullet");

  const indented = lines.filter((l) => l.startsWith("  ·"));
  assert.equal(indented.length, 0, "singleton should not be indented");
});

test("formatDigest: { grouped: false } produces same output as no-options", () => {
  const events = [marketEvent(1, 1400), squadEvent(2, 1401), unknownEvent(1402)];
  const flat    = formatDigest(events);
  const falsy   = formatDigest(events, { grouped: false });
  assert.equal(falsy, flat, "{ grouped: false } must be character-for-character equal to no-options");
});

test("formatDigest grouped: mixed burst — header only for multi-event groups", () => {
  const e1 = marketEvent(1, 1500);
  const e2 = marketEvent(1, 1501);   // same claim → group with header
  const e3 = squadEvent(9, 1502);    // singleton squad → no header

  const result = formatDigest([e1, e2, e3], { grouped: true });
  assert.ok(result !== null);

  const lines = result.split("\n");
  const indented = lines.filter((l) => l.startsWith("  ·"));
  assert.equal(indented.length, 2, "market:1 group should produce 2 indented lines");

  const nonIndentedBullets = lines.filter((l) => l.match(/^· /));
  assert.equal(nonIndentedBullets.length, 1, "squad singleton should produce 1 non-indented bullet");
});

// ---------------------------------------------------------------------------
// Incomplete digest periods
// ---------------------------------------------------------------------------

test("normalizeDigestCompleteness: defaults to complete and deduplicates reasons", () => {
  assert.deepEqual(normalizeDigestCompleteness(), { complete: true, reasons: [] });
  assert.deepEqual(
    normalizeDigestCompleteness({ complete: false, reasons: ["rpc_gap", "restart", "rpc_gap"] }),
    { complete: false, reasons: ["rpc_gap", "restart"] },
  );
});

test("normalizeDigestCompleteness: reasons always force complete=false even if caller passes complete=true", () => {
  assert.deepEqual(
    normalizeDigestCompleteness({ complete: true, reasons: ["rpc_gap"] }),
    { complete: false, reasons: ["rpc_gap"] },
  );
  assert.deepEqual(
    normalizeDigestCompleteness({ complete: false, reasons: [] }),
    { complete: false, reasons: [] },
  );
});

test("formatCompletenessLabel: formats complete as null and incomplete reasons explicitly", () => {
  assert.equal(formatCompletenessLabel({ complete: true, reasons: [] }), null);
  assert.equal(
    formatCompletenessLabel({ complete: false, reasons: ["rpc_gap"] }),
    "Incomplete period (RPC gap)",
  );
  assert.equal(
    formatCompletenessLabel({ complete: false, reasons: ["restart"] }),
    "Incomplete period (restart)",
  );
  assert.equal(
    formatCompletenessLabel({ complete: false, reasons: ["rpc_gap", "restart"] }),
    "Incomplete period (RPC gap, restart)",
  );
  assert.equal(
    formatCompletenessLabel({ complete: false, reasons: [] }),
    "Incomplete period",
  );
});

test("buildDigestPeriod: pairs grouped events with normalized completeness metadata", () => {
  const e1 = marketEvent(1, 1600);
  const e2 = marketEvent(1, 1601);
  const period = buildDigestPeriod([e1, e2], { complete: false, reasons: ["rpc_gap"] });

  assert.equal(period.eventCount, 2);
  assert.equal(period.groups.length, 1);
  assert.deepEqual(period.completeness, { complete: false, reasons: ["rpc_gap"] });
});

test("formatDigest: labels RPC gap period and marks count as partial in flat mode", () => {
  const e1 = marketEvent(1, 1700);
  const e2 = squadEvent(2, 1701);
  const result = formatDigest([e1, e2], {
    completeness: { complete: false, reasons: ["rpc_gap"] },
  });

  assert.ok(result !== null);
  assert.ok(result.includes("Incomplete period \\(RPC gap\\)"), "should label RPC gap");
  assert.ok(result.includes("2 observed events, partial"), "should mark count as partial");
  assert.ok(!result.includes("events in this cycle"), "must not present partial count as complete cycle");
});

test("formatDigest: labels restart + RPC gap in grouped mode and preserves grouping", () => {
  const e1 = marketEvent(4, 1800);
  const e2 = marketEvent(4, 1801);
  const result = formatDigest([e1, e2], {
    grouped: true,
    completeness: { complete: false, reasons: ["rpc_gap", "restart"] },
  });

  assert.ok(result !== null);
  assert.ok(result.includes("Incomplete period \\(RPC gap, restart\\)"));
  assert.ok(result.includes("2 observed events, partial"));
  const indented = result.split("\n").filter((l) => l.startsWith("  ·"));
  assert.equal(indented.length, 2, "grouped lines should still be indented");
});

test("formatDigest: boundary case — 0 observed events in an incomplete period returns explicit partial notice", () => {
  const completeEmpty = formatDigest([], { completeness: { complete: true, reasons: [] } });
  assert.equal(completeEmpty, null);

  const incompleteEmpty = formatDigest([], {
    completeness: { complete: false, reasons: ["rpc_gap"] },
  });
  assert.ok(incompleteEmpty !== null);
  assert.ok(incompleteEmpty.includes("Incomplete period \\(RPC gap\\)"));
  assert.ok(incompleteEmpty.includes("0 observed events, partial"));
});

test("formatDigest: boundary case — contradictory complete=true with reasons never renders as complete", () => {
  const e = marketEvent(8, 1900);
  const result = formatDigest([e], {
    completeness: { complete: true, reasons: ["restart"] },
  });

  assert.ok(result !== null);
  assert.ok(result.includes("Incomplete period \\(restart\\)"));
  assert.ok(result.includes("1 observed event, partial"));
  assert.ok(!result.includes("events in this cycle"));
});

// ---------------------------------------------------------------------------
// pruneExpiredDigestEntries
// ---------------------------------------------------------------------------

test("pruneExpiredDigestEntries: drops expired low-priority events and counts them", () => {
  const nowMs = 1_700_000_100_000;
  const maxAgeMs = 60_000;

  const expiredLow = makeEvent({ at: nowMs - 60_001, ledger: 1 }); // claim_created (low-priority)
  const freshLow = makeEvent({ at: nowMs - 10_000, ledger: 2 });
  const expiredCritical = makeEvent({
    at: nowMs - 120_000,
    ledger: 3,
    payload: { name: "claim_resolved", claimId: 1, outcome: true },
  });

  const result = pruneExpiredDigestEntries(
    [expiredLow, freshLow, expiredCritical],
    { nowMs, maxAgeMs },
  );

  assert.equal(result.omittedCount, 1);
  assert.deepEqual(result.events, [freshLow, expiredCritical]);
});

test("pruneExpiredDigestEntries: exact age boundary (age === maxAgeMs) is retained", () => {
  const nowMs = 1_700_000_100_000;
  const maxAgeMs = 60_000;

  const atBoundary = makeEvent({ at: nowMs - maxAgeMs, ledger: 1 });
  const justExpired = makeEvent({ at: nowMs - maxAgeMs - 1, ledger: 2 });

  const result = pruneExpiredDigestEntries([atBoundary, justExpired], {
    nowMs,
    maxAgeMs,
  });

  assert.equal(result.omittedCount, 1);
  assert.deepEqual(result.events, [atBoundary]);
});

test("pruneExpiredDigestEntries: respects custom criticalEvents set", () => {
  const nowMs = 1_700_000_100_000;
  const maxAgeMs = 1_000;

  const customCritical = makeEvent({
    at: nowMs - 50_000,
    ledger: 1,
    payload: { name: "claim_created", claimId: 1, category: "test", creator: "GBMGZ3D6JXIJCALSXQELCS6YUEWJWG5DFXQK5PJ5I7MWI6KVMQJBC5DLPKZI" },
  });
  const defaultCritical = makeEvent({
    at: nowMs - 50_000,
    ledger: 2,
    payload: { name: "claim_resolved", claimId: 1, outcome: true },
  });

  const result = pruneExpiredDigestEntries([customCritical, defaultCritical], {
    nowMs,
    maxAgeMs,
    criticalEvents: ["claim_created"],
  });

  assert.equal(result.omittedCount, 1);
  assert.deepEqual(result.events, [customCritical]);
});

test("pruneExpiredDigestEntries: throws RangeError on invalid bounds", () => {
  assert.throws(
    () => pruneExpiredDigestEntries([], { nowMs: Number.NaN, maxAgeMs: 1000 }),
    RangeError,
  );
  assert.throws(
    () => pruneExpiredDigestEntries([], { nowMs: 1000, maxAgeMs: -1 }),
    RangeError,
  );
  assert.throws(
    () => pruneExpiredDigestEntries([], { nowMs: 1000, maxAgeMs: Number.POSITIVE_INFINITY }),
    RangeError,
  );
});

// ---------------------------------------------------------------------------
// Quiet-hours-aware digest deferral
// ---------------------------------------------------------------------------

test("DigestDeferralBuffer: defers non-critical events in quiet hours, keeps critical alerts immediate, and flushes in allowed window", () => {
  const policy = { window: { start: 22, end: 6 } };
  const buffer = new DigestDeferralBuffer({ policy, maxEntries: 10 });

  const normal1 = marketEvent(1, 2000);
  const critical = makeEvent({
    source: "market",
    ledger: 2001,
    payload: {
      name: "claim_resolved",
      claimId: 1,
      category: "test",
      creator: "GBMGZ3D6JXIJCALSXQELCS6YUEWJWG5DFXQK5PJ5I7MWI6KVMQJBC5DLPKZI",
    },
  });
  const normal2 = squadEvent(5, 2002);

  // During quiet hours (23:00 UTC): critical is immediate, normal events are buffered
  const ingest1 = buffer.ingest([normal1, critical, normal2], "2026-10-19T23:00:00Z");
  assert.equal(ingest1.immediate.length, 1);
  assert.equal(ingest1.immediate[0].eventId, critical.eventId);
  assert.equal(ingest1.deferredCount, 2);
  assert.equal(ingest1.droppedCount, 0);
  assert.equal(buffer.size, 2);

  // Still in quiet hours (05:59 UTC): flushIfAllowed returns null
  assert.equal(buffer.flushIfAllowed("2026-10-20T05:59:00Z"), null);
  assert.equal(buffer.size, 2);

  // Allowed window (06:00 UTC): flushIfAllowed drains and groups buffered entries
  const flushed = buffer.flushIfAllowed("2026-10-20T06:00:00Z");
  assert.ok(flushed !== null);
  assert.equal(flushed.events.length, 2);
  assert.equal(flushed.groups.length, 2);
  assert.equal(flushed.droppedCount, 0);
  assert.equal(buffer.size, 0);
});

test("DigestDeferralBuffer: caps accumulated entries and counts overflow drops", () => {
  const buffer = new DigestDeferralBuffer({
    policy: { window: { start: 22, end: 6 } },
    maxEntries: 2,
  });

  const events = [marketEvent(1, 2100), marketEvent(1, 2101), marketEvent(2, 2102)];
  const res = buffer.ingest(events, "2026-10-19T23:30:00Z");
  assert.equal(res.deferredCount, 2);
  assert.equal(res.droppedCount, 1);
  assert.equal(res.bufferedCount, 2);
  assert.equal(buffer.droppedCount, 1);

  const flushed = buffer.flushIfAllowed("2026-10-20T06:00:00Z");
  assert.ok(flushed !== null);
  assert.equal(flushed.events.length, 2);
  assert.equal(flushed.groups.length, 1);
  assert.equal(flushed.groups[0].key, "market:1");
  assert.equal(flushed.droppedCount, 1);
  assert.equal(buffer.droppedCount, 0);
});

test("DigestDeferralBuffer & partitionDigestEvents: boundary and invalid maxEntries handling", () => {
  assert.throws(
    () => new DigestDeferralBuffer({ maxEntries: -1 }),
    RangeError,
  );
  assert.throws(
    () => new DigestDeferralBuffer({ maxEntries: 1.5 }),
    RangeError,
  );

  // Outside quiet hours, all events are immediate
  const normal = marketEvent(3, 2200);
  const partitioned = partitionDigestEvents(
    [normal],
    { window: { start: 22, end: 6 } },
    "2026-10-20T12:00:00Z",
  );
  assert.equal(partitioned.immediate.length, 1);
  assert.equal(partitioned.deferred.length, 0);
});
