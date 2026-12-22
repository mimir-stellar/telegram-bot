import assert from "node:assert/strict";
import test from "node:test";

import { scanText } from "../scripts/scan-secrets.mjs";
import { reviewText } from "../dist/cli/privacy-review.js";
import { privacyReview, redactText } from "../dist/redact.js";
import {
  BEARER_TOKEN_SOURCE,
  STELLAR_SECRET_SEED_SOURCE,
  TELEGRAM_BOT_TOKEN_SOURCE,
  bearerTokenPattern,
  stellarSecretSeedPattern,
  telegramBotTokenPattern,
} from "../src/secret-detectors.js";

// ── Pinned corpus (issue #1362) ──────────────────────────────────────────────
// Every consumer of the shared detectors must classify each entry the same
// way. Values are assembled at runtime so this file holds no secret-shaped
// literal and the repository scan stays clean.

const digits = (n) => "1234567890".repeat(2).slice(0, n);
const chars = (n) => "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789".repeat(2).slice(0, n);
const bot = (idLength, secretLength) => [digits(idLength), chars(secretLength)].join(":");

/** @type {Array<{ name: string; value: string; kind: "bot" | "seed" | "bearer" | null }>} */
const CORPUS = [
  // Telegram bot tokens.
  { name: "BotFather shape (10-digit id, 35-char secret)", value: bot(10, 35), kind: "bot" },
  { name: "9-digit id", value: bot(9, 35), kind: "bot" },
  { name: "minimum: 5-digit id, 20-char secret", value: bot(5, 20), kind: "bot" },
  { name: "Bot API URL path form", value: ["bot", bot(10, 35)].join(""), kind: "bot" },
  { name: "secret ending in '-'", value: [bot(9, 24), "-"].join(""), kind: "bot" },
  { name: "4-digit id is too short", value: bot(4, 35), kind: null },
  { name: "19-char secret is too short", value: bot(9, 19), kind: null },
  { name: "clock time", value: "12:30:45", kind: null },
  // Stellar secret seeds.
  { name: "S strkey seed", value: ["S", "A".repeat(55)].join(""), kind: "seed" },
  { name: "G public key", value: ["G", "A".repeat(55)].join(""), kind: null },
  { name: "C contract id", value: ["C", "A".repeat(55)].join(""), kind: null },
  { name: "55-char S strkey", value: ["S", "A".repeat(54)].join(""), kind: null },
  // Bearer-scheme values.
  { name: "Bearer with 16-char token", value: ["Bearer", chars(16)].join(" "), kind: "bearer" },
  { name: "minimum: Bearer with 8-char token", value: ["Bearer", chars(8)].join(" "), kind: "bearer" },
  { name: "lower-case bearer, 32-char token", value: ["bearer", chars(32)].join(" "), kind: "bearer" },
  { name: "Bearer with 7-char token", value: ["Bearer", chars(7)].join(" "), kind: null },
  { name: "scheme with a short word", value: ["Bearer", "realm"].join(" "), kind: null },
];

const SCANNER_NAMES = {
  "telegram-bot-token": "bot",
  "stellar-secret-seed": "seed",
  "bearer-token": "bearer",
};
const PRIVACY_RULES = { telegram_bot_token: "bot", stellar_seed: "seed", bearer_token: "bearer" };
const CLI_KINDS = { telegram_bot_token: "bot", secret_strkey: "seed", bearer_token: "bearer" };

const line = (value) => `note ${value} end`;

function scannerKinds(value) {
  return scanText("fixture.txt", line(value))
    .map((finding) => SCANNER_NAMES[finding.pattern])
    .filter(Boolean);
}

function privacyKinds(value) {
  return privacyReview(line(value))
    .findings.map((finding) => PRIVACY_RULES[finding.rule])
    .filter(Boolean);
}

function cliKinds(value) {
  return reviewText("fixture.txt", line(value))
    .map((finding) => CLI_KINDS[finding.kind])
    .filter(Boolean);
}

function detectorKinds(value) {
  const kinds = [];
  if (telegramBotTokenPattern().test(line(value))) kinds.push("bot");
  if (stellarSecretSeedPattern().test(line(value))) kinds.push("seed");
  if (bearerTokenPattern().test(line(value))) kinds.push("bearer");
  return kinds;
}

for (const entry of CORPUS) {
  const expected = entry.kind ? [entry.kind] : [];

  test(`corpus: ${entry.name} → ${entry.kind ?? "not a secret"} in every consumer`, () => {
    assert.deepEqual(detectorKinds(entry.value), expected, "shared detector");
    assert.deepEqual(scannerKinds(entry.value), expected, "scripts/scan-secrets.mjs");
    assert.deepEqual(privacyKinds(entry.value), expected, "redact.ts privacyReview");
    assert.deepEqual(cliKinds(entry.value), expected, "cli/privacy-review.ts reviewText");

    const redacted = redactText(line(entry.value));
    if (entry.kind) {
      assert.ok(!redacted.includes(entry.value), `redactText must hide ${entry.name}`);
      assert.match(redacted, /\[REDACTED\]/);
    } else {
      assert.equal(redacted, line(entry.value), `redactText must leave ${entry.name} alone`);
    }
  });
}

test("detector helpers return fresh RegExps with the shared sources", () => {
  const a = telegramBotTokenPattern();
  const b = telegramBotTokenPattern();
  assert.notEqual(a, b);
  assert.equal(a.source, new RegExp(TELEGRAM_BOT_TOKEN_SOURCE).source);
  assert.equal(stellarSecretSeedPattern().source, new RegExp(STELLAR_SECRET_SEED_SOURCE).source);
  assert.equal(bearerTokenPattern("").flags, "i");
  assert.equal(bearerTokenPattern().source, new RegExp(BEARER_TOKEN_SOURCE).source);
  // A global pattern used once does not leak lastIndex into the next caller.
  const sample = line(bot(9, 25));
  a.exec(sample);
  assert.ok(telegramBotTokenPattern().test(sample));
});

test("a token embedded in a Bot API URL is redacted whole", () => {
  const token = bot(10, 35);
  const url = ["https://api.telegram.org/bot", token, "/getMe"].join("");
  const out = redactText(url);
  assert.ok(!out.includes(token));
  assert.ok(!out.includes(digits(10)));
});
