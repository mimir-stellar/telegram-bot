/**
 * Strict MarkdownV2 entity checker tests across all message builders:
 *   - Notification builders (formatEvent, formatDigest, formatFallbackEvent,
 *     startupMessage, previewPendingDigest, displayUsdcMarkdownV2)
 *   - Summary builders (activitySummaryMessage, feeSummaryMessage,
 *     closingSoonMessage, leaderboardMessage, squadFlowsMessage)
 *   - Command builders (about, help, helpDetail, contracts, status, lastEvent,
 *     health, stats, events, categories, claim, filters, followQuota,
 *     matchPreview, menu, pause, resume, pong, commandArgumentTooLong,
 *     unknownCommand)
 *
 * Every builder is exercised with hostile inputs containing all 18 Telegram
 * MarkdownV2 reserved characters, backslashes, unclosed entities, and link
 * injection payloads.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  assertStrictMarkdownV2,
  checkMarkdownV2,
  MDV2_RESERVED_CHARS,
} from "./helpers/markdown-v2-checker.mjs";

import {
  escapeMd,
  formatDigest,
  formatEvent,
  formatFallbackEvent,
} from "../dist/notifications/format.js";
import { activitySummaryMessage } from "../dist/notifications/activity-summary.js";
import { feeSummaryMessage } from "../dist/notifications/fee-summary.js";
import { closingSoonMessage } from "../dist/notifications/closing-soon.js";
import { leaderboardMessage } from "../dist/notifications/leaderboard.js";
import { squadFlowsMessage } from "../dist/notifications/squad-flows.js";
import { startupMessage } from "../dist/notifications/startup.js";
import { previewPendingDigest } from "../dist/notifications/digest-preview.js";
import { displayUsdcMarkdownV2 } from "../dist/notifications/amount-display.js";

import { aboutMessage } from "../dist/commands/about.js";
import { helpMessage } from "../dist/commands/help.js";
import { helpDetailMessage } from "../dist/commands/help-detail.js";
import { contractsMessage } from "../dist/commands/contracts.js";
import { lastEventMessage, statusMessage } from "../dist/commands/status.js";
import { healthMessage } from "../dist/commands/health.js";
import { statsMessage } from "../dist/commands/stats.js";
import { eventsMessage } from "../dist/commands/events.js";
import { categoriesMessage } from "../dist/commands/categories.js";
import {
  CLAIM_USAGE_MESSAGE,
  claimNotSeenMessage,
  claimTimelineMessage,
} from "../dist/commands/claim.js";
import { filtersMessage } from "../dist/commands/filters.js";
import { followQuotaMessage } from "../dist/commands/follow.js";
import { FollowStoreError } from "../dist/subscriptions/store.js";
import {
  matchPreviewInvalidMessage,
  matchPreviewMessage,
} from "../dist/commands/match-preview.js";
import { menuMessage } from "../dist/commands/menu.js";
import { PAUSE_PROMPT, pauseMessage } from "../dist/commands/pause.js";
import { resumeMessage } from "../dist/commands/resume.js";
import { pongMessage } from "../dist/commands/ping.js";
import { commandArgumentTooLongMessage } from "../dist/commands/runtime.js";

// ── Hostile Inputs ──────────────────────────────────────────────────────────

const HOSTILE_TEXT =
  "evil _*[]()~`>#+-=|{}.!\\ [click](https://evil.invalid/a)b) *unclosed `code";
const HOSTILE_ADDR = "G_HOSTILE*ADDR[0](1)~`>#+-=|{}.!\\AAAA";
const HOSTILE_CONTRACT = "C_HOSTILE*CONTRACT[0](1)~`>#+-=|{}.!\\AAAA";
const VALID_CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB";
const HOSTILE_URL = "https://example.invalid/tx_(1)/test\\path?a=1&b=2#frag";
const VALID_TX_HASH = "a".repeat(64);
const NOW_MS = 1_700_000_000_000;
const NOW_SEC = 1_700_000_000;

const HOSTILE_CONFIG = {
  network: "testnet",
  networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.example.invalid",
  horizonUrl: "https://horizon-testnet.example.invalid",
  explorerBaseUrl: HOSTILE_URL,
  marketContractId: HOSTILE_CONTRACT,
  squadContractId: HOSTILE_CONTRACT,
  marketContractVersion: "v1.2.3-beta_1+build!",
  squadContractVersion: "v2.0.0-rc_1+build!",
  pollIntervalMs: 5000,
  telegramWebhookUrl: null,
  botToken: "0000000000:REDACTED-TEST-TOKEN",
  telegramChatId: "-1001234567890",
  allowedChatIds: ["-1001234567890"],
  operatorChatIds: [],
  notificationCategories: [],
  channelPreviewMode: false,
};

function makeDecodedEvent(source, payload, overrides = {}) {
  return {
    source,
    contractId: HOSTILE_CONTRACT,
    version: "v1.0-beta_1",
    ledger: 123456,
    txHash: VALID_TX_HASH,
    at: NOW_SEC,
    eventId: "123456-0",
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload,
    ...overrides,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// ── 1. Strict Checker Unit Tests (Boundaries & Failure Cases) ───────────────
// ═════════════════════════════════════════════════════════════════════════════

test("strict checker: accepts valid balanced entities, nested entities, links, code, and blockquotes", () => {
  assertStrictMarkdownV2("Plain text 123", "plain");
  assertStrictMarkdownV2("*bold* _italic_ __underline__ ~strike~ ||spoiler||", "entities");
  assertStrictMarkdownV2("*bold _nested italic_ and `inline.code-1`*", "nested");
  assertStrictMarkdownV2("```\ncode block with . - * _ # !\n```", "pre block");
  assertStrictMarkdownV2("`code with \\` backtick and \\\\ slash`", "code escapes");
  assertStrictMarkdownV2("[*bold link* \\#1](https://example.invalid/a\\)b)", "link");
  assertStrictMarkdownV2(">quoted line\\.\n>second line\\!", "blockquote");
  assertStrictMarkdownV2("**>expandable quote\\.", "expandable blockquote");

  const allEscaped = Array.from(MDV2_RESERVED_CHARS)
    .map((c) => `\\${c}`)
    .join(" ");
  assertStrictMarkdownV2(allEscaped, "all 18 reserved escaped");
});

test("strict checker: rejects unescaped reserved characters outside and inside formatting entities", () => {
  for (const ch of MDV2_RESERVED_CHARS) {
    if (ch === ">" || ch === "*" || ch === "_" || ch === "~" || ch === "`") continue;
    const res = checkMarkdownV2(`text ${ch} tail`);
    assert.equal(res.valid, false, `Expected unescaped '${ch}' to fail`);
  }

  const boldHash = checkMarkdownV2("*Market #42*");
  assert.equal(boldHash.valid, false);
  assert.ok(boldHash.violations.some((v) => v.kind === "reserved" && v.char === "#"));

  const linkDot = checkMarkdownV2("[View tx.](https://example.invalid)");
  assert.equal(linkDot.valid, false);
  assert.ok(linkDot.violations.some((v) => v.kind === "reserved" && v.char === "."));

  const midLineGt = checkMarkdownV2("a > b");
  assert.equal(midLineGt.valid, false);
  assert.ok(midLineGt.violations.some((v) => v.kind === "reserved" && v.char === ">"));
});

test("strict checker: rejects unbalanced, overlapping, unclosed, and empty entities", () => {
  const unclosed = checkMarkdownV2("*unclosed bold");
  assert.equal(unclosed.valid, false);
  assert.ok(unclosed.violations.some((v) => v.kind === "unclosed"));

  const overlap = checkMarkdownV2("*bold _italic* text_");
  assert.equal(overlap.valid, false);
  assert.ok(overlap.violations.some((v) => v.kind === "unbalanced"));

  const doubleStar = checkMarkdownV2("**CommonMark bold**");
  assert.equal(doubleStar.valid, false);
  assert.ok(doubleStar.violations.some((v) => v.kind === "empty_entity"));

  const emptyCode = checkMarkdownV2("``");
  assert.equal(emptyCode.valid, false);
  assert.ok(emptyCode.violations.some((v) => v.kind === "empty_entity"));

  const emptyUrl = checkMarkdownV2("[View]()");
  assert.equal(emptyUrl.valid, false);
  assert.ok(emptyUrl.violations.some((v) => v.kind === "empty_entity"));
});

test("strict checker: rejects lone trailing backslashes and invalid link URL escapes", () => {
  const trailing = checkMarkdownV2("trailing \\");
  assert.equal(trailing.valid, false);
  assert.ok(trailing.violations.some((v) => v.kind === "escape"));

  const trailingInCode = checkMarkdownV2("`unclosed \\");
  assert.equal(trailingInCode.valid, false);
  assert.ok(trailingInCode.violations.some((v) => v.kind === "escape"));

  const badUrlEscape = checkMarkdownV2("[link](https://example.invalid/\\.)");
  assert.equal(badUrlEscape.valid, false);
  assert.ok(badUrlEscape.violations.some((v) => v.kind === "escape"));

  const unescapedParenUrl = checkMarkdownV2("[link](https://example.invalid/a)b)");
  assert.equal(unescapedParenUrl.valid, false);
  assert.ok(unescapedParenUrl.violations.some((v) => v.kind === "reserved" && v.char === ")"));
});

// ═════════════════════════════════════════════════════════════════════════════
// ── 2. Notification Builders with Hostile Inputs ────────────────────────────
// ═════════════════════════════════════════════════════════════════════════════

test("notification builder: formatEvent (all 15 notifiable event types + preview mode)", () => {
  const hostileEvents = [
    makeDecodedEvent("market", {
      name: "claim_created",
      claimId: 42,
      category: HOSTILE_TEXT,
      creator: HOSTILE_ADDR,
    }),
    makeDecodedEvent("market", {
      name: "claim_challenged",
      claimId: 42,
      stake: 123_456_789n,
      challenger: HOSTILE_ADDR,
    }),
    makeDecodedEvent("market", {
      name: "claim_resolved",
      claimId: 42,
      winnerSide: 1,
      confidence: 85,
      summary: HOSTILE_TEXT,
      evidenceHash: HOSTILE_TEXT,
    }),
    makeDecodedEvent("market", { name: "claim_cancelled", claimId: 42 }),
    makeDecodedEvent("market", {
      name: "market_settled",
      claimId: 42,
      totalPaid: 100_000_000n,
      totalFees: 5_000_000n,
      owedToChallengers: 95_000_000n,
      dust: 0n,
    }),
    makeDecodedEvent("market", {
      name: "challenger_paid",
      claimId: 42,
      challenger: HOSTILE_ADDR,
      stake: 50_000_000n,
      gross: 80_000_000n,
      fee: 2_000_000n,
      net: 78_000_000n,
    }),
    makeDecodedEvent("market", {
      name: "fee_claimed",
      amount: 5_000_000n,
      recipient: HOSTILE_ADDR,
    }),
    makeDecodedEvent("market", {
      name: "withdrawal",
      amount: 10_000_000n,
      to: HOSTILE_ADDR,
    }),
    makeDecodedEvent("market", {
      name: "withdrawal_pending",
      amount: 10_000_000n,
      to: HOSTILE_ADDR,
    }),
    makeDecodedEvent("squad", {
      name: "market_created",
      marketId: 7,
      question: HOSTILE_TEXT,
      captain: HOSTILE_ADDR,
      feeBps: 250,
      deadline: NOW_SEC + 3600,
    }),
    makeDecodedEvent("squad", {
      name: "deposited",
      marketId: 7,
      amount: 25_000_000n,
      side: 1,
      participant: HOSTILE_ADDR,
      shares: 25_000_000n,
    }),
    makeDecodedEvent("squad", {
      name: "withdrawn",
      marketId: 7,
      amount: 10_000_000n,
      side: 2,
      participant: HOSTILE_ADDR,
    }),
    makeDecodedEvent("squad", {
      name: "resolved",
      marketId: 7,
      result: 1,
      poolA: 100_000_000n,
      poolB: 50_000_000n,
    }),
    makeDecodedEvent("squad", {
      name: "claimed",
      marketId: 7,
      participant: HOSTILE_ADDR,
      gross: 150_000_000n,
      fee: 3_750_000n,
      net: 146_250_000n,
    }),
    makeDecodedEvent("squad", {
      name: "fees_claimed",
      amount: 3_750_000n,
      recipient: HOSTILE_ADDR,
    }),
  ];

  for (const event of hostileEvents) {
    const rendered = formatEvent(HOSTILE_CONFIG, event);
    assert.ok(rendered !== null, `Expected non-null output for ${event.payload.name}`);
    assertStrictMarkdownV2(rendered, `formatEvent(${event.payload.name})`);

    const previewRendered = formatEvent(
      { ...HOSTILE_CONFIG, channelPreviewMode: true },
      event,
    );
    assert.ok(previewRendered !== null);
    assertStrictMarkdownV2(previewRendered, `formatEvent(${event.payload.name}, preview)`);
  }
});

test("notification builder: formatFallbackEvent", () => {
  const rendered = formatFallbackEvent(
    HOSTILE_CONFIG,
    {
      source: "market",
      contractId: HOSTILE_CONTRACT,
      ledger: 123456,
      txHash: VALID_TX_HASH,
    },
    HOSTILE_TEXT,
  );
  assertStrictMarkdownV2(rendered, "formatFallbackEvent");
});

test("notification builder: formatDigest (flat & grouped), startupMessage, previewPendingDigest, displayUsdcMarkdownV2", () => {
  const events = [
    makeDecodedEvent("market", {
      name: "claim_created",
      claimId: 1,
      category: HOSTILE_TEXT,
      creator: HOSTILE_ADDR,
    }),
    makeDecodedEvent("squad", {
      name: "market_created",
      marketId: 2,
      question: HOSTILE_TEXT,
      captain: HOSTILE_ADDR,
      feeBps: 100,
      deadline: NOW_SEC + 3600,
    }),
  ];

  const flatDigest = formatDigest(events, { grouped: false });
  assert.ok(flatDigest);
  assertStrictMarkdownV2(flatDigest, "formatDigest(flat)");

  const groupedDigest = formatDigest(events, { grouped: true });
  assert.ok(groupedDigest);
  assertStrictMarkdownV2(groupedDigest, "formatDigest(grouped)");

  const startup = startupMessage({
    config: HOSTILE_CONFIG,
    version: HOSTILE_TEXT,
    resumeLedgers: [
      { source: "market", ledger: 12345 },
      { source: "squad", ledger: null },
    ],
  });
  assertStrictMarkdownV2(startup, "startupMessage");

  const preview = previewPendingDigest({
    peek: () => events,
    nextRunAtMs: () => NOW_MS + 60_000,
  });
  assertStrictMarkdownV2(preview.message, "previewPendingDigest(non-empty)");

  const emptyPreview = previewPendingDigest({
    peek: () => [],
    nextRunAtMs: () => null,
  });
  assertStrictMarkdownV2(emptyPreview.message, "previewPendingDigest(empty)");

  assertStrictMarkdownV2(displayUsdcMarkdownV2(123_456_789n), "displayUsdcMarkdownV2");
});

// ═════════════════════════════════════════════════════════════════════════════
// ── 3. Summary Builders with Hostile Inputs ─────────────────────────────────
// ═════════════════════════════════════════════════════════════════════════════

test("summary builder: activitySummaryMessage", () => {
  const activity = activitySummaryMessage({
    window: { from: 1000, to: 2000 },
    claimsCreated: 3,
    claimsChallenged: 2,
    claimsResolved: 1,
    squadDeposits: 4,
    squadWithdrawals: 1,
    other: 5,
    totalStake: 150_000_000n,
    totalDepositVolume: 250_000_000n,
  });
  assertStrictMarkdownV2(activity, "activitySummaryMessage");
});

test("summary builder: feeSummaryMessage (empty & populated)", () => {
  const emptyFees = feeSummaryMessage({
    total: 0n,
    byContract: [],
    byRecipient: [],
    count: 0,
  });
  assertStrictMarkdownV2(emptyFees, "feeSummaryMessage(empty)");

  const fees = feeSummaryMessage({
    total: 12_345_678n,
    byContract: [{ contractId: HOSTILE_CONTRACT, total: 12_345_678n }],
    byRecipient: [{ recipient: HOSTILE_ADDR, total: 12_345_678n }],
    count: 2,
  });
  assertStrictMarkdownV2(fees, "feeSummaryMessage(populated)");
});

test("summary builder: closingSoonMessage (empty & populated)", () => {
  assertStrictMarkdownV2(closingSoonMessage([], NOW_MS), "closingSoonMessage(empty)");

  const closing = closingSoonMessage(
    [
      {
        marketId: 99,
        deadline: NOW_SEC + 1800,
        question: HOSTILE_TEXT,
        captain: HOSTILE_ADDR,
        feeBps: 100,
      },
    ],
    NOW_MS,
  );
  assertStrictMarkdownV2(closing, "closingSoonMessage(populated)");
});

test("summary builder: leaderboardMessage (empty & populated)", () => {
  assertStrictMarkdownV2(leaderboardMessage([]), "leaderboardMessage(empty)");

  const lb = leaderboardMessage([
    {
      challenger: HOSTILE_ADDR,
      address: HOSTILE_ADDR,
      stake: 50_000_000n,
      net: 25_000_000n,
      wins: 3,
    },
  ]);
  assertStrictMarkdownV2(lb, "leaderboardMessage(populated)");
});

test("summary builder: squadFlowsMessage (empty, single & multi-market)", () => {
  assertStrictMarkdownV2(squadFlowsMessage([]), "squadFlowsMessage(empty)");

  const single = squadFlowsMessage({
    marketId: 7,
    deposits: 100_000_000n,
    withdrawals: 25_000_000n,
    net: 75_000_000n,
    uniqueParticipants: 2,
    sides: [
      {
        side: 1,
        sideLabel: HOSTILE_TEXT,
        deposits: 100_000_000n,
        withdrawals: 25_000_000n,
        net: 75_000_000n,
        uniqueParticipants: 2,
      },
    ],
  });
  assertStrictMarkdownV2(single, "squadFlowsMessage(single)");

  const multi = squadFlowsMessage([
    {
      marketId: 7,
      deposits: 100_000_000n,
      withdrawals: 25_000_000n,
      net: 75_000_000n,
      uniqueParticipants: 2,
      sides: [
        {
          side: 1,
          sideLabel: HOSTILE_TEXT,
          deposits: 100_000_000n,
          withdrawals: 25_000_000n,
          net: 75_000_000n,
          uniqueParticipants: 2,
        },
      ],
    },
    {
      marketId: 8,
      deposits: 10_000_000n,
      withdrawals: 20_000_000n,
      net: -10_000_000n,
      uniqueParticipants: 1,
      sides: [],
    },
  ]);
  assertStrictMarkdownV2(multi, "squadFlowsMessage(multi)");
});

// ═════════════════════════════════════════════════════════════════════════════
// ── 4. Command Builders with Hostile Inputs ─────────────────────────────────
// ═════════════════════════════════════════════════════════════════════════════

test("command builder: aboutMessage", () => {
  assertStrictMarkdownV2(aboutMessage(HOSTILE_CONFIG, HOSTILE_TEXT), "aboutMessage");
});

test("command builder: helpMessage & helpDetailMessage", () => {
  assertStrictMarkdownV2(helpMessage(HOSTILE_CONFIG), "helpMessage");
  assertStrictMarkdownV2(helpDetailMessage("status", HOSTILE_CONFIG), "helpDetailMessage(status)");
  assertStrictMarkdownV2(helpDetailMessage(HOSTILE_TEXT, HOSTILE_CONFIG), "helpDetailMessage(hostile)");
});

test("command builder: contractsMessage (hostile explorer URL, versions & network)", () => {
  assertStrictMarkdownV2(
    contractsMessage({
      ...HOSTILE_CONFIG,
      network: "custom-net_v1.2!",
      marketContractId: VALID_CONTRACT,
      squadContractId: VALID_CONTRACT,
    }),
    "contractsMessage(hostile explorer URL)",
  );
});

test("command builder: statusMessage & lastEventMessage", () => {
  const sampleEvent = makeDecodedEvent("market", {
    name: "claim_created",
    claimId: 42,
    category: HOSTILE_TEXT,
    creator: HOSTILE_ADDR,
  });
  const pollerStatus = {
    startedAt: NOW_MS - 60_000,
    running: true,
    stopping: false,
    paused: false,
    cycles: 10,
    consecutiveFailures: 1,
    latestLedger: 123456,
    oldestLedger: 100000,
    chainClockAt: NOW_MS - 1_000,
    lastPollAt: NOW_MS - 1_000,
    lastSuccessAt: NOW_MS - 2_000,
    eventsProcessed: 42,
    eventsSkipped: 3,
    eventsDeduplicated: 1,
    notificationsSent: 10,
    notificationsFailed: 1,
    notificationsDropped: 0,
    pagesScanned: 20,
    emptyPages: 5,
    lastCyclePages: 2,
    lastCycleEmptyPages: 1,
    cursorRewinds: 1,
    restartGaps: 1,
    lastRestartGap: { source: "market", missedLedgers: 5, at: NOW_MS - 5_000 },
    lastError: { at: NOW_MS - 3_000, message: HOSTILE_TEXT },
    targets: [
      {
        source: "market",
        version: "v1.2.3-beta_1+build!",
        contractId: HOSTILE_CONTRACT,
        cursor: "cursor_token-123`\\*[]()",
        lastEventLedger: 123456,
        lastEvent: sampleEvent,
        cursorStalled: false,
        cyclesWithoutAdvance: 0,
        cursorStale: false,
        rewindFromLedger: null,
        gapLedgers: 5,
        cursorResetAt: NOW_MS - 5_000,
        cursorUnreadable: false,
        consecutiveErrors: 1,
        lastError: HOSTILE_TEXT,
      },
    ],
  };

  assertStrictMarkdownV2(statusMessage(HOSTILE_CONFIG, pollerStatus, NOW_MS), "statusMessage");
  assertStrictMarkdownV2(lastEventMessage(HOSTILE_CONFIG, pollerStatus), "lastEventMessage");
});

test("command builder: healthMessage", () => {
  const pollerStatus = {
    startedAt: NOW_MS - 60_000,
    running: true,
    stopping: false,
    paused: false,
    cycles: 10,
    consecutiveFailures: 2,
    latestLedger: 123456,
    oldestLedger: 100000,
    chainClockAt: NOW_MS - 1_000,
    lastPollAt: NOW_MS - 1_000,
    lastSuccessAt: NOW_MS - 2_000,
    eventsProcessed: 42,
    eventsSkipped: 0,
    notificationsSent: 10,
    notificationsFailed: 1,
    pagesScanned: 20,
    emptyPages: 5,
    lastCyclePages: 2,
    lastCycleEmptyPages: 1,
    cursorRewinds: 0,
    restartGaps: 1,
    lastRestartGap: { source: "market", missedLedgers: 5, at: NOW_MS - 5_000 },
    lastError: { at: NOW_MS - 3_000, message: HOSTILE_TEXT },
    targets: [
      {
        source: "market",
        version: "v1",
        contractId: HOSTILE_CONTRACT,
        cursor: "cursor_token-123`\\*[]()",
        lastEventLedger: 123456,
        cursorStale: false,
        rewindFromLedger: null,
        gapLedgers: 5,
        cursorResetAt: NOW_MS - 5_000,
        cursorUnreadable: false,
        lastError: HOSTILE_TEXT,
      },
    ],
  };

  assertStrictMarkdownV2(healthMessage(HOSTILE_CONFIG, pollerStatus, NOW_MS), "healthMessage");
});

test("command builder: statsMessage", () => {
  assertStrictMarkdownV2(
    statsMessage(
      {
        uptimeMs: 120_000,
        eventsProcessed: 42,
        notificationsSent: 10,
        errors: 1,
        lastEventAt: NOW_MS - 5_000,
      },
      NOW_MS,
    ),
    "statsMessage",
  );
});

test("command builder: eventsMessage", () => {
  const sampleEvent = makeDecodedEvent("market", {
    name: "claim_created",
    claimId: 42,
    category: HOSTILE_TEXT,
    creator: HOSTILE_ADDR,
  });
  assertStrictMarkdownV2(eventsMessage([sampleEvent], 1, 1), "eventsMessage");
});

test("command builder: categoriesMessage", () => {
  assertStrictMarkdownV2(
    categoriesMessage({ [HOSTILE_TEXT]: 5 }),
    "categoriesMessage",
  );
});

test("command builder: claimNotSeenMessage & claimTimelineMessage", () => {
  const sampleEvent = makeDecodedEvent("market", {
    name: "claim_created",
    claimId: 42,
    category: HOSTILE_TEXT,
    creator: HOSTILE_ADDR,
  });
  assertStrictMarkdownV2(claimNotSeenMessage(42), "claimNotSeenMessage");
  assertStrictMarkdownV2(
    claimTimelineMessage(42, [sampleEvent], HOSTILE_CONFIG),
    "claimTimelineMessage",
  );
});

test("command builder: filtersMessage", () => {
  assertStrictMarkdownV2(
    filtersMessage({
      notificationCategories: [HOSTILE_TEXT],
      minStakeUsdc: "10.50",
    }),
    "filtersMessage",
  );
});

test("command builder: followQuotaMessage", () => {
  assertStrictMarkdownV2(
    followQuotaMessage(new FollowStoreError("per-chat follow limit reached (10)"), "chat-1"),
    "followQuotaMessage(per-chat)",
  );
  assertStrictMarkdownV2(
    followQuotaMessage(new FollowStoreError("total follow limit reached (100)"), "chat-1"),
    "followQuotaMessage(global)",
  );
  assertStrictMarkdownV2(
    followQuotaMessage(new FollowStoreError(HOSTILE_TEXT), "chat-1"),
    "followQuotaMessage(generic)",
  );
});

test("command builder: matchPreview, menu, pause, resume, pong, commandArgumentTooLong, prompts", () => {
  assertStrictMarkdownV2(matchPreviewMessage(HOSTILE_TEXT, 3), "matchPreviewMessage");
  assertStrictMarkdownV2(matchPreviewInvalidMessage(HOSTILE_TEXT), "matchPreviewInvalidMessage");
  assertStrictMarkdownV2(menuMessage(), "menuMessage");
  assertStrictMarkdownV2(PAUSE_PROMPT, "PAUSE_PROMPT");
  assertStrictMarkdownV2(CLAIM_USAGE_MESSAGE, "CLAIM_USAGE_MESSAGE");
  assertStrictMarkdownV2(pauseMessage("paused"), "pauseMessage(paused)");
  assertStrictMarkdownV2(pauseMessage("already-paused"), "pauseMessage(already-paused)");
  assertStrictMarkdownV2(pauseMessage("stopped"), "pauseMessage(stopped)");
  assertStrictMarkdownV2(resumeMessage("resumed"), "resumeMessage(resumed)");
  assertStrictMarkdownV2(resumeMessage("already-running"), "resumeMessage(already-running)");
  assertStrictMarkdownV2(resumeMessage("stopped"), "resumeMessage(stopped)");
  assertStrictMarkdownV2(escapeMd(pongMessage(42)), "escapeMd(pongMessage)");
  assertStrictMarkdownV2(
    commandArgumentTooLongMessage(64),
    "commandArgumentTooLongMessage",
  );
});
