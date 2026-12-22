/**
 * Focused tests for `/activity`: command registration and allowlist gating,
 * rendering the activity summary for retained canonical events, empty-window
 * boundary behavior, and per-chat command rate limiting.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  COMMANDS,
  RecentEventStore,
  helpDetailMessage,
  registerCommandHandlers,
} from "../dist/bot.js";
import { commandModule } from "../dist/commands/index.js";
import { CommandRateLimiter } from "../dist/commands/rate-limit.js";

function baseConfig(overrides = {}) {
  return {
    marketContractId: "C" + "A".repeat(55),
    squadContractId: "C" + "B".repeat(55),
    rpcUrl: "https://example.invalid/rpc",
    horizonUrl: "https://example.invalid/horizon",
    networkPassphrase: "Test SDF Network ; September 2015",
    explorerBaseUrl: "https://stellar.expert/explorer",
    botToken: "123456789:TEST-ONLY-TOKEN-NEVER-USE",
    chatId: "-1001234567890",
    allowedChatIds: [],
    operatorTelegramUserId: "42",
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

function baseStatus(overrides = {}) {
  return {
    running: true,
    paused: false,
    stopping: false,
    startedAt: 1,
    cycles: 1,
    lastPollAt: 1000,
    lastSuccessAt: 1000,
    latestLedger: 5000,
    oldestLedger: 4000,
    notificationsSent: 0,
    notificationsFailed: 0,
    notificationsDropped: 0,
    eventsSkipped: 0,
    eventsDeduplicated: 0,
    pagesScanned: 1,
    emptyPages: 0,
    lastCyclePages: 1,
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

function decodedEvent(ledger, at, payload, source = "market") {
  return {
    source,
    contractId: source === "market" ? "C" + "A".repeat(55) : "C" + "B".repeat(55),
    version: "v1",
    ledger,
    txHash: `tx_${ledger}`,
    at,
    eventId: `${String(ledger).padStart(7, "0")}-0000000001`,
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload,
  };
}

function sampleStore() {
  const store = new RecentEventStore(20);
  store.record([
    decodedEvent(100, 1000, {
      name: "claim_created",
      claimId: 1,
      creator: "G" + "C".repeat(55),
      category: "crypto",
    }),
    decodedEvent(101, 2000, {
      name: "claim_challenged",
      claimId: 1,
      challenger: "G" + "D".repeat(55),
      stake: 100n,
    }),
    decodedEvent(102, 3000, {
      name: "claim_resolved",
      claimId: 1,
      winnerSide: 1,
      summary: "resolved",
      confidence: 80,
      evidenceHash: "hash",
    }),
    decodedEvent(
      103,
      4000,
      {
        name: "deposited",
        marketId: 5,
        side: 1,
        participant: "G" + "E".repeat(55),
        amount: 500n,
        shares: 500n,
      },
      "squad",
    ),
    decodedEvent(
      104,
      5000,
      {
        name: "withdrawn",
        marketId: 5,
        side: 1,
        participant: "G" + "E".repeat(55),
        amount: 200n,
      },
      "squad",
    ),
    decodedEvent(105, 5500, {
      name: "fee_claimed",
      recipient: "G" + "F".repeat(55),
      amount: 10n,
    }),
  ]);
  return store;
}

function recorder() {
  const handlers = new Map();
  return {
    handlers,
    bot: {
      command: (name, handler) => handlers.set(name, handler),
      callbackQuery: () => {},
    },
  };
}

function commandCtx({ text = "/activity", chatId = -1001234567890, userId = 100 } = {}) {
  const replies = [];
  return {
    replies,
    ctx: {
      from: { id: userId },
      chat: { id: chatId },
      message: { text },
      update: { update_id: 1 },
      reply: async (...args) => replies.push(args),
    },
  };
}

test("activity command is registered, advertised, allowlisted, and documented", () => {
  const mod = commandModule("activity");
  assert.ok(mod);
  assert.equal(mod.command, "activity");
  assert.equal(mod.chatAllowlist, true);
  assert.notEqual(mod.operatorOnly, true);
  assert.ok(COMMANDS.some((c) => c.command === "activity"));
  assert.match(helpDetailMessage("activity"), /\/activity/);
});

test("/activity renders the retained window counts and volumes", async () => {
  const store = sampleStore();
  const rec = recorder();
  registerCommandHandlers(rec.bot, {
    config: baseConfig(),
    status: () => baseStatus(),
    recentEvents: () => store.list(),
    pause: () => "paused",
    resume: () => "resumed",
  });

  const handler = rec.handlers.get("activity");
  assert.ok(handler);
  const call = commandCtx();
  await handler(call.ctx);

  assert.equal(call.replies.length, 1);
  const text = call.replies[0][0];
  assert.match(text, /Window: 1000 — 5500/);
  assert.match(text, /Claims created: 1/);
  assert.match(text, /Claims challenged: 1/);
  assert.match(text, /Claims resolved: 1/);
  assert.match(text, /Squad deposits: 1/);
  assert.match(text, /Squad withdrawals: 1/);
  assert.match(text, /Other events: 1/);
  assert.ok(text.includes("Total stake: 0\\.0000100"));
  assert.ok(text.includes("Total deposit volume: 0\\.0000500"));
  assert.equal(call.replies[0][1].parse_mode, "MarkdownV2");
});

test("/activity renders an empty retained window with zero counts", async () => {
  const rec = recorder();
  registerCommandHandlers(rec.bot, {
    config: baseConfig(),
    status: () => baseStatus(),
    recentEvents: () => [],
    pause: () => "paused",
    resume: () => "resumed",
  });

  const handler = rec.handlers.get("activity");
  const call = commandCtx();
  await handler(call.ctx);

  assert.equal(call.replies.length, 1);
  const text = call.replies[0][0];
  assert.match(text, /Window: 0 — 0/);
  assert.match(text, /Claims created: 0/);
  assert.match(text, /Squad deposits: 0/);
  assert.match(text, /Other events: 0/);
});

test("/activity enforces ALLOWED_CHAT_IDS", async () => {
  const store = sampleStore();
  const rec = recorder();
  registerCommandHandlers(rec.bot, {
    config: baseConfig({ allowedChatIds: ["-100999"] }),
    status: () => baseStatus(),
    recentEvents: () => store.list(),
    pause: () => "paused",
    resume: () => "resumed",
  });

  const handler = rec.handlers.get("activity");

  const denied = commandCtx({ chatId: -100111 });
  await handler(denied.ctx);
  assert.equal(denied.replies.length, 0);

  const allowed = commandCtx({ chatId: -100999 });
  await handler(allowed.ctx);
  assert.equal(allowed.replies.length, 1);
  assert.match(allowed.replies[0][0], /Claims created: 1/);
});

test("/activity is rate limited per chat and resumes after refill", async () => {
  const store = sampleStore();
  const rec = recorder();
  let now = 1_000;
  const rateLimiter = new CommandRateLimiter({
    capacity: 1,
    refillMs: 10_000,
    now: () => now,
  });
  registerCommandHandlers(rec.bot, {
    config: baseConfig(),
    status: () => baseStatus(),
    recentEvents: () => store.list(),
    pause: () => "paused",
    resume: () => "resumed",
    rateLimiter,
    now: () => now,
  });

  const handler = rec.handlers.get("activity");

  const first = commandCtx({ userId: 555, chatId: -1001234567890 });
  await handler(first.ctx);
  assert.equal(first.replies.length, 1);

  const limited = commandCtx({ userId: 555, chatId: -1001234567890 });
  await handler(limited.ctx);
  assert.equal(limited.replies.length, 0);

  now += 10_000;
  const refilled = commandCtx({ userId: 555, chatId: -1001234567890 });
  await handler(refilled.ctx);
  assert.equal(refilled.replies.length, 1);
});
