/**
 * Focused tests for `/participants`: registration and allowlist gating,
 * unique per-role counts over the retained window, the stated window,
 * never printing addresses (full or shortened), eviction at the window
 * boundary, and the empty-window reply.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  COMMANDS,
  RecentEventStore,
  helpDetailMessage,
  participantsCommandMessage,
  participantsWindow,
  registerCommandHandlers,
} from "../dist/bot.js";
import { commandModule } from "../dist/commands/index.js";
import { shortAddress } from "../dist/stellar/decode.js";

const CREATOR = "G" + "C".repeat(55);
const CHALLENGER = "G" + "D".repeat(55);
const DEPOSITOR = "G" + "E".repeat(55);
const CAPTAIN = "G" + "H".repeat(55);
const FEE_RECIPIENT = "G" + "F".repeat(55);
const ALL_ADDRESSES = [CREATOR, CHALLENGER, DEPOSITOR, CAPTAIN, FEE_RECIPIENT];

function baseConfig(overrides = {}) {
  return {
    marketContractId: "C" + "A".repeat(55),
    squadContractId: "C" + "B".repeat(55),
    rpcUrl: "https://example.invalid/rpc",
    horizonUrl: "https://example.invalid/horizon",
    networkPassphrase: "Test SDF Network ; September 2015",
    explorerBaseUrl: "https://stellar.expert/explorer",
    botToken: "123456789" + ":TEST-ONLY-TOKEN-NEVER-USE",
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

function baseStatus() {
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

// 2026-12-01T00:00:00Z
const T0 = 1_796_083_200;

function sampleEvents() {
  return [
    decodedEvent(100, T0, { name: "claim_created", claimId: 1, creator: CREATOR, category: "crypto" }),
    // Same creator twice: counted once.
    decodedEvent(101, T0 + 60, { name: "claim_created", claimId: 2, creator: CREATOR, category: "sports" }),
    decodedEvent(102, T0 + 120, { name: "claim_challenged", claimId: 1, challenger: CHALLENGER, stake: 100n }),
    decodedEvent(103, T0 + 180, { name: "market_created", marketId: 5, captain: CAPTAIN, deadline: T0 + 9999 }, "squad"),
    decodedEvent(104, T0 + 240, { name: "deposited", marketId: 5, side: 1, participant: DEPOSITOR, amount: 500n, shares: 500n }, "squad"),
    // A second deposit from the same address is still one depositor.
    decodedEvent(105, T0 + 300, { name: "deposited", marketId: 5, side: 2, participant: DEPOSITOR, amount: 50n, shares: 50n }, "squad"),
    // The challenger later claims a squad payout: one claimer, still one
    // address overall.
    decodedEvent(106, T0 + 360, { name: "claimed", marketId: 5, participant: CHALLENGER, net: 40n }, "squad"),
    // Not participant events: ignored by /participants.
    decodedEvent(107, T0 + 420, { name: "fee_claimed", recipient: FEE_RECIPIENT, amount: 10n }),
    decodedEvent(108, T0 + 480, { name: "claim_resolved", claimId: 1, winnerSide: 1, summary: "s", confidence: 80, evidenceHash: "h" }),
  ];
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

function commandCtx({ chatId = -1001234567890, userId = 100 } = {}) {
  const replies = [];
  return {
    replies,
    ctx: {
      from: { id: userId },
      chat: { id: chatId },
      message: { text: "/participants" },
      update: { update_id: 1 },
      reply: async (...args) => replies.push(args),
    },
  };
}

function deps(store, overrides = {}) {
  return {
    config: baseConfig(),
    status: () => baseStatus(),
    recentEvents: () => store.list(),
    recentParticipantEvents: () => store.participantEvents(),
    pause: () => "paused",
    resume: () => "resumed",
    ...overrides,
  };
}

function assertNoAddresses(text) {
  for (const address of ALL_ADDRESSES) {
    assert.ok(!text.includes(address), `full address leaked: ${address}`);
    assert.ok(!text.includes(shortAddress(address)), `short address leaked: ${shortAddress(address)}`);
    assert.ok(!text.includes(address.slice(0, 5)), `address prefix leaked: ${address.slice(0, 5)}`);
  }
}

test("participants command is registered, advertised, allowlisted, and documented", () => {
  const mod = commandModule("participants");
  assert.ok(mod);
  assert.equal(mod.command, "participants");
  assert.equal(mod.chatAllowlist, true);
  assert.notEqual(mod.operatorOnly, true);
  assert.ok(COMMANDS.some((c) => c.command === "participants"));
  assert.match(helpDetailMessage("participants"), /\/participants/);
});

test("RecentEventStore retains only participant-bearing events for /participants", () => {
  const store = new RecentEventStore(50);
  store.record(sampleEvents());
  const names = store.participantEvents().map((e) => e.payload.name);
  assert.deepEqual(names, [
    "claim_created",
    "claim_created",
    "claim_challenged",
    "market_created",
    "deposited",
    "deposited",
    "claimed",
  ]);
});

test("/participants reports unique creators, challengers, depositors and claimers with the window", async () => {
  const store = new RecentEventStore(50);
  store.record(sampleEvents());
  const rec = recorder();
  registerCommandHandlers(rec.bot, deps(store));

  const handler = rec.handlers.get("participants");
  assert.ok(handler);
  const call = commandCtx();
  await handler(call.ctx);

  assert.equal(call.replies.length, 1);
  const [text, options] = call.replies[0];
  assert.equal(options.parse_mode, "MarkdownV2");
  // Creators: claim creator + squad captain. Challengers: 1. Depositors: 1
  // despite two deposits. Claimers: 1. Overall: the challenger who also
  // claimed counts once -> 4 unique addresses.
  assert.match(text, /Creators: 2\n/);
  assert.match(text, /Challengers: 1\n/);
  assert.match(text, /Depositors: 1\n/);
  assert.match(text, /Claimers: 1\n/);
  assert.match(text, /Unique overall: 4\n/);
  assert.ok(
    text.includes(
      "Window: 2026\\-12\\-01 00:00:00 UTC – 2026\\-12\\-01 00:06:00 UTC · ledgers 100–106 · 7 events",
    ),
    text,
  );
  assertNoAddresses(text);
});

test("/participants never prints addresses, even for a single event", () => {
  const text = participantsCommandMessage(baseConfig(), [
    decodedEvent(42, T0, { name: "claim_challenged", claimId: 9, challenger: CHALLENGER, stake: 1n }),
  ]);
  assert.match(text, /Challengers: 1\n/);
  assert.ok(text.includes("ledger 42 · 1 event_"), text);
  assertNoAddresses(text);
});

test("/participants only counts events still inside the retained window", async () => {
  // Capacity 3: the oldest participant events are evicted, so the creator
  // from ledger 100/101 no longer counts and the window starts later.
  const store = new RecentEventStore(3);
  store.record(sampleEvents().slice(0, 7));
  const rec = recorder();
  registerCommandHandlers(rec.bot, deps(store));
  const call = commandCtx();
  await rec.handlers.get("participants")(call.ctx);

  const text = call.replies[0][0];
  assert.match(text, /Creators: 0\n/);
  assert.match(text, /Challengers: 0\n/);
  assert.match(text, /Depositors: 1\n/);
  assert.match(text, /Claimers: 1\n/);
  assert.match(text, /Unique overall: 2\n/);
  assert.ok(text.includes("ledgers 104–106 · 3 events"), text);
});

test("/participants handles an empty retained window", async () => {
  const store = new RecentEventStore(10);
  const rec = recorder();
  registerCommandHandlers(rec.bot, deps(store));
  const call = commandCtx();
  await rec.handlers.get("participants")(call.ctx);

  assert.equal(call.replies.length, 1);
  const text = call.replies[0][0];
  assert.match(text, /No creator, challenger, deposit or claim events in the retained window yet/);
  assert.match(text, /never shown/);
});

test("/participants with no participant source wired replies with the empty window", async () => {
  const rec = recorder();
  registerCommandHandlers(rec.bot, {
    config: baseConfig(),
    status: () => baseStatus(),
    pause: () => "paused",
    resume: () => "resumed",
  });
  const call = commandCtx();
  await rec.handlers.get("participants")(call.ctx);
  assert.equal(call.replies.length, 1);
  assert.match(call.replies[0][0], /retained window yet/);
});

test("/participants enforces ALLOWED_CHAT_IDS", async () => {
  const store = new RecentEventStore(50);
  store.record(sampleEvents());
  const rec = recorder();
  registerCommandHandlers(
    rec.bot,
    deps(store, { config: baseConfig({ allowedChatIds: ["-100999"] }) }),
  );
  const handler = rec.handlers.get("participants");

  const denied = commandCtx({ chatId: -100111 });
  await handler(denied.ctx);
  assert.equal(denied.replies.length, 0);

  const allowed = commandCtx({ chatId: -100999 });
  await handler(allowed.ctx);
  assert.equal(allowed.replies.length, 1);
  assert.match(allowed.replies[0][0], /Unique overall: 4/);
});

test("participantsWindow ignores missing timestamps and reports only the ledger span", () => {
  const window = participantsWindow([
    decodedEvent(7, 0, { name: "deposited", marketId: 1, side: 1, participant: DEPOSITOR, amount: 1n, shares: 1n }, "squad"),
    decodedEvent(9, 0, { name: "claimed", marketId: 1, participant: DEPOSITOR, net: 1n }, "squad"),
  ]);
  assert.deepEqual(window, { events: 2, fromLedger: 7, toLedger: 9 });
});
