import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import {
  assertAllowedRpcUrl,
  assertEventsResponse,
  clampRetryDelayMs,
  assertRpcResponseSize,
  compareProviderEvents,
  createEgressGuardedFetch,
  DEFAULT_MAX_EVENTS_PER_RESPONSE,
  parseRetryAfterHeaderMs,
  DEFAULT_MAX_RESPONSE_BYTES,
  ProviderDisagreementTracker,
  DEFAULT_MAX_LEDGER_STALL_MS,
  LedgerProgressTracker,
  RpcEgressError,
  RpcResponseShapeError,
  wrapOversizedResponseError,
  validateRpcRedirect,
} from "../dist/stellar/rpc-guard.js";
import {
  DEFAULT_RPC_MAX_BACKOFF_MS,
  resolveMaxBackoffMs,
} from "../dist/stellar/client.js";
import { extractRetryAfterMs } from "../dist/poller.js";
import { createRpcServer } from "../dist/stellar/client.js";
import { LedgerWindowError } from "../dist/stellar/client.js";
import { createRpcEgressFetch } from "../dist/stellar/client.js";
import { defaultMockScenario, startMockRpc } from "../dist/stellar/mock-rpc.js";
import { paginatedGetEvents } from "../dist/stellar/events.js";

// ── Unit tests for assertEventsResponse ────────────────────────────────────────

test("assertEventsResponse accepts valid response shape", () => {
  const valid = {
    events: [
      { id: "100-0", ledger: 100, topic: [], value: null },
      { id: "100-1", ledger: 100, topic: [], value: null },
    ],
    cursor: "100-1",
    latestLedger: 105,
    oldestLedger: 90,
  };

  const result = assertEventsResponse(valid);
  assert.equal(result, valid);
  assert.equal(result.events.length, 2);
  assert.equal(result.cursor, "100-1");
  assert.equal(result.latestLedger, 105);
});

test("assertEventsResponse accepts empty events array with cursor and latestLedger", () => {
  const emptyPage = {
    events: [],
    cursor: "200-0",
    latestLedger: 200,
  };

  const result = assertEventsResponse(emptyPage);
  assert.equal(result, emptyPage);
  assert.equal(result.events.length, 0);
});

test("assertEventsResponse accepts missing cursor or latestLedger if undefined", () => {
  const minimal = {
    events: [],
  };

  const result = assertEventsResponse(minimal);
  assert.equal(result, minimal);
});

test("assertEventsResponse rejects non-object or null input", () => {
  const nonObjects = [null, undefined, "hello", 123, true, [1, 2, 3]];

  for (const input of nonObjects) {
    assert.throws(
      () => assertEventsResponse(input),
      (err) => {
        assert(err instanceof RpcResponseShapeError);
        assert.equal(err.problem, "not-an-object");
        assert(!err.message.includes("hello"));
        assert(err.message.length <= 150);
        return true;
      },
    );
  }
});

test("assertEventsResponse rejects missing or non-array events field", () => {
  const invalidEvents = [
    {},
    { events: null },
    { events: "events" },
    { events: 123 },
    { events: {} },
  ];

  for (const input of invalidEvents) {
    assert.throws(
      () => assertEventsResponse(input),
      (err) => {
        assert(err instanceof RpcResponseShapeError);
        assert.equal(err.problem, "events-not-an-array");
        assert(err.message.length <= 150);
        return true;
      },
    );
  }
});

test("assertEventsResponse rejects oversized events array", () => {
  const cap = 5;
  const oversized = {
    events: Array.from({ length: 6 }, (_, i) => ({
      id: `ev-${i}`,
      ledger: 100 + i,
    })),
    cursor: "100-0",
    latestLedger: 200,
  };

  assert.throws(
    () => assertEventsResponse(oversized, { maxEvents: cap }),
    (err) => {
      assert(err instanceof RpcResponseShapeError);
      assert.equal(err.problem, "events-oversized");
      assert.match(err.message, /exceeding cap of 5/);
      assert(err.message.length <= 150);
      return true;
    },
  );
});

test("assertEventsResponse uses DEFAULT_MAX_EVENTS_PER_RESPONSE if cap not provided", () => {
  const oversized = {
    events: Array.from({ length: DEFAULT_MAX_EVENTS_PER_RESPONSE + 1 }, (_, i) => ({
      id: `ev-${i}`,
      ledger: 100 + i,
    })),
  };

  assert.throws(
    () => assertEventsResponse(oversized),
    (err) => {
      assert(err instanceof RpcResponseShapeError);
      assert.equal(err.problem, "events-oversized");
      assert.match(err.message, new RegExp(`exceeding cap of ${DEFAULT_MAX_EVENTS_PER_RESPONSE}`));
      return true;
    },
  );
});

test("assertEventsResponse rejects invalid cursor types", () => {
  const invalidCursors = [
    { events: [], cursor: 12345 },
    { events: [], cursor: true },
    { events: [], cursor: {} },
    { events: [], cursor: ["123"] },
  ];

  for (const input of invalidCursors) {
    assert.throws(
      () => assertEventsResponse(input),
      (err) => {
        assert(err instanceof RpcResponseShapeError);
        assert.equal(err.problem, "cursor-invalid");
        assert(err.message.length <= 150);
        return true;
      },
    );
  }
});

test("assertEventsResponse rejects invalid latestLedger types or values", () => {
  const invalidLedgers = [
    { events: [], latestLedger: "100" },
    { events: [], latestLedger: -1 },
    { events: [], latestLedger: 1.5 },
    { events: [], latestLedger: NaN },
    { events: [], latestLedger: Infinity },
    { events: [], latestLedger: {} },
  ];

  for (const input of invalidLedgers) {
    assert.throws(
      () => assertEventsResponse(input),
      (err) => {
        assert(err instanceof RpcResponseShapeError);
        assert.equal(err.problem, "latest-ledger-invalid");
        assert(err.message.length <= 150);
        return true;
      },
    );
  }
});

test("assertEventsResponse rejects events that are not objects", () => {
  const invalidItems = [
    { events: ["not-an-object"] },
    { events: [null] },
    { events: [123] },
  ];

  for (const input of invalidItems) {
    assert.throws(
      () => assertEventsResponse(input),
      (err) => {
        assert(err instanceof RpcResponseShapeError);
        assert.equal(err.problem, "event-not-an-object");
        assert(err.message.length <= 150);
        return true;
      },
    );
  }
});

test("assertEventsResponse rejects events with missing or invalid id", () => {
  const invalidIds = [
    { events: [{ ledger: 100 }] },
    { events: [{ id: "", ledger: 100 }] },
    { events: [{ id: 123, ledger: 100 }] },
    { events: [{ id: null, ledger: 100 }] },
  ];

  for (const input of invalidIds) {
    assert.throws(
      () => assertEventsResponse(input),
      (err) => {
        assert(err instanceof RpcResponseShapeError);
        assert.equal(err.problem, "event-missing-id");
        assert(err.message.length <= 150);
        return true;
      },
    );
  }
});

test("assertEventsResponse rejects events with missing or invalid ledger", () => {
  const invalidLedgers = [
    { events: [{ id: "ev-1" }] },
    { events: [{ id: "ev-1", ledger: "100" }] },
    { events: [{ id: "ev-1", ledger: -10 }] },
    { events: [{ id: "ev-1", ledger: 10.5 }] },
    { events: [{ id: "ev-1", ledger: NaN }] },
    { events: [{ id: "ev-1", ledger: null }] },
  ];

  for (const input of invalidLedgers) {
    assert.throws(
      () => assertEventsResponse(input),
      (err) => {
        assert(err instanceof RpcResponseShapeError);
        assert.equal(err.problem, "event-missing-ledger");
        assert(err.message.length <= 150);
        return true;
      },
    );
  }
});

test("error messages are strictly bounded and do not echo raw payloads", () => {
  const hugePayload = "A".repeat(5000);
  const maliciousObject = {
    events: [
      {
        id: "ev-1",
        ledger: -1,
        maliciousSecret: hugePayload,
      },
    ],
  };

  assert.throws(
    () => assertEventsResponse(maliciousObject),
    (err) => {
      assert(err instanceof RpcResponseShapeError);
      assert(!err.message.includes(hugePayload));
      assert(err.message.length <= 150);
      return true;
    },
  );
});

// ── Integration with mock RPC ──────────────────────────────────────────────────

test("valid mock RPC responses pass assertEventsResponse unchanged", async () => {
  const mock = await startMockRpc({
    port: 0,
    scenario: defaultMockScenario(),
  });

  try {
    const rawResult = await fetch(mock.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getEvents",
        params: {
          startLedger: 980,
          limit: 10,
        },
      }),
    });
    const json = await rawResult.json();
    assert.ok(json.result, "expected RPC result");

    const validated = assertEventsResponse(json.result);
    assert.equal(validated, json.result);
    assert.ok(Array.isArray(validated.events));
    assert.ok(validated.events.length > 0);
    assert.equal(typeof validated.cursor, "string");
    assert.equal(typeof validated.latestLedger, "number");
  } finally {
    await mock.close();
  }
});

test("paginatedGetEvents rejects invalid RPC response shapes at the boundary", async () => {
  const tip = 1000;
  const invalidServer = {
    async getHealth() {
      return { status: "healthy", oldestLedger: 900, latestLedger: tip };
    },
    async getEvents() {
      // Hostile / broken response: events is a string instead of an array
      return {
        events: "NOT_AN_ARRAY",
        cursor: "100-0",
        latestLedger: tip,
      };
    },
  };

  await assert.rejects(
    () => paginatedGetEvents(invalidServer, [], { startLedger: 950 }),
    (err) => {
      assert(err instanceof RpcResponseShapeError);
      assert.equal(err.problem, "events-not-an-array");
      return true;
    },
  );
});

test("paginatedGetEvents rejects oversized RPC response at the boundary", async () => {
  const tip = 1000;
  const oversizedServer = {
    async getHealth() {
      return { status: "healthy", oldestLedger: 900, latestLedger: tip };
    },
    async getEvents() {
      return {
        events: Array.from({ length: 1500 }, (_, i) => ({
          id: `ev-${i}`,
          ledger: 950,
        })),
        cursor: "950-0",
        latestLedger: tip,
      };
    },
  };

  await assert.rejects(
    () => paginatedGetEvents(oversizedServer, [], { startLedger: 950 }),
    (err) => {
      assert(err instanceof RpcResponseShapeError);
      assert.equal(err.problem, "events-oversized");
      return true;
    },
  );
});

// ── Untrusted RPC retry-delay clamping ─────────────────────────────────────────

test("resolveMaxBackoffMs returns default when omitted and rejects invalid ceilings", () => {
  assert.equal(resolveMaxBackoffMs(undefined), DEFAULT_RPC_MAX_BACKOFF_MS);
  assert.equal(resolveMaxBackoffMs(15_000), 15_000);
  assert.equal(resolveMaxBackoffMs(0), 0);

  for (const invalid of [-1, NaN, Infinity, -Infinity, "60000"]) {
    assert.throws(() => resolveMaxBackoffMs(invalid), RangeError);
  }
});

test("clampRetryDelayMs rejects negative, nonfinite, and non-numeric values and clamps oversized delays", () => {
  assert.equal(clampRetryDelayMs(5_000, 10_000), 5_000);
  assert.equal(clampRetryDelayMs(0, 10_000), 0);
  assert.equal(clampRetryDelayMs(50_000, 10_000), 10_000);
  assert.equal(clampRetryDelayMs(DEFAULT_RPC_MAX_BACKOFF_MS + 1), DEFAULT_RPC_MAX_BACKOFF_MS);

  for (const invalid of [-1, -0.001, NaN, Infinity, -Infinity, "1000", null, undefined]) {
    assert.equal(clampRetryDelayMs(invalid, 10_000), null);
  }
});

test("parseRetryAfterHeaderMs rejects malformed/negative/nonfinite headers and keeps maxBackoffMs authoritative", () => {
  assert.equal(parseRetryAfterHeaderMs("5", 10_000), 5_000);
  assert.equal(parseRetryAfterHeaderMs(" 1.5 ", 10_000), 1_500);
  assert.equal(parseRetryAfterHeaderMs("0", 10_000), 0);
  assert.equal(parseRetryAfterHeaderMs("3600", 15_000), 15_000);
  assert.equal(parseRetryAfterHeaderMs(120, 30_000), 30_000);

  for (const invalid of [
    "-5",
    "-1",
    "NaN",
    "Infinity",
    "10abc",
    "",
    "1e308",
    -10,
    NaN,
    Infinity,
    null,
    undefined,
  ]) {
    assert.equal(parseRetryAfterHeaderMs(invalid, 10_000), null);
  }
});

test("extractRetryAfterMs respects configured maxBackoffMs and rejects invalid RPC headers", () => {
  const oversizedErr = { headers: { "Retry-After": "999999" } };
  assert.equal(extractRetryAfterMs(oversizedErr, 12_000), 12_000);

  const negativeErr = { headers: { "retry-after": "-30" } };
  assert.equal(extractRetryAfterMs(negativeErr, 12_000), null);

  const nonFiniteErr = { parameters: { retry_after: Infinity } };
  assert.equal(extractRetryAfterMs(nonFiniteErr, 12_000), null);

  const garbageErr = { headers: { "Retry-After": "10seconds" } };
  assert.equal(extractRetryAfterMs(garbageErr, 12_000), null);
});
// ── Response byte-limit guard ──────────────────────────────────────────────────

test("assertRpcResponseSize accepts responses up to and including maxBytes", () => {
  assert.doesNotThrow(() => assertRpcResponseSize(0, 1024));
  assert.doesNotThrow(() => assertRpcResponseSize(1024, 1024));
  assert.doesNotThrow(() => assertRpcResponseSize(DEFAULT_MAX_RESPONSE_BYTES));
});

test("assertRpcResponseSize rejects responses exceeding maxBytes", () => {
  assert.throws(
    () => assertRpcResponseSize(1025, 1024),
    (err) => {
      assert(err instanceof RpcResponseShapeError);
      assert.equal(err.problem, "response-oversized");
      assert.match(err.message, /1025 bytes exceeds limit of 1024 bytes/);
      assert(err.message.length <= 150);
      return true;
    },
  );
});

test("wrapOversizedResponseError normalizes maxContentLength errors and preserves others", () => {
  const sdkErr = new Error("maxContentLength size of 2048 exceeded");
  const wrapped = wrapOversizedResponseError(sdkErr, 2048);
  assert(wrapped instanceof RpcResponseShapeError);
  assert.equal(wrapped.problem, "response-oversized");
  assert.match(wrapped.message, /2048 bytes/);

  const unrelated = new Error("ECONNRESET");
  assert.equal(wrapOversizedResponseError(unrelated, 2048), unrelated);
});

async function startFakeRpcServer(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      handler(body, res);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("createRpcServer aborts oversized getEvents response before JSON parsing and leaves cursor unchanged", async () => {
  const limitBytes = 512;
  const fakeRpc = await startFakeRpcServer((body, res) => {
    if (body.method === "getHealth") {
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { status: "healthy", oldestLedger: 900, latestLedger: 1000 },
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(payload);
      return;
    }

    // Stream an oversized, invalid-JSON payload without Content-Length (chunked)
    // to prove the client aborts while reading bytes rather than parsing JSON.
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"jsonrpc":"2.0","id":1,"result":{"events":[');
    res.write(`"${"X".repeat(limitBytes * 2)}"`);
    // Intentionally omit closing JSON brackets: if JSON.parse ran, it would throw SyntaxError.
    res.end();
  });

  try {
    const server = createRpcServer({
      rpcUrl: fakeRpc.url,
      horizonUrl: fakeRpc.url,
      networkPassphrase: "Test SDF Network ; September 2015",
      marketContractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
      squadContractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
      marketContractVersion: "v1",
      squadContractVersion: "v1",
      explorerBaseUrl: "https://stellar.expert/explorer",
      rpcMaxResponseBytes: limitBytes,
    });

    const initialCursor = "0000000950000000000-0000000000";
    let targetCursor = initialCursor;

    await assert.rejects(
      async () => {
        const result = await paginatedGetEvents(server, [], { cursor: targetCursor });
        if (result.cursor) targetCursor = result.cursor;
      },
      (err) => {
        assert(err instanceof RpcResponseShapeError);
        assert.equal(err.problem, "response-oversized");
        assert.match(err.message, /512 bytes/);
        return true;
      },
    );

    assert.equal(targetCursor, initialCursor, "target cursor must remain unchanged on oversized response");
  } finally {
    await fakeRpc.close();
  }
});

test("createRpcServer accepts getEvents response within configured rpcMaxResponseBytes", async () => {
  const fakeRpc = await startFakeRpcServer((body, res) => {
    if (body.method === "getHealth") {
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { status: "healthy", oldestLedger: 900, latestLedger: 1000 },
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(payload);
      return;
    }

    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id: body.id,
      result: {
        events: [],
        cursor: "0000001000000000000-0000000000",
        latestLedger: 1000,
      },
    });
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
    });
    res.end(payload);
  });

  try {
    const server = createRpcServer({
      rpcUrl: fakeRpc.url,
      horizonUrl: fakeRpc.url,
      networkPassphrase: "Test SDF Network ; September 2015",
      marketContractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
      squadContractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
      marketContractVersion: "v1",
      squadContractVersion: "v1",
      explorerBaseUrl: "https://stellar.expert/explorer",
      rpcMaxResponseBytes: 4096,
    });

    const result = await paginatedGetEvents(server, [], {
      cursor: "0000000950000000000-0000000000",
    });
    assert.equal(result.cursor, "0000001000000000000-0000000000");
  } finally {
    await fakeRpc.close();
  }
});
// ── Multi-provider disagreement tracking ───────────────────────────────────────

test("compareProviderEvents agrees when canonical identities match regardless of order", () => {
  const result = compareProviderEvents(
    { startLedger: 100, endLedger: 110 },
    {
      provider: "primary",
      events: [
        { id: "100-0", ledger: 100 },
        { eventId: "101-0", ledger: 101 },
      ],
    },
    {
      provider: "secondary",
      events: [
        { id: "101-0", ledger: 101 },
        { id: "100-0", ledger: 100 },
      ],
    },
  );

  assert.equal(result.agrees, true);
  assert.equal(result.disagrees, false);
  assert.equal(result.sharedCount, 2);
  assert.deepEqual(result.onlyInA, []);
  assert.deepEqual(result.onlyInB, []);
  assert.equal(result.unidentifiableA, 0);
  assert.equal(result.unidentifiableB, 0);
  assert.equal("winner" in result, false);
});

test("compareProviderEvents exposes disagreement symmetrically without picking a winner", () => {
  const result = compareProviderEvents(
    { startLedger: 200, endLedger: 220 },
    {
      provider: "rpc-a",
      events: [
        { id: "200-0", ledger: 200 },
        { id: "205-0", ledger: 205 },
      ],
    },
    {
      provider: "rpc-b",
      events: [
        { id: "200-0", ledger: 200 },
        { id: "210-0", ledger: 210 },
      ],
    },
  );

  assert.equal(result.agrees, false);
  assert.equal(result.disagrees, true);
  assert.equal(result.providerA, "rpc-a");
  assert.equal(result.providerB, "rpc-b");
  assert.equal(result.sharedCount, 1);
  assert.deepEqual(result.onlyInA, ["205-0"]);
  assert.deepEqual(result.onlyInB, ["210-0"]);
  assert.equal("winner" in result, false);
});

test("compareProviderEvents treats unidentifiable events as disagreement", () => {
  const result = compareProviderEvents(
    { startLedger: 300, endLedger: 310 },
    { provider: "a", events: [{ id: "300-0", ledger: 300 }, { ledger: 301 }] },
    { provider: "b", events: [{ id: "300-0", ledger: 300 }] },
  );

  assert.equal(result.agrees, false);
  assert.equal(result.disagrees, true);
  assert.equal(result.sharedCount, 1);
  assert.equal(result.unidentifiableA, 1);
  assert.equal(result.unidentifiableB, 0);
});

test("compareProviderEvents rejects malformed or inverted scan windows and non-array events", () => {
  assert.throws(
    () =>
      compareProviderEvents(
        { startLedger: 500, endLedger: 400 },
        { events: [] },
        { events: [] },
      ),
    (err) => err instanceof LedgerWindowError && err.problem === "malformed-window",
  );

  assert.throws(
    () =>
      compareProviderEvents(
        { startLedger: -1, endLedger: 10 },
        { events: [] },
        { events: [] },
      ),
    (err) => err instanceof LedgerWindowError && err.problem === "malformed-window",
  );

  assert.throws(
    () =>
      compareProviderEvents(
        { startLedger: 10, endLedger: 20 },
        { provider: "bad", events: "not-an-array" },
        { events: [] },
      ),
    (err) => err instanceof RpcResponseShapeError && err.problem === "events-not-an-array",
  );
});

test("ProviderDisagreementTracker tracks summary metrics and bounds recent history", () => {
  const tracker = new ProviderDisagreementTracker(2);
  assert.equal(tracker.hasDisagreement(), false);

  tracker.compareAndTrack(
    { startLedger: 100, endLedger: 105 },
    { events: [{ id: "100-0" }] },
    { events: [{ id: "100-0" }] },
  );
  tracker.compareAndTrack(
    { startLedger: 106, endLedger: 110 },
    { events: [{ id: "106-0" }] },
    { events: [] },
  );
  tracker.compareAndTrack(
    { startLedger: 111, endLedger: 115 },
    { events: [] },
    { events: [{ id: "111-0" }] },
  );
  tracker.compareAndTrack(
    { startLedger: 116, endLedger: 120 },
    { events: [{ id: "116-0" }] },
    { events: [{ id: "116-1" }] },
  );

  assert.equal(tracker.hasDisagreement(), true);
  const summary = tracker.summary();
  assert.equal(summary.totalWindows, 4);
  assert.equal(summary.agreedWindows, 1);
  assert.equal(summary.disagreedWindows, 3);
  assert.equal(summary.disagreementRate, 0.75);
  assert.equal(summary.recentDisagreements.length, 2);
  assert.deepEqual(
    summary.recentDisagreements.map((d) => d.window.startLedger),
    [111, 116],
  );

  tracker.clear();
  assert.equal(tracker.hasDisagreement(), false);
  assert.equal(tracker.summary().totalWindows, 0);
});
// ── Unit tests for LedgerProgressTracker ───────────────────────────────────────

test("LedgerProgressTracker does not flag an up-to-date provider as stale when no events exist", () => {
  let now = 1_000;
  const tracker = new LedgerProgressTracker({ maxStaleMs: 30_000, now: () => now });

  assert.equal(tracker.snapshot(), null);

  // Initial observation with zero events -> idle, not stale
  const r1 = tracker.observe({ latestLedger: 500, eventsCount: 0 });
  assert.equal(r1.status, "idle");
  assert.equal(r1.stale, false);
  assert.equal(r1.idle, true);
  assert.equal(r1.regressed, false);
  assert.equal(r1.ledgerDelta, 0);
  assert.equal(r1.stalledMs, 0);

  // 25s later, still zero events, but ledger advanced -> idle, not stale, timer reset
  now += 25_000;
  const r2 = tracker.observe({ latestLedger: 505, eventsCount: 0 });
  assert.equal(r2.status, "idle");
  assert.equal(r2.stale, false);
  assert.equal(r2.idle, true);
  assert.equal(r2.ledgerDelta, 5);
  assert.equal(r2.stalledMs, 0);

  // Another 25s later (50s total > maxStaleMs), still zero events, ledger advanced again
  now += 25_000;
  const r3 = tracker.observe({ latestLedger: 510, eventsCount: 0 });
  assert.equal(r3.status, "idle");
  assert.equal(r3.stale, false);
  assert.equal(r3.idle, true);
  assert.equal(r3.ledgerDelta, 5);
  assert.equal(r3.stalledMs, 0);
  assert.deepEqual(tracker.snapshot(), r3);
});

test("LedgerProgressTracker flags a stale provider when latestLedger fails to advance over the bounded interval", () => {
  let now = 10_000;
  const tracker = new LedgerProgressTracker({ maxStaleMs: 60_000, now: () => now });

  const r1 = tracker.observe({ latestLedger: 1000, eventsCount: 2 });
  assert.equal(r1.status, "active");
  assert.equal(r1.stale, false);

  // Within bounded interval (59_999 ms < 60_000 ms): not stale yet
  now += 59_999;
  const r2 = tracker.observe({ latestLedger: 1000, eventsCount: 0 });
  assert.equal(r2.status, "idle");
  assert.equal(r2.stale, false);
  assert.equal(r2.stalledMs, 59_999);

  // At boundary (60_000 ms >= 60_000 ms): flagged as stale-provider
  now += 1;
  const r3 = tracker.observe({ latestLedger: 1000, eventsCount: 0 });
  assert.equal(r3.status, "stale-provider");
  assert.equal(r3.stale, true);
  assert.equal(r3.idle, true);
  assert.equal(r3.stalledMs, 60_000);
  assert.equal(r3.baselineLedger, 1000);

  // Provider recovers when latestLedger advances
  now += 5_000;
  const r4 = tracker.observe({ latestLedger: 1001, eventsCount: 1 });
  assert.equal(r4.status, "active");
  assert.equal(r4.stale, false);
  assert.equal(r4.ledgerDelta, 1);
  assert.equal(r4.stalledMs, 0);
  assert.equal(r4.baselineLedger, 1001);
});

test("LedgerProgressTracker detects regressed latestLedger without resetting stall anchor", () => {
  const tracker = new LedgerProgressTracker({ maxStaleMs: DEFAULT_MAX_LEDGER_STALL_MS });

  tracker.observe({ latestLedger: 2000, eventsCount: 0, observedAtMs: 0 });

  // Provider oscillates backwards to 1998 at t=30s
  const r1 = tracker.observe({ latestLedger: 1998, eventsCount: 0, observedAtMs: 30_000 });
  assert.equal(r1.regressed, true);
  assert.equal(r1.ledgerDelta, -2);
  assert.equal(r1.baselineLedger, 2000);
  assert.equal(r1.stale, false);
  assert.equal(r1.stalledMs, 30_000);

  // Still below 2000 at t=60s -> stale-provider
  const r2 = tracker.observe({ latestLedger: 1999, eventsCount: 0, observedAtMs: 60_000 });
  assert.equal(r2.regressed, true);
  assert.equal(r2.ledgerDelta, -1);
  assert.equal(r2.baselineLedger, 2000);
  assert.equal(r2.stale, true);
  assert.equal(r2.status, "stale-provider");
});

test("LedgerProgressTracker validates options and inputs and supports reset", () => {
  assert.throws(() => new LedgerProgressTracker({ maxStaleMs: 0 }), RangeError);
  assert.throws(() => new LedgerProgressTracker({ maxStaleMs: -100 }), RangeError);
  assert.throws(() => new LedgerProgressTracker({ maxStaleMs: NaN }), RangeError);

  const tracker = new LedgerProgressTracker({ maxStaleMs: 10_000 });
  assert.throws(
    () => tracker.observe({ latestLedger: -1 }),
    (err) => {
      assert(err instanceof RpcResponseShapeError);
      assert.equal(err.problem, "latest-ledger-invalid");
      return true;
    },
  );

  tracker.observe({ latestLedger: 100, observedAtMs: 0 });
  assert.ok(tracker.snapshot() !== null);
  tracker.reset();
  assert.equal(tracker.snapshot(), null);
});

// ── RPC egress allowlist & redirect guard tests ────────────────────────────────

test("assertAllowedRpcUrl permits allowlisted hosts and wildcard domains over HTTPS", () => {
  const opts = { allowlist: ["soroban-testnet.stellar.org", "*.rpc.example.invalid"] };
  assert.equal(
    assertAllowedRpcUrl("https://soroban-testnet.stellar.org/", opts).hostname,
    "soroban-testnet.stellar.org",
  );
  assert.equal(
    assertAllowedRpcUrl("https://eu.rpc.example.invalid/soroban", opts).hostname,
    "eu.rpc.example.invalid",
  );
});

test("assertAllowedRpcUrl rejects disallowed hosts, plain HTTP, and embedded credentials", () => {
  const opts = { allowlist: ["soroban-testnet.stellar.org"], allowLoopback: true };

  assert.throws(
    () => assertAllowedRpcUrl("https://evil.example.invalid/", opts),
    (err) => err instanceof RpcEgressError && err.problem === "host-not-allowed",
  );
  assert.throws(
    () => assertAllowedRpcUrl("http://soroban-testnet.stellar.org/", opts),
    (err) => err instanceof RpcEgressError && err.problem === "protocol-not-allowed",
  );
  assert.throws(
    () => assertAllowedRpcUrl("https://user:pass@soroban-testnet.stellar.org/", opts),
    (err) =>
      err instanceof RpcEgressError &&
      err.problem === "credentials-not-allowed" &&
      !err.message.includes("pass"),
  );
  // Loopback with embedded credentials must still be rejected
  assert.throws(
    () => assertAllowedRpcUrl("http://admin:secret@127.0.0.1:8420/", opts),
    (err) =>
      err instanceof RpcEgressError &&
      err.problem === "credentials-not-allowed" &&
      !err.message.includes("secret"),
  );
});

test("assertAllowedRpcUrl retains credential-free loopback exception for mock mode", () => {
  const opts = { allowlist: ["soroban-testnet.stellar.org"], allowLoopback: true };
  assert.equal(assertAllowedRpcUrl("http://127.0.0.1:8420/", opts).hostname, "127.0.0.1");
  assert.equal(assertAllowedRpcUrl("http://localhost:8420/rpc", opts).hostname, "localhost");
  assert.equal(assertAllowedRpcUrl("http://[::1]:8420/", opts).hostname, "[::1]");
});

test("createEgressGuardedFetch validates redirect destinations and blocks disallowed hops", async () => {
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(String(url));
    if (String(url) === "https://rpc.example.invalid/v1") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://mirror.example.invalid/v1" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  // Allowed redirect succeeds
  const guardedOk = createEgressGuardedFetch({
    allowlist: ["rpc.example.invalid", "mirror.example.invalid"],
    fetchImpl: fakeFetch,
  });
  const res = await guardedOk("https://rpc.example.invalid/v1");
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [
    "https://rpc.example.invalid/v1",
    "https://mirror.example.invalid/v1",
  ]);

  // Redirect to non-allowlisted destination is blocked before second request
  const blockedCalls = [];
  const guardedBlocked = createEgressGuardedFetch({
    allowlist: ["rpc.example.invalid"],
    fetchImpl: async (url) => {
      blockedCalls.push(String(url));
      return new Response(null, {
        status: 307,
        headers: { location: "https://attacker.example.invalid/steal" },
      });
    },
  });
  await assert.rejects(
    () => guardedBlocked("https://rpc.example.invalid/v1"),
    (err) => err instanceof RpcEgressError && err.problem === "redirect-disallowed",
  );
  assert.deepEqual(blockedCalls, ["https://rpc.example.invalid/v1"]);

  // Redirect loop exceeding maxRedirects is rejected
  const guardedLoop = createEgressGuardedFetch({
    allowlist: ["rpc.example.invalid"],
    maxRedirects: 2,
    fetchImpl: async () =>
      new Response(null, { status: 302, headers: { location: "https://rpc.example.invalid/v1" } }),
  });
  await assert.rejects(
    () => guardedLoop("https://rpc.example.invalid/v1"),
    (err) => err instanceof RpcEgressError && err.problem === "redirect-limit-exceeded",
  );

  // Relative redirect to disallowed credentialed target is rejected
  assert.throws(
    () => validateRpcRedirect("https://rpc.example.invalid/a", "https://u:p@rpc.example.invalid/b", { allowlist: ["rpc.example.invalid"] }),
    (err) => err instanceof RpcEgressError && err.problem === "credentials-not-allowed",
  );
});

test("createRpcServer & createRpcEgressFetch enforce configured allowlist with mock loopback", () => {
  const baseConfig = {
    marketContractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
    squadContractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
    marketContractVersion: "v1",
    squadContractVersion: "v1",
    rpcUrl: "https://evil.example.invalid",
    rpcEgressAllowlist: ["soroban-testnet.stellar.org"],
    horizonUrl: "https://horizon-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
    explorerBaseUrl: "https://stellar.expert/explorer",
  };

  assert.throws(
    () => createRpcServer(baseConfig),
    (err) => err instanceof RpcEgressError && err.problem === "host-not-allowed",
  );

  const mockConfig = {
    ...baseConfig,
    rpcUrl: "http://127.0.0.1:8420",
    allowLoopbackRpc: true,
  };
  const server = createRpcServer(mockConfig);
  assert.ok(server);
  assert.equal(typeof createRpcEgressFetch(mockConfig), "function");

});
