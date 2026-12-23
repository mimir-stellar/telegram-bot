/**
 * Tests for the unknown-command hint system.
 *
 * Coverage:
 *   - unknownCommandReply: suggestion present / absent
 *   - closestCommand: exact, near-miss, too-far, empty list
 *   - levenshtein: basic distance cases
 *   - Bot fallback handler: private chat gets a hint
 *   - Bot fallback handler: group/supergroup/channel — silent
 *   - Bot fallback handler: command addressed to another bot — silent
 *   - Bot fallback handler: command addressed to this bot — hint sent
 *   - Bot fallback handler: rate-limit suppresses a second hint
 *   - Bot fallback handler: known commands are never caught by the fallback
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  closestCommand,
  levenshtein,
  unknownCommandReply,
  canSendHint,
  recordHint,
  clearHintState,
  hintMapSize,
  HINT_COOLDOWN_MS,
  MAX_HINT_MAP_SIZE,
} from "../dist/commands/unknown.js";

import { createBot, clearHintState as botClearHintState, registerCommandHandlers } from "../dist/bot.js";
import { DIGEST_PREVIEW_UNAVAILABLE, registeredCommands } from "../dist/commands/index.js";

// ---------------------------------------------------------------------------
// Helpers shared by integration cases
// ---------------------------------------------------------------------------

const FAKE_BOT_INFO = {
  id: 1,
  is_bot: true,
  first_name: "TestBot",
  username: "test_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
};

function makeConfig(overrides = {}) {
  return {
    botToken: "0:fake-token",
    chatId: "-1001234567890",
    allowedChatIds: [],
    pollIntervalMs: 30_000,
    startLookbackLedgers: 60,
    cursorFile: "/tmp/unused-cursor.json", // never read or written by these tests
    maxNotificationsPerCycle: 20,
    marketContractId: "C" + "A".repeat(55),
    squadContractId: "C" + "B".repeat(55),
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
    ...overrides,
  };
}

function makeStatus() {
  return {
    running: true,
    paused: false,
    startedAt: Date.now(),
    lastSuccessAt: null,
    chainClockAt: null,
    cycles: 0,
    latestLedger: 1000,
    oldestLedger: 900,
    lastPollAt: null,
    notificationsSent: 0,
    notificationsFailed: 0,
    eventsSkipped: 0,
    consecutiveFailures: 0,
    lastError: null,
    targets: [],
  };
}

/**
 * Dispatch a raw update to the bot and collect sendMessage calls.
 * Uses the API transformer layer, same pattern as allowlist.test.mjs.
 */
async function dispatch(bot, update) {
  const replies = [];
  const transformer = async (prev, method, payload, signal) => {
    if (method === "sendMessage") {
      replies.push({ chatId: payload.chat_id, text: payload.text });
      return {
        ok: true,
        result: { message_id: 1, chat: { id: payload.chat_id, type: "private" }, date: 0 },
      };
    }
    return prev(method, payload, signal);
  };
  bot.api.config.use(transformer);
  await bot.handleUpdate(update);
  return replies;
}

/** Build a minimal message update for a bot_command entity. */
function makeCommandUpdate({
  chatId,
  chatType = "private",
  command,        // e.g. "hlep" — without the leading /
  botMention = null, // e.g. "other_bot" or "test_bot"
  updateId = 1,
}) {
  const cmdText = botMention ? `/${command}@${botMention}` : `/${command}`;
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: chatType },
      from: { id: 999, is_bot: false, first_name: "Tester" },
      text: cmdText,
      entities: [
        { type: "bot_command", offset: 0, length: cmdText.length },
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// Unit: levenshtein
// ---------------------------------------------------------------------------

test("levenshtein: identical strings have distance 0", () => {
  assert.equal(levenshtein("status", "status"), 0);
});

test("levenshtein: empty string to non-empty equals the length", () => {
  assert.equal(levenshtein("", "help"), 4);
  assert.equal(levenshtein("help", ""), 4);
});

test("levenshtein: single substitution", () => {
  assert.equal(levenshtein("hlep", "help"), 2); // transpose → 2 subs
});

test("levenshtein: one deletion gives distance 1", () => {
  assert.equal(levenshtein("statuss", "status"), 1);
});

test("levenshtein: one insertion gives distance 1", () => {
  assert.equal(levenshtein("statu", "status"), 1);
});

test("levenshtein: completely different short strings", () => {
  assert.ok(levenshtein("abc", "xyz") > 0);
});

// ---------------------------------------------------------------------------
// Unit: closestCommand
// ---------------------------------------------------------------------------

const KNOWN = ["start", "help", "status", "contracts", "health", "preview", "pause", "resume"];

test("closestCommand: exact match returns that command", () => {
  assert.equal(closestCommand("status", KNOWN), "status");
});

test("closestCommand: one-char typo returns the closest command", () => {
  // "hlep" → help (distance 2, transposition)
  assert.equal(closestCommand("hlep", KNOWN), "help");
});

test("closestCommand: one-char truncation returns the closest command", () => {
  // "statu" → status (distance 1)
  assert.equal(closestCommand("statu", KNOWN), "status");
});

test("closestCommand: completely unrelated string returns null (distance > 3)", () => {
  // "xyzzy" has edit distance > 3 from every known command
  assert.equal(closestCommand("xyzzy", KNOWN), null);
});

test("closestCommand: empty known list returns null", () => {
  assert.equal(closestCommand("status", []), null);
});

test("closestCommand: input is case-insensitive", () => {
  assert.equal(closestCommand("STATUS", KNOWN), "status");
});

// ---------------------------------------------------------------------------
// Unit: unknownCommandReply
// ---------------------------------------------------------------------------

test("unknownCommandReply: with a suggestion names the closest command", () => {
  const reply = unknownCommandReply("hlep", "help");
  assert.ok(reply.includes("/hlep"), "should mention the typed command");
  assert.ok(reply.includes("/help"), "should suggest the closest command");
});

test("unknownCommandReply: without a suggestion falls back to /help hint", () => {
  const reply = unknownCommandReply("xyzzy", null);
  assert.ok(reply.includes("/xyzzy"), "should mention the typed command");
  assert.ok(reply.includes("/help"), "should point to /help");
  assert.ok(!reply.includes("Did you mean"), "must not claim a suggestion exists");
});

// ---------------------------------------------------------------------------
// Unit: canSendHint / recordHint / clearHintState
// ---------------------------------------------------------------------------

test("canSendHint: always true for a fresh chat id", () => {
  clearHintState();
  assert.equal(canSendHint(12345), true);
});

test("canSendHint: false immediately after recordHint", () => {
  clearHintState();
  const now = Date.now();
  recordHint(12345, now);
  assert.equal(canSendHint(12345, now + 1000), false);
});

test("canSendHint: true after the cooldown window elapses", () => {
  clearHintState();
  const now = Date.now();
  recordHint(12345, now);
  assert.equal(canSendHint(12345, now + HINT_COOLDOWN_MS), true);
});

test("clearHintState with a chatId only clears that chat", () => {
  clearHintState();
  const now = Date.now();
  recordHint(111, now);
  recordHint(222, now);
  clearHintState(111);
  assert.equal(canSendHint(111, now + 1000), true);   // cleared
  assert.equal(canSendHint(222, now + 1000), false);  // still throttled
  clearHintState();
});

// ---------------------------------------------------------------------------
// Unit: bounded map eviction
// ---------------------------------------------------------------------------

test("MAX_HINT_MAP_SIZE is a positive integer", () => {
  assert.ok(Number.isInteger(MAX_HINT_MAP_SIZE));
  assert.ok(MAX_HINT_MAP_SIZE > 0);
});

test("hintMapSize reflects the number of tracked chats", () => {
  clearHintState();
  assert.equal(hintMapSize(), 0);
  recordHint(1, 1000);
  assert.equal(hintMapSize(), 1);
  recordHint(2, 1000);
  assert.equal(hintMapSize(), 2);
  clearHintState();
});

test("map never exceeds MAX_HINT_MAP_SIZE", () => {
  clearHintState();
  const now = Date.now();
  for (let i = 0; i < MAX_HINT_MAP_SIZE + 100; i++) {
    recordHint(i, now);
  }
  assert.ok(hintMapSize() <= MAX_HINT_MAP_SIZE);
  clearHintState();
});

test("eviction prefers expired entries over active ones", () => {
  clearHintState();
  const now = Date.now();
  // Fill map to capacity with expired entries.
  for (let i = 0; i < MAX_HINT_MAP_SIZE; i++) {
    recordHint(i, now - HINT_COOLDOWN_MS);
  }
  assert.equal(hintMapSize(), MAX_HINT_MAP_SIZE);
  // Insert one more — should trigger expired-entry sweep.
  recordHint(MAX_HINT_MAP_SIZE, now);
  // All expired entries should be gone, only the new one remains.
  assert.equal(hintMapSize(), 1);
  assert.equal(canSendHint(MAX_HINT_MAP_SIZE, now + 1), false);
  clearHintState();
});

test("eviction removes oldest entry when nothing is expired", () => {
  clearHintState();
  const now = Date.now();
  // Fill to capacity with still-active entries (ascending timestamps).
  for (let i = 0; i < MAX_HINT_MAP_SIZE; i++) {
    recordHint(i, now + i);
  }
  assert.equal(hintMapSize(), MAX_HINT_MAP_SIZE);
  // Insert one more — oldest (chatId 0) should be evicted.
  recordHint(MAX_HINT_MAP_SIZE, now + MAX_HINT_MAP_SIZE);
  assert.equal(hintMapSize(), MAX_HINT_MAP_SIZE);
  assert.equal(canSendHint(0, now + 1), true, "oldest entry was evicted");
  assert.equal(canSendHint(MAX_HINT_MAP_SIZE, now + MAX_HINT_MAP_SIZE + 1), false, "new entry is tracked");
  clearHintState();
});

test("updating an existing chat does not trigger eviction", () => {
  clearHintState();
  const now = Date.now();
  for (let i = 0; i < MAX_HINT_MAP_SIZE; i++) {
    recordHint(i, now);
  }
  // Re-record an existing chat — should not evict anything.
  recordHint(0, now + 1000);
  assert.equal(hintMapSize(), MAX_HINT_MAP_SIZE);
  assert.equal(canSendHint(0, now + 1001), false, "updated entry still tracked");
  clearHintState();
});

// ---------------------------------------------------------------------------
// Integration: bot fallback handler
// ---------------------------------------------------------------------------

test("private chat receives a hint for an unknown command", async () => {
  botClearHintState();
  const bot = createBot({ config: makeConfig(), status: makeStatus, botInfo: FAKE_BOT_INFO });

  const replies = await dispatch(bot, makeCommandUpdate({
    chatId: 1001,
    chatType: "private",
    command: "hlep",
  }));

  assert.equal(replies.length, 1, "should reply once");
  assert.ok(replies[0].text.includes("/hlep"), "reply should mention the typed command");
  assert.ok(replies[0].text.includes("/help"), "reply should suggest /help");
});

test("the fallback recognises every hidden command even if its handler did not run", async () => {
  botClearHintState();
  // Bypass grammy's command middleware to exercise the fallback's own known-name check.
  let fallback;
  registerCommandHandlers({
    command() {},
    on(_filter, handler) { fallback = handler; },
  }, { config: makeConfig(), status: makeStatus });

  const replies = [];
  for (const { command } of registeredCommands().filter(({ hidden }) => hidden)) {
    for (const name of [command, command.toUpperCase()]) {
      const { message } = makeCommandUpdate({ chatId: 999, command: name, botMention: "Test_Bot" });
      message.text += " argument";
      await fallback({
        message, chat: message.chat, from: message.from, me: FAKE_BOT_INFO,
        reply: async (text) => replies.push(text),
      });
    }
  }
  assert.deepEqual(replies, []);
  assert.ok(canSendHint(999), "known commands must not consume the hint cooldown");
});

test("exact hidden commands still go through operator authorization", async () => {
  botClearHintState();
  const config = makeConfig({ operatorTelegramUserId: "999" });
  const bot = createBot({ config, status: makeStatus, botInfo: FAKE_BOT_INFO });
  const denied = makeCommandUpdate({ chatId: 42, command: "export" });
  denied.message.from.id = 42;
  assert.deepEqual(await dispatch(bot, denied), []);

  const allowed = makeCommandUpdate({ chatId: 999, command: "digestpreview", botMention: "test_bot" });
  allowed.message.text += " flat";
  assert.deepEqual(await dispatch(bot, allowed), [{ chatId: 999, text: DIGEST_PREVIEW_UNAVAILABLE }]);
});

for (const [command, operatorTelegramUserId, suggestion] of [
  ["expor", "42", null],
  ["matchpreviw", null, null],
  ["digestprevew", "999", null],
  ["matpreview", "42", "preview"], // closer to hidden /matchpreview
  ["StAtu", "42", "status"],
  ["STATUS", "42", "status"],
  ["pausee", "42", null],
  ["pausee", "999", "pause"],
]) {
  const role = operatorTelegramUserId === "999" ? "operator" : "non-operator";
  test(`/${command}@Test_Bot suggests ${suggestion ?? "nothing"} (${role})`, async () => {
    botClearHintState();
    const config = makeConfig({ operatorTelegramUserId });
    const bot = createBot({ config, status: makeStatus, botInfo: FAKE_BOT_INFO });
    const update = makeCommandUpdate({ chatId: 999, command, botMention: "Test_Bot" });
    assert.deepEqual(await dispatch(bot, update), [
      { chatId: 999, text: unknownCommandReply(command, suggestion) },
    ]);
  });
}

test("a denied command and ordinary text never trigger hints", async () => {
  botClearHintState();
  const config = makeConfig({ allowedChatIds: ["42"] });
  const bot = createBot({ config, status: makeStatus, botInfo: FAKE_BOT_INFO });
  const denied = makeCommandUpdate({ chatId: 999, command: "status" });
  assert.deepEqual(await dispatch(bot, denied), []);
  const text = makeCommandUpdate({ chatId: 999, command: "expor" });
  text.message.entities = [];
  assert.deepEqual(await dispatch(bot, text), []);
});

test("group chat receives no reply for an unknown command", async () => {
  botClearHintState();
  const bot = createBot({ config: makeConfig(), status: makeStatus, botInfo: FAKE_BOT_INFO });

  const replies = await dispatch(bot, makeCommandUpdate({
    chatId: -100200300,
    chatType: "group",
    command: "hlep",
  }));

  assert.equal(replies.length, 0, "group chats must stay silent");
});

test("supergroup chat receives no reply for an unknown command", async () => {
  botClearHintState();
  const bot = createBot({ config: makeConfig(), status: makeStatus, botInfo: FAKE_BOT_INFO });

  const replies = await dispatch(bot, makeCommandUpdate({
    chatId: -100200301,
    chatType: "supergroup",
    command: "hlep",
  }));

  assert.equal(replies.length, 0, "supergroup chats must stay silent");
});

test("channel chat receives no reply for an unknown command", async () => {
  botClearHintState();
  const bot = createBot({ config: makeConfig(), status: makeStatus, botInfo: FAKE_BOT_INFO });

  const replies = await dispatch(bot, makeCommandUpdate({
    chatId: -100200302,
    chatType: "channel",
    command: "hlep",
  }));

  assert.equal(replies.length, 0, "channels must stay silent");
});

test("command addressed to another bot is ignored in private chat", async () => {
  botClearHintState();
  const bot = createBot({ config: makeConfig(), status: makeStatus, botInfo: FAKE_BOT_INFO });

  const replies = await dispatch(bot, makeCommandUpdate({
    chatId: 1002,
    chatType: "private",
    command: "hlep",
    botMention: "other_bot",   // not "test_bot"
  }));

  assert.equal(replies.length, 0, "command for another bot must be ignored");
});

test("command addressed to this bot is handled in private chat", async () => {
  botClearHintState();
  const bot = createBot({ config: makeConfig(), status: makeStatus, botInfo: FAKE_BOT_INFO });

  const replies = await dispatch(bot, makeCommandUpdate({
    chatId: 1003,
    chatType: "private",
    command: "hlep",
    botMention: "test_bot",    // matches FAKE_BOT_INFO.username
  }));

  assert.equal(replies.length, 1, "command for this bot should produce a hint");
  assert.ok(replies[0].text.includes("/help"), "should suggest /help");
});

test("rate-limit suppresses a second hint within the cooldown window", async () => {
  botClearHintState();
  const bot = createBot({ config: makeConfig(), status: makeStatus, botInfo: FAKE_BOT_INFO });

  // First unknown command → hint sent.
  const first = await dispatch(bot, makeCommandUpdate({
    chatId: 1004,
    chatType: "private",
    command: "hlep",
    updateId: 10,
  }));
  assert.equal(first.length, 1, "first hint should be sent");

  // Immediately after → throttled, no reply.
  const second = await dispatch(bot, makeCommandUpdate({
    chatId: 1004,
    chatType: "private",
    command: "statu",
    updateId: 11,
  }));
  assert.equal(second.length, 0, "second hint within cooldown must be suppressed");
});

test("known commands are never intercepted by the unknown-command fallback", async () => {
  botClearHintState();
  // Only testing that the fallback does NOT fire for known commands;
  // the known-command handler itself may or may not reply depending on config,
  // but the reply should never be the unknown-command hint text.
  const bot = createBot({ config: makeConfig(), status: makeStatus, botInfo: FAKE_BOT_INFO });

  const replies = await dispatch(bot, makeCommandUpdate({
    chatId: 1005,
    chatType: "private",
    command: "start",
  }));

  // /start always replies; verify it is NOT the unknown-command hint.
  for (const reply of replies) {
    assert.ok(
      !reply.text.includes("Unknown command"),
      "/start must never trigger the unknown-command hint",
    );
  }
});

// ---------------------------------------------------------------------------
// Locale: unknownCommandReply uses the message catalogue
// ---------------------------------------------------------------------------

import {
  EN_MESSAGES,
  ES_MESSAGES,
  UNKNOWN_COMMAND_MESSAGES,
} from "../dist/i18n.js";

test("unknownCommandReply with no locale returns English with suggestion", () => {
  const reply = unknownCommandReply("hlep", "help");
  assert.equal(reply, EN_MESSAGES.unknownCommandMessages.withSuggestion("hlep", "help"));
  assert.ok(reply.includes("/hlep"));
  assert.ok(reply.includes("/help"));
});

test("unknownCommandReply with no locale returns English without suggestion", () => {
  const reply = unknownCommandReply("xyzzy", null);
  assert.equal(reply, EN_MESSAGES.unknownCommandMessages.noSuggestion("xyzzy"));
  assert.ok(reply.includes("/xyzzy"));
  assert.ok(reply.includes("/help"));
});

test("unknownCommandReply with locale=en returns English strings", () => {
  assert.equal(
    unknownCommandReply("hlep", "help", "en"),
    EN_MESSAGES.unknownCommandMessages.withSuggestion("hlep", "help"),
  );
  assert.equal(
    unknownCommandReply("xyzzy", null, "en"),
    EN_MESSAGES.unknownCommandMessages.noSuggestion("xyzzy"),
  );
});

test("unknownCommandReply with locale=es returns Spanish strings", () => {
  const withSuggestion = unknownCommandReply("hlep", "help", "es");
  const noSuggestion = unknownCommandReply("xyzzy", null, "es");

  assert.equal(withSuggestion, ES_MESSAGES.unknownCommandMessages.withSuggestion("hlep", "help"));
  assert.equal(noSuggestion, ES_MESSAGES.unknownCommandMessages.noSuggestion("xyzzy"));

  // Spanish hint should contain the typed and suggested commands
  assert.ok(withSuggestion.includes("/hlep"));
  assert.ok(withSuggestion.includes("/help"));
  // Spanish no-suggestion hint should reference /help
  assert.ok(noSuggestion.includes("/xyzzy"));
  assert.ok(noSuggestion.includes("/help"));
  // Spanish strings must differ from English
  assert.notEqual(withSuggestion, unknownCommandReply("hlep", "help", "en"));
  assert.notEqual(noSuggestion, unknownCommandReply("xyzzy", null, "en"));
});

test("unknownCommandReply falls back to English for an unsupported locale", () => {
  assert.equal(
    unknownCommandReply("hlep", "help", "fr"),
    EN_MESSAGES.unknownCommandMessages.withSuggestion("hlep", "help"),
  );
  assert.equal(
    unknownCommandReply("xyzzy", null, "fr"),
    EN_MESSAGES.unknownCommandMessages.noSuggestion("xyzzy"),
  );
});

test("UNKNOWN_COMMAND_MESSAGES matches EN_MESSAGES.unknownCommandMessages exactly", () => {
  assert.equal(
    UNKNOWN_COMMAND_MESSAGES.withSuggestion("statu", "status"),
    EN_MESSAGES.unknownCommandMessages.withSuggestion("statu", "status"),
  );
  assert.equal(
    UNKNOWN_COMMAND_MESSAGES.noSuggestion("xyzzy"),
    EN_MESSAGES.unknownCommandMessages.noSuggestion("xyzzy"),
  );
});

test("Spanish unknownCommandMessages are distinct translations, not English copies", () => {
  assert.notEqual(
    ES_MESSAGES.unknownCommandMessages.withSuggestion("hlep", "help"),
    EN_MESSAGES.unknownCommandMessages.withSuggestion("hlep", "help"),
  );
  assert.notEqual(
    ES_MESSAGES.unknownCommandMessages.noSuggestion("xyzzy"),
    EN_MESSAGES.unknownCommandMessages.noSuggestion("xyzzy"),
  );
});

// ---------------------------------------------------------------------------
// Integration: bot honours config.locale for the unknown-command hint
// ---------------------------------------------------------------------------

test("private chat with locale=es receives a Spanish hint", async () => {
  botClearHintState();
  const bot = createBot({
    config: makeConfig({ locale: "es" }),
    status: makeStatus,
    botInfo: FAKE_BOT_INFO,
  });

  const replies = await dispatch(bot, makeCommandUpdate({
    chatId: 2001,
    chatType: "private",
    command: "hlep",
  }));

  assert.equal(replies.length, 1, "should reply once");
  const text = replies[0].text;
  // Spanish hint must contain the typed command and /help
  assert.ok(text.includes("/hlep"), "Spanish hint must name the typed command");
  assert.ok(text.includes("/help"), "Spanish hint must suggest the closest command");
  // Must be the Spanish string (contains "quisiste" or similar Spanish phrasing)
  assert.equal(
    text,
    ES_MESSAGES.unknownCommandMessages.withSuggestion("hlep", "help"),
    "reply must be the Spanish catalogue entry",
  );
});

test("private chat with locale=en receives an English hint", async () => {
  botClearHintState();
  const bot = createBot({
    config: makeConfig({ locale: "en" }),
    status: makeStatus,
    botInfo: FAKE_BOT_INFO,
  });

  const replies = await dispatch(bot, makeCommandUpdate({
    chatId: 2002,
    chatType: "private",
    command: "xyzzy",
  }));

  assert.equal(replies.length, 1);
  assert.equal(
    replies[0].text,
    EN_MESSAGES.unknownCommandMessages.noSuggestion("xyzzy"),
    "reply must be the English catalogue entry",
  );
});
