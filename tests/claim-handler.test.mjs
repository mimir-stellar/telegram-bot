import assert from "node:assert/strict";
import test from "node:test";

import { helpDetailMessage, registerCommandHandlers } from "../dist/bot.js";
import { commandModule, RecentEventStore, TELEGRAM_OPTIONS } from "../dist/commands/index.js";
import { claimNotSeenMessage, claimTimelineMessage, CLAIM_USAGE_MESSAGE } from "../dist/commands/claim.js";
import { assertStrictMarkdownV2 } from "./helpers/markdown-v2-checker.mjs";

function event(ledger, claimId, payload = { name: "claim_cancelled" }) {
  return {
    source: "market",
    ledger,
    eventId: String(ledger),
    txHash: "",
    at: ledger,
    payload: { ...payload, claimId },
  };
}

function handler(deps = {}) {
  const handlers = new Map();
  registerCommandHandlers(
    { command: (name, run) => handlers.set(name, run) },
    {
      config: { allowedChatIds: ["-42"], operatorTelegramUserId: null },
      status: () => ({ targets: [] }),
      ...deps,
    },
  );
  return async (text, chatId = -42) => {
    const replies = [];
    await handlers.get("claim")({
      message: { text },
      me: { username: "mimir_bot" },
      chat: { id: chatId },
      from: { id: 100 },
      reply: async (message, options) => {
        assert.deepEqual(options, TELEGRAM_OPTIONS);
        assertStrictMarkdownV2(message);
        assert.ok(message.length <= 4096);
        replies.push(message);
      },
    });
    return replies;
  };
}

test("/claim is advertised to allowed chats with detailed usage and an example", () => {
  assert.equal(commandModule("claim")?.chatAllowlist, true);
  assert.notEqual(commandModule("claim").operatorOnly, true);
  assert.match(helpDetailMessage("claim"), /\/claim 42/);
});

test("/claim rejects malformed or unsafe IDs before reading poller state", async () => {
  for (const args of ["", "-1", "1.5", "3 4", "/other 2", "9007199254740992"]) {
    const run = handler({ status: () => assert.fail("unexpected lookup") });
    assert.deepEqual(await run(`/claim ${args}`), [CLAIM_USAGE_MESSAGE]);
  }
});

test("/claim silently ignores other bots and disallowed chats before looking up IDs", async () => {
  const run = handler({ recentClaimEvents: () => assert.fail("unexpected lookup") });
  assert.deepEqual(await run("/claim 42", -43), []);
  assert.deepEqual(await run("/claim@other_bot 42"), []);
});

test("/claim uses the live, deduplicated event window in ledger order", async () => {
  const store = new RecentEventStore(3);
  const run = handler({ recentClaimEvents: () => store.claimEvents() });
  assert.deepEqual(await run("/claim 0"), [claimNotSeenMessage(0)]);
  const created = event(10, 0, { name: "claim_created", category: "a.b", creator: "G" });
  store.record([event(12, 0), created, created, event(13, 1)]);
  const [text] = await run("/claim@mimir_bot 0");
  assert.match(text, /ledger 10.*Created: a\\\.b.*\n.*ledger 12.*Cancelled/);
  assert.equal(text.match(/ledger /g).length, 2);
  store.record([event(14, 1), event(15, 1)]);
  assert.deepEqual(await run("/claim 0"), [claimNotSeenMessage(0)]);
});

test("/claim falls back to target last events without a retained window", async () => {
  const run = handler({ status: () => ({ targets: [{}, { lastEvent: event(20, 42) }] }) });
  assert.deepEqual(await run("/claim 42"), ["*Claim \\#42*\n\n· ledger 20 — Cancelled — stakes returned"]);
});

test("/claim handles a blank resolution summary and an escaped challenger payout", async () => {
  const run = handler({
    recentClaimEvents: () => [
      event(21, 7, { name: "claim_resolved", winnerSide: 2, confidence: 95, summary: " \n" }),
      event(22, 7, { name: "challenger_paid", challenger: "G_1", net: 10_000_000n }),
    ],
  });
  const [text] = await run("/claim 7");
  assert.ok(text.includes("Resolved: winner challengers \\(95% confidence\\)\n"));
  assert.ok(text.includes("Challenger paid: G\\_1 net 1\\.0000000 USDC"));
});

test("the claim builder tolerates unavailable history and unfamiliar event names", () => {
  assert.equal(claimTimelineMessage("7", undefined, {}), claimNotSeenMessage(7));
  const events = [event(1, 7, { name: "new_event!" }), event(2, 7, {})];
  const text = claimTimelineMessage(7, events, {});
  assertStrictMarkdownV2(text);
  assert.ok(text.includes("new event\\!"));
  assert.ok(text.endsWith("unknown"));
});

test("/claim splits long timelines into valid MarkdownV2 replies without dropping events", async () => {
  const events = Array.from({ length: 60 }, (_, i) =>
    event(i, 7, { name: "claim_resolved", winnerSide: 2, confidence: 95, summary: "a_b!".repeat(30) }),
  );
  events.push(event(60, 7, { name: "market_settled", totalPaid: 100n, totalFees: 1n }));
  const replies = await handler({ recentClaimEvents: () => events })("/claim 7");
  assert.ok(replies.length > 1);
  assert.equal(replies.join("\n").match(/ledger /g).length, events.length);
  assert.match(replies.at(-1), /Settled: paid/);
});
