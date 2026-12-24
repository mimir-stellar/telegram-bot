/**
 * Drives `/status`, `/health` and `/events` through the command registry with
 * fake Telegram contexts, a synthetic config and fake poller state. No real
 * Telegram token, RPC or filesystem state is used.
 *
 * Each command is covered for: allowlist rejection (silent), the empty state
 * (cold start / nothing observed) and a populated reply.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { RecentEventStore, registerCommandHandlers } from "../dist/bot.js";
import { commandModule } from "../dist/commands/index.js";

const MARKET_ID = "C" + "A".repeat(55);
const SQUAD_ID = "C" + "B".repeat(55);
const ALLOWED_CHAT = -1001234567890;
const OTHER_CHAT = -1009999999999;
const NOW = 1_700_000_000_000;

function fakeConfig(overrides = {}) {
  return {
    marketContractId: MARKET_ID,
    squadContractId: SQUAD_ID,
    rpcUrl: "https://example.invalid/rpc",
    horizonUrl: "https://example.invalid/horizon",
    networkPassphrase: "Test SDF Network ; September 2015",
    explorerBaseUrl: "https://stellar.expert/explorer",
    botToken: "123456789" + ":TEST-ONLY-TOKEN-NEVER-USE",
    chatIds: [String(ALLOWED_CHAT)],
    allowedChatIds: [String(ALLOWED_CHAT)],
    operatorTelegramUserId: null,
    pollIntervalMs: 30_000,
    startLookbackLedgers: 60,
    cursorFile: "/tmp/unused-cursor.json",
    maxNotificationsPerCycle: 20,
    healthHost: "127.0.0.1",
    healthPort: 0,
    healthStaleMs: 90_000,
    channelPreviewMode: false,
    ...overrides,
  };
}

/** Poller state right after start: nothing scanned, no cursor, no events. */
function coldStatus(overrides = {}) {
  return {
    running: true,
    paused: false,
    stopping: false,
    startedAt: NOW,
    cycles: 0,
    lastPollAt: null,
    lastSuccessAt: null,
    latestLedger: null,
    oldestLedger: null,
    notificationsSent: 0,
    notificationsFailed: 0,
    notificationsDropped: 0,
    eventsSkipped: 0,
    eventsDeduplicated: 0,
    pagesScanned: 0,
    emptyPages: 0,
    lastCyclePages: 0,
    lastCycleEmptyPages: 0,
    consecutiveFailures: 0,
    lastError: null,
    chainClockAt: null,
    cursorRewinds: 0,
    restartGaps: 0,
    lastRestartGap: null,
    targets: [],
    ...overrides,
  };
}

function marketEvent(ledger, claimId) {
  return {
    source: "market",
    contractId: MARKET_ID,
    version: "v1",
    ledger,
    txHash: `tx_${ledger}_${claimId}`,
    at: 1_700_000_000 + ledger,
    eventId: `${String(ledger).padStart(7, "0")}-0000000001`,
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload: {
      name: "claim_created",
      claimId,
      creator: "G" + "C".repeat(55),
      category: "crypto",
    },
  };
}

/** Poller state after a few healthy cycles with one observed event. */
function populatedStatus(overrides = {}) {
  const last = marketEvent(4990, 7);
  return coldStatus({
    cycles: 12,
    lastPollAt: NOW - 5_000,
    lastSuccessAt: NOW - 5_000,
    latestLedger: 5000,
    oldestLedger: 4000,
    chainClockAt: NOW - 5_000,
    notificationsSent: 3,
    notificationsFailed: 1,
    eventsSkipped: 2,
    pagesScanned: 24,
    emptyPages: 20,
    lastCyclePages: 2,
    lastCycleEmptyPages: 1,
    targets: [
      {
        source: "market",
        contractId: MARKET_ID,
        version: "v1",
        cursor: "0000004990-0000000001",
        lastEventLedger: 4990,
        lastEvent: last,
        lastError: null,
        cursorStalled: false,
        cyclesWithoutAdvance: 0,
        gapLedgers: 0,
        cursorResetAt: null,
        cursorUnreadable: false,
      },
    ],
    ...overrides,
  });
}

/** Register every command against a recording registrar and return the handlers. */
function registry(deps) {
  const handlers = new Map();
  registerCommandHandlers(
    {
      command: (name, handler) => handlers.set(name, handler),
      callbackQuery: () => {},
      on: () => {},
    },
    {
      pause: () => "paused",
      resume: () => "resumed",
      ...deps,
    },
  );
  return handlers;
}

function fakeCtx({ text, chatId = ALLOWED_CHAT, userId = 100 }) {
  const replies = [];
  return {
    replies,
    ctx: {
      from: { id: userId, is_bot: false, first_name: "Tester" },
      chat: { id: chatId, type: "supergroup" },
      message: { text },
      update: { update_id: 1 },
      reply: async (...args) => {
        replies.push(args);
        return {};
      },
    },
  };
}

async function run(handlers, command, opts = {}) {
  const handler = handlers.get(command);
  assert.ok(handler, `/${command} should be registered`);
  const { ctx, replies } = fakeCtx({ text: `/${command}`, ...opts });
  await handler(ctx);
  return replies;
}

function assertMarkdownReply(reply) {
  assert.equal(reply[1].parse_mode, "MarkdownV2");
  assert.deepEqual(reply[1].link_preview_options, { is_disabled: true });
}

/** Silence the /status latency log line so test output stays readable. */
function quietInfo(t) {
  const original = console.info;
  console.info = () => {};
  t.after(() => {
    console.info = original;
  });
}

// ── registry wiring ─────────────────────────────────────────────────────────

test("status, health and events are allowlist-gated, public registry commands", () => {
  for (const name of ["status", "health", "events"]) {
    const mod = commandModule(name);
    assert.ok(mod, `/${name} module exists`);
    assert.equal(mod.chatAllowlist, true, `/${name} is allowlist-gated`);
    assert.notEqual(mod.operatorOnly, true, `/${name} is not operator-only`);
  }
});

// ── allowlist rejection ─────────────────────────────────────────────────────

for (const command of ["status", "health", "events"]) {
  test(`/${command} is silently ignored in a chat outside ALLOWED_CHAT_IDS`, async (t) => {
    quietInfo(t);
    let statusReads = 0;
    let eventReads = 0;
    const handlers = registry({
      config: fakeConfig(),
      status: () => {
        statusReads += 1;
        return populatedStatus();
      },
      recentEvents: () => {
        eventReads += 1;
        return [];
      },
    });

    const replies = await run(handlers, command, { chatId: OTHER_CHAT });

    assert.equal(replies.length, 0, "no reply leaks that the command exists");
    assert.equal(statusReads, 0, "poller state is not read for a rejected chat");
    assert.equal(eventReads, 0, "retained events are not read for a rejected chat");
  });

  test(`/${command} answers an allowed chat`, async (t) => {
    quietInfo(t);
    const handlers = registry({
      config: fakeConfig(),
      status: () => populatedStatus(),
      recentEvents: () => [],
    });
    const replies = await run(handlers, command);
    assert.equal(replies.length, 1);
    assertMarkdownReply(replies[0]);
  });
}

test("an empty ALLOWED_CHAT_IDS leaves the three commands open to any chat", async (t) => {
  quietInfo(t);
  const handlers = registry({
    config: fakeConfig({ allowedChatIds: [] }),
    status: () => coldStatus(),
    recentEvents: () => [],
  });
  for (const command of ["status", "health", "events"]) {
    const replies = await run(handlers, command, { chatId: OTHER_CHAT });
    assert.equal(replies.length, 1, `/${command} replies when no allowlist is set`);
  }
});

// ── /status ─────────────────────────────────────────────────────────────────

test("/status reports a cold start honestly", async (t) => {
  quietInfo(t);
  const handlers = registry({ config: fakeConfig(), status: () => coldStatus() });

  const [reply] = await run(handlers, "status");
  const text = reply[0];

  assert.match(text, /^\*Status\* — running on Stellar testnet/);
  assert.ok(text.includes("Chain tip: unknown"));
  assert.ok(text.includes("RPC retains from ledger: unknown"));
  assert.ok(text.includes("last poll never"));
  assert.ok(text.includes("Cycles: 0 · sent 0 · failed sends 0 · skipped 0 · deduped 0"));
  assert.ok(text.trimEnd().endsWith("*Watching*"), "no targets listed before the first scan");
  assert.doesNotMatch(text, /Last error/);
  assert.doesNotMatch(text, /TEST-ONLY-TOKEN/);
});

test("/status renders populated poller state per watched contract", async (t) => {
  quietInfo(t);
  const handlers = registry({ config: fakeConfig(), status: () => populatedStatus() });

  const [reply] = await run(handlers, "status");
  const text = reply[0];

  assert.ok(text.includes("Chain tip: 5000"));
  assert.ok(text.includes("RPC retains from ledger: 4000"));
  assert.ok(text.includes("Cycles: 12 · sent 3 · failed sends 1 · skipped 2"));
  assert.ok(text.includes("RPC pages: 24 total · 20 empty · last cycle 1/2 empty"));
  assert.ok(text.includes(`· mimir\\-market \\(v1\\) \`${MARKET_ID}\``));
  assert.ok(text.includes("  last event ledger: 4990"));
  assert.ok(text.includes("  cursor: `0000004990-0000000001`"));
  assert.doesNotMatch(text, /TEST-ONLY-TOKEN/);
});

test("/status surfaces the last error and consecutive failures", async (t) => {
  quietInfo(t);
  const handlers = registry({
    config: fakeConfig(),
    status: () =>
      populatedStatus({
        consecutiveFailures: 3,
        lastError: { at: Date.now(), message: "RPC timeout (504)" },
      }),
  });

  const [reply] = await run(handlers, "status");

  assert.match(reply[0], /Last error \\\(\d+s ago\\\): RPC timeout \\\(504\\\)/);
  assert.ok(reply[0].includes("Consecutive failed cycles: 3"));
});

// ── /health ─────────────────────────────────────────────────────────────────

test("/health on a fresh poller reports no chain data yet", async () => {
  const handlers = registry({ config: fakeConfig(), status: () => coldStatus({ startedAt: Date.now() }) });

  const [reply] = await run(handlers, "health");
  const text = reply[0];

  assert.match(text, /^\*Health\* — [A-Z]+ on Stellar testnet/);
  assert.ok(text.includes("Poller: running"));
  assert.ok(text.includes("Last successful poll: never"));
  assert.ok(text.includes("Chain tip: unknown"));
  assert.ok(text.trimEnd().includes("*Watched Contracts*\n\nConfig: `"), "no targets, then the config line");
  assert.doesNotMatch(text, /TEST-ONLY-TOKEN/);
});

test("/health renders a healthy, populated poller", async () => {
  const now = Date.now();
  const handlers = registry({
    config: fakeConfig(),
    status: () =>
      populatedStatus({
        startedAt: now - 60_000,
        lastPollAt: now,
        lastSuccessAt: now,
        chainClockAt: now,
      }),
  });

  const [reply] = await run(handlers, "health");
  const text = reply[0];

  assert.ok(text.includes("*Health* — OK on Stellar testnet"));
  assert.ok(text.includes("Status: `ok` \\(ok\\)"));
  assert.ok(text.includes("Chain tip: 5000"));
  assert.ok(text.includes("Notifications: sent 3 · failed 1 · skipped 2"));
  assert.ok(text.includes(`· mimir\\-market \`${MARKET_ID}\``));
  assert.ok(text.includes("  last event ledger: 4990"));
  assert.doesNotMatch(text, /TEST-ONLY-TOKEN/);
  assert.doesNotMatch(text, new RegExp(String(ALLOWED_CHAT)), "chat ids are never echoed");
});

test("/health flags a degraded poller as needing action", async () => {
  const now = Date.now();
  const handlers = registry({
    config: fakeConfig(),
    status: () =>
      populatedStatus({
        startedAt: now - 600_000,
        lastPollAt: now,
        lastSuccessAt: now - 600_000,
        consecutiveFailures: 5,
        lastError: { at: now, message: "RPC endpoint timeout (504)" },
      }),
  });

  const [reply] = await run(handlers, "health");
  const text = reply[0];

  assert.ok(text.includes("action required"));
  assert.ok(text.includes("consecutive failures: 5"));
  assert.ok(text.includes("RPC endpoint timeout \\(504\\)"));
});

// ── /events ─────────────────────────────────────────────────────────────────

test("/events with no retained events replies with the empty state", async () => {
  const store = new RecentEventStore(10);
  const handlers = registry({
    config: fakeConfig(),
    status: () => coldStatus(),
    recentEvents: () => store.list(),
  });

  const [reply] = await run(handlers, "events");

  assert.equal(
    reply[0],
    "*Recent events* — Stellar testnet\n\nNo recent events have been observed since this process started\\.",
  );
  assert.equal(reply[1].reply_markup, undefined, "no pagination keyboard for an empty list");
});

test("/events without a retained store falls back to poller lastEvent, empty when none", async () => {
  const handlers = registry({ config: fakeConfig(), status: () => coldStatus() });
  const [reply] = await run(handlers, "events");
  assert.match(reply[0], /No recent events have been observed/);
});

test("/events lists retained events newest-first", async () => {
  const store = new RecentEventStore(10);
  store.record([marketEvent(1001, 1), marketEvent(1003, 3), marketEvent(1002, 2)]);
  const handlers = registry({
    config: fakeConfig(),
    status: () => populatedStatus(),
    recentEvents: () => store.list(),
  });

  const [reply] = await run(handlers, "events");
  const lines = reply[0].split("\n");

  assert.equal(lines[0], "*Recent events* — Stellar testnet \\(page 1/1, 3 retained\\)");
  assert.equal(lines.length, 5);
  assert.match(lines[2], /ledger 1003/);
  assert.match(lines[3], /ledger 1002/);
  assert.match(lines[4], /ledger 1001/);
  assert.ok(lines[2].includes("*mimir\\-market* `claim\\_created`"));
  assert.ok(lines[2].includes("claim \\#3 \\(crypto\\)"));
  assert.equal(reply[1].reply_markup, undefined, "a single page has no keyboard");
});

test("/events falls back to each target's last observed event when no store is wired", async () => {
  const handlers = registry({ config: fakeConfig(), status: () => populatedStatus() });
  const [reply] = await run(handlers, "events");
  assert.match(reply[0], /\(page 1\/1, 1 retained\\\)/);
  assert.match(reply[0], /ledger 4990/);
});

test("/events rejects an invalid page argument with the usage message", async () => {
  const handlers = registry({
    config: fakeConfig(),
    status: () => populatedStatus(),
    recentEvents: () => [],
  });
  const { ctx, replies } = fakeCtx({ text: "/events ../etc/passwd" });
  await handlers.get("events")(ctx);
  assert.equal(replies.length, 1);
  assert.match(replies[0][0], /\*Usage:\* `\/events \[page\]`/);
});
