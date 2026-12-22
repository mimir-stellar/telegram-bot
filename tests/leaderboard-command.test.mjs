/**
 * Focused tests for the `/leaderboard` command: ranking from retained
 * challenger payouts, capped rows, window display, and boundary cases.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ChallengerPayoutStore,
  leaderboardCommandMessage,
  registerCommandHandlers,
} from "../dist/bot.js";
import {
  commandModule,
  LEADERBOARD_MAX_ROWS,
  resolvePayoutEvents,
} from "../dist/commands/index.js";
import { helpDetailMessage } from "../dist/commands/help-detail.js";
import { buildLeaderboard } from "../dist/stellar/leaderboard.js";

function baseConfig(overrides = {}) {
  return {
    marketContractId: "C" + "A".repeat(55),
    squadContractId: "C" + "B".repeat(55),
    rpcUrl: "https://example.invalid/rpc",
    horizonUrl: "https://example.invalid/horizon",
    networkPassphrase: "Test SDF Network ; September 2015",
    explorerBaseUrl: "https://stellar.expert/explorer",
    botToken: ["123456789", "TEST-ONLY-TOKEN-NEVER-USE"].join(":"),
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

function challengerPaidEvent(challenger, stake, net, overrides = {}) {
  return {
    source: "market",
    contractId: "C" + "A".repeat(55),
    version: "v1",
    ledger: 1000,
    txHash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    at: 1700000000,
    eventId: "1000-0",
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload: {
      name: "challenger_paid",
      claimId: 42,
      challenger,
      stake: BigInt(stake),
      gross: BigInt(stake) + BigInt(net),
      fee: 0n,
      net: BigInt(net),
    },
    ...overrides,
  };
}

function nonPayoutEvent(overrides = {}) {
  return {
    source: "market",
    contractId: "C" + "A".repeat(55),
    version: "v1",
    ledger: 1000,
    txHash: "ff".repeat(32),
    at: 1700000000,
    eventId: "1000-1",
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
    ...overrides,
  };
}

function commandCtx({ text = "/leaderboard", chatId = -1001234567890, userId = 100 } = {}) {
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

// ── Registration & metadata ──────────────────────────────────────────────────

test("leaderboard command is registered and allowlist-gated", () => {
  const mod = commandModule("leaderboard");
  assert.ok(mod, "leaderboard module should be registered");
  assert.equal(mod.command, "leaderboard");
  assert.equal(mod.chatAllowlist, true);
  assert.notEqual(mod.operatorOnly, true);
});

test("leaderboard has a help detail entry", () => {
  const help = helpDetailMessage("leaderboard");
  assert.match(help, /\/leaderboard/);
  assert.match(help, /challenger/i);
});

// ── ChallengerPayoutStore ────────────────────────────────────────────────────

test("ChallengerPayoutStore retains only challenger_paid events", () => {
  const store = new ChallengerPayoutStore(10);
  const paid = challengerPaidEvent("GALICE", 10n, 20n);
  const other = nonPayoutEvent();
  store.record([paid, other, paid]);
  assert.equal(store.size, 2);
  for (const e of store.list()) {
    assert.equal(e.payload.name, "challenger_paid");
  }
});

test("ChallengerPayoutStore respects capacity and evicts oldest", () => {
  const store = new ChallengerPayoutStore(2);
  store.record([
    challengerPaidEvent("G1", 1n, 1n, { at: 100 }),
    challengerPaidEvent("G2", 2n, 2n, { at: 200 }),
    challengerPaidEvent("G3", 3n, 3n, { at: 300 }),
  ]);
  assert.equal(store.size, 2);
  const list = store.list();
  assert.equal(list[0].payload.challenger, "G2");
  assert.equal(list[1].payload.challenger, "G3");
});

test("ChallengerPayoutStore.window returns time range", () => {
  const store = new ChallengerPayoutStore();
  assert.equal(store.window(), null);

  store.record([
    challengerPaidEvent("G1", 1n, 1n, { at: 1700000100 }),
    challengerPaidEvent("G2", 1n, 1n, { at: 1700000500 }),
    challengerPaidEvent("G3", 1n, 1n, { at: 1700000300 }),
  ]);
  const w = store.window();
  assert.ok(w);
  assert.equal(w.oldest, 1700000100);
  assert.equal(w.newest, 1700000500);
});

test("ChallengerPayoutStore handles zero capacity", () => {
  const store = new ChallengerPayoutStore(0);
  store.record([challengerPaidEvent("G1", 1n, 1n)]);
  assert.equal(store.size, 0);
});

// ── resolvePayoutEvents ──────────────────────────────────────────────────────

test("resolvePayoutEvents returns empty when deps have no store", () => {
  assert.deepEqual(resolvePayoutEvents({}), []);
});

test("resolvePayoutEvents calls function deps", () => {
  const events = [challengerPaidEvent("G1", 1n, 1n)];
  const result = resolvePayoutEvents({ challengerPayouts: () => events });
  assert.equal(result.length, 1);
});

test("resolvePayoutEvents accepts static array deps", () => {
  const events = [challengerPaidEvent("G1", 1n, 1n)];
  const result = resolvePayoutEvents({ challengerPayouts: events });
  assert.equal(result.length, 1);
});

// ── leaderboardCommandMessage ────────────────────────────────────────────────

test("leaderboardCommandMessage shows empty state", () => {
  const config = baseConfig();
  const msg = leaderboardCommandMessage(config, []);
  assert.match(msg, /No settlements recorded/i);
  assert.match(msg, /Stellar/);
});

test("leaderboardCommandMessage renders ranked challengers with window", () => {
  const config = baseConfig();
  const alice = "GALICEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const bob = "GBOBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const events = [
    challengerPaidEvent(alice, 10_000_000n, 20_000_000n, { at: 1700000100 }),
    challengerPaidEvent(alice, 10_000_000n, 15_000_000n, { at: 1700000200 }),
    challengerPaidEvent(bob, 5_000_000n, 10_000_000n, { at: 1700000300 }),
  ];

  const msg = leaderboardCommandMessage(config, events);
  assert.match(msg, /Challenger Leaderboard/);
  // Alice has higher net (35M) so should be first
  assert.match(msg, /1\\\./);
  assert.match(msg, /2\\\./);
  // Window should be shown
  assert.match(msg, /Window/i);
  // Network label
  assert.match(msg, /Stellar/);
  // Challenger count
  assert.match(msg, /2 challengers/);
});

test("leaderboardCommandMessage caps rows at LEADERBOARD_MAX_ROWS", () => {
  const config = baseConfig();
  const events = [];
  for (let i = 0; i < 15; i++) {
    const addr = `G${String(i).padStart(55, "0")}`;
    events.push(challengerPaidEvent(addr, BigInt(i + 1), BigInt((i + 1) * 1000), { at: 1700000000 + i }));
  }

  const msg = leaderboardCommandMessage(config, events, LEADERBOARD_MAX_ROWS);
  // Count numbered row entries: lines starting with "N\." (MarkdownV2 escaped)
  const rowMatches = msg.match(/^\d+\\\./gm);
  assert.ok(rowMatches);
  assert.ok(rowMatches.length <= LEADERBOARD_MAX_ROWS, `should cap at ${LEADERBOARD_MAX_ROWS} rows, got ${rowMatches.length}`);
  // Should note total challengers
  assert.match(msg, /15 challengers/);
});

test("leaderboardCommandMessage fits within Telegram 4096-char limit", () => {
  const config = baseConfig();
  const events = [];
  for (let i = 0; i < 50; i++) {
    const addr = `G${String(i).padStart(55, "X")}`;
    events.push(challengerPaidEvent(addr, BigInt(1_000_000_000), BigInt(i * 1_000_000), { at: 1700000000 + i }));
  }

  const msg = leaderboardCommandMessage(config, events);
  assert.ok(msg.length < 4096, `message length ${msg.length} should be under 4096`);
});

// ── Command handler integration ──────────────────────────────────────────────

test("/leaderboard handler replies with leaderboard message", async () => {
  const store = new ChallengerPayoutStore();
  store.record([
    challengerPaidEvent("GALICE", 10_000_000n, 20_000_000n, { at: 1700000100 }),
    challengerPaidEvent("GBOB00", 5_000_000n, 10_000_000n, { at: 1700000200 }),
  ]);

  const rec = recorder();
  registerCommandHandlers(rec.bot, {
    config: baseConfig(),
    status: () => ({ running: true, paused: false, targets: [] }),
    challengerPayouts: () => store.list(),
    pause: () => "paused",
    resume: () => "resumed",
  });

  const handler = rec.handlers.get("leaderboard");
  assert.ok(handler, "leaderboard handler should be registered");

  const call = commandCtx();
  await handler(call.ctx);
  assert.equal(call.replies.length, 1);
  assert.match(call.replies[0][0], /Challenger Leaderboard/);
});

test("/leaderboard handler respects ALLOWED_CHAT_IDS", async () => {
  const store = new ChallengerPayoutStore();
  store.record([challengerPaidEvent("GALICE", 10n, 20n)]);

  const config = baseConfig({ allowedChatIds: ["-100999"] });
  const rec = recorder();
  registerCommandHandlers(rec.bot, {
    config,
    status: () => ({ running: true, paused: false, targets: [] }),
    challengerPayouts: () => store.list(),
    pause: () => "paused",
    resume: () => "resumed",
  });

  const handler = rec.handlers.get("leaderboard");
  assert.ok(handler);

  // Denied chat
  const denied = commandCtx({ chatId: -100111 });
  await handler(denied.ctx);
  assert.equal(denied.replies.length, 0, "denied chat should get no reply");

  // Allowed chat
  const allowed = commandCtx({ chatId: -100999 });
  await handler(allowed.ctx);
  assert.equal(allowed.replies.length, 1);
  assert.match(allowed.replies[0][0], /Challenger Leaderboard/);
});

test("/leaderboard handler works with empty payout store", async () => {
  const rec = recorder();
  registerCommandHandlers(rec.bot, {
    config: baseConfig(),
    status: () => ({ running: true, paused: false, targets: [] }),
    challengerPayouts: () => [],
    pause: () => "paused",
    resume: () => "resumed",
  });

  const handler = rec.handlers.get("leaderboard");
  assert.ok(handler);

  const call = commandCtx();
  await handler(call.ctx);
  assert.equal(call.replies.length, 1);
  assert.match(call.replies[0][0], /No settlements recorded/i);
});

test("/leaderboard handler works without challengerPayouts dep", async () => {
  const rec = recorder();
  registerCommandHandlers(rec.bot, {
    config: baseConfig(),
    status: () => ({ running: true, paused: false, targets: [] }),
    pause: () => "paused",
    resume: () => "resumed",
  });

  const handler = rec.handlers.get("leaderboard");
  assert.ok(handler);

  const call = commandCtx();
  await handler(call.ctx);
  assert.equal(call.replies.length, 1);
  assert.match(call.replies[0][0], /No settlements recorded/i);
});
