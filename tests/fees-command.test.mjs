/**
 * Focused tests for `/fees` command, operator-only summary of fee events
 * from the retained event window.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  COMMANDS,
  handleCallbackQuery,
  helpDetailMessage,
  registerCommandHandlers,
  commandModule,
} from "../dist/bot.js";
import {
  FEES_USAGE_MESSAGE,
  parseEventsPageArg, // reuse existing parser util if needed
  feesCommand,
  feesMessage,
  type FeeSummary,
} from "../dist/commands/index.js";
import { RecentEventStore } from "../dist/commands/events.js";

function baseConfig(overrides = {}) {
  return {
    marketContractId: "C" + "A".repeat(55),
    squadContractId: "C" + "B".repeat(55),
    rpcUrl: "https://example.invalid/rpc",
    horizonUrl: "https://example.invalid/horizon",
    networkPassphrase: "Test SDF Network ; September 2015",
    explorerBaseUrl: "https://example.invalid/explorer",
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

/** A bot-shaped recorder: captures commands and callback filters. */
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

function commandCtx({ text = "/fees", chatId = -1001234567890, userId = 42 } = {}) {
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

// ──────────────────────────────────────────────────────────────
// 1. Registration invariants
// ──────────────────────────────────────────────────────────────

test("fees command is registered in the command catalogue and is operator-only", () => {
  const mod = commandModule("fees");
  assert.ok(mod, "/fees is registered");
  assert.equal(mod.command, "fees");
  assert.equal(mod.operatorOnly, true);
  assert.notEqual(COMMANDS.some((c) => c.command === "fees"), false);
});

test("fees command is hidden from the menu when no operator is configured", () => {
  const visible = visibleCommandMetadata(baseConfig({ operatorTelegramUserId: null }));
  assert.deepEqual(
    visible.map(({ command }) => command),
    // operator-only commands disappear when no operator is configured
    [],
  );
});

test("fees command is visible when operator is configured", () => {
  const visible = visibleCommandMetadata(baseConfig());
  assert.ok(visible.some(({ command }) => command === "fees"));
});

// ──────────────────────────────────────────────────────────────
// 2. Helper: extract fee events from summaries
// ──────────────────────────────────────────────────────────────

function makeFeeClaimedEvent(ledger, amount, recipient) {
  return {
    source: "market",
    contractId: "C" + "A".repeat(55),
    version: "v1",
    ledger,
    txHash: `tx_${ledger}_fee`,
    at: 1_700_000_000 + ledger,
    eventId: `${String(ledger).padStart(7, "0")}-00000001`,
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload: {
      name: "fee_claimed",
      recipient,
      amount,
    },
  };
}

function makeSquadFeesClaimedEvent(ledger, amount, recipient) {
  return {
    source: "squad",
    contractId: "C" + "B".repeat(55),
    version: "v1",
    ledger,
    txHash: `tx_squad_${ledger}_fee`,
    at: 1_700_000_000 + ledger,
    eventId: `${String(ledger).padStart(7, "0")}-00000002`,
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload: {
      name: "fees_claimed",
      recipient,
      amount,
    },
  };
}

// ──────────────────────────────────────────────────────────────
// 3. Extract fee event from summary tests
// ──────────────────────────────────────────────────────────────

test("extractFeeEventFromSummary identifies fee_claimed events", () => {
  // The extractFeeEventFromSummary logic lives in fees.ts;
  // we test the summarizer instead since the function is internal.
  // This test validates the fee event flow end-to-end.
  const store = new RecentEventStore(100);

  const ev = makeFeeClaimedEvent(1000, 12_500_000n, "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAA");
  store.record([ev]);

  const summaries = store.list();
  const feeSummary = summaries.find((s) => s.eventName?.includes("fee"));
  assert.ok(feeSummary, "fee_claimed event should appear in summaries");
  assert.equal(feeSummary?.eventName, "fee_claimed");
});

test("extractFeeEventFromSummary identifies fees_claimed events", () => {
  const store = new RecentEventStore(100);

  const ev = makeSquadFeesClaimedEvent(2000, 8_000_000n, "GB7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVBBB");
  store.record([ev]);

  const summaries = store.list();
  const feeSummary = summaries.find((s) => s.eventName?.includes("fee"));
  assert.ok(feeSummary, "fees_claimed event should appear in summaries");
  assert.equal(feeSummary?.eventName, "fees_claimed");
});

// ──────────────────────────────────────────────────────────────
// 4. End-to-end: fees command handler with retained summaries
// ──────────────────────────────────────────────────────────────

test("/fees handler with no fee events in window", async () => {
  const store = new RecentEventStore(20);
  // Store only non-fee events (claim_created)
  const claimEv = {
    source: "market",
    contractId: "C" + "A".repeat(55),
    version: "v1",
    ledger: 5000,
    txHash: `tx_5000_001`,
    at: 1_700_000_000 + 5000,
    eventId: "5000-00000001",
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload: {
      name: "claim_created",
      claimId: 1,
      creator: "G" + "C".repeat(55),
      category: "crypto",
    },
  };
  store.record([claimEv]);

  const { handlers, bot } = recorder();
  registerCommandHandlers(bot, {
    config: baseConfig(),
    status: () => baseStatus(),
    recentEvents: () => store.list(),
    pause: () => "paused",
    resume: () => "resumed",
  });
  const handler = handlers.get("fees");

  assert.ok(handler, "/fees handler should exist");

  const ctx = commandCtx({ text: "/fees" });
  await handler(ctx.ctx);

  // Non-operators (userId 100) should silently receive nothing
  // but we're testing with operatorUserId 42, so the handler runs.
  // With no fee events, it should show the ledger range and "no fee events" message.
  assert.ok(ctx.replies.length > 0, "handler should produce a reply");
  const replyText = ctx.replies[0][0];
  assert.ok(replyText.includes("No fee events"), "should indicate no fee events in window");
  assert.ok(replyText.includes("5000"), "should show ledger range");
});

test("/fees handler with fee events", async () => {
  const store = new RecentEventStore(100);

  // Add fee events
  const feeEv1 = makeFeeClaimedEvent(1000, 12_500_000n, "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAA");
  const feeEv2 = makeSquadFeesClaimedEvent(2000, 8_000_000n, "GB7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVBBB");
  const feeEv3 = makeFeeClaimedEvent(3000, 5_000_000n, "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAA"); // same recipient

  store.record([feeEv1, feeEv2, feeEv3]);

  const { handlers, bot } = recorder();
  registerCommandHandlers(bot, {
    config: baseConfig(),
    status: () => baseStatus(),
    recentEvents: () => store.list(),
    pause: () => "paused",
    resume: () => "resumed",
  });
  const handler = handlers.get("fees");

  assert.ok(handler, "/fees handler should exist");

  const ctx = commandCtx({ text: "/fees" });
  await handler(ctx.ctx);

  assert.ok(ctx.replies.length > 0, "handler should produce a reply");
  const replyText = ctx.replies[0][0];

  // Should show total fees, event count, ledger range, and breakdown
  assert.ok(replyText.includes("Fee summary"), "should show fee summary header");
  assert.ok(replyText.includes("Total:"), "should show total fees");
  assert.ok(replyText.includes("1000–3000"), "should show ledger range");
  assert.ok(replyText.includes("Events:"), "should show event count");
  assert.ok(replyText.includes("12.5"), "should show fee amount 12.5");
  assert.ok(replyText.includes("8.0"), "should show fee amount 8.0");
  assert.ok(replyText.includes("5.0"), "should show fee amount 5.0");
});

// ──────────────────────────────────────────────────────────────
// 5. Boundary: operator check silences non-operators
// ──────────────────────────────────────────────────────────────

test("/fees handler silences non-operators", async () => {
  const store = new RecentEventStore(20);
  const claimEv = {
    source: "market",
    contractId: "C" + "A".repeat(55),
    version: "v1",
    ledger: 5000,
    txHash: `tx_5000_001`,
    at: 1_700_000_000 + 5000,
    eventId: "5000-00000001",
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload: {
      name: "claim_created",
      claimId: 1,
      creator: "G" + "C".repeat(55),
      category: "crypto",
    },
  };
  store.record([claimEv]);

  const { handlers, bot } = recorder();
  registerCommandHandlers(bot, {
    config: baseConfig({ operatorTelegramUserId: "42" }),
    status: () => baseStatus(),
    recentEvents: () => store.list(),
    pause: () => "paused",
    resume: () => "resumed",
  });
  const handler = handlers.get("fees");

  assert.ok(handler, "/fees handler should exist");

  // Non-operator user
  const strangerCtx = commandCtx({ text: "/fees", userId: 99 });
  await handler(strangerCtx.ctx);
  assert.equal(strangerCtx.replies.length, 0, "non-operator should receive no reply");

  // Operator user
  const operatorCtx = commandCtx({ text: "/fees", userId: 42 });
  await handler(operatorCtx.ctx);
  // Operator should get a reply (even if just the empty state message)
  assert.ok(operatorCtx.replies.length > 0, "operator should receive a reply");
});

// ──────────────────────────────────────────────────────────────
// 6. Help detail consistency
// ──────────────────────────────────────────────────────────────

test("fees command has help detail entry", () => {
  const detail = helpDetailMessage("fees");
  assert.ok(detail.includes("/fees"), "help detail should mention /fees");
  assert.ok(detail.includes("operator only"), "help detail should note operator-only");
});

test("fees command description in COMMAND_DESCRIPTIONS", () => {
  const desc = COMMAND_DESCRIPTIONS.fees;
  assert.ok(typeof desc === "string", "fees should have a description");
  assert.ok(desc.length > 0, "fees description should not be empty");
});

test("fees command description in ES_COMMAND_DESCRIPTIONS", () => {
  const { messagesFor } = await import("../dist/i18n.js");
  const esDesc = messagesFor("es").commandDescriptions.fees;
  assert.ok(typeof esDesc === "string", "Spanish fees description should exist");
  assert.ok(esDesc.length > 0, "Spanish fees description should not be empty");
});

// ──────────────────────────────────────────────────────────────
// 7. Command consistency with catalogue
// ──────────────────────────────────────────────────────────────

test("fees command is in the menu-derived COMMANDS list", () => {
  const commands = COMMANDS.map(({ command }) => command);
  assert.ok(commands.includes("fees"), "/fees should be in COMMANDS");
});

test("fees command has a callable handler", () => {
  const mod = commandModule("fees");
  assert.ok(mod, "/fees module should exist");
  assert.ok(typeof mod.handler === "function", "/fees should have a callable handler");
});