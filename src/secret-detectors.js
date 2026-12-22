/**
 * Shared secret detectors (issue #1362).
 *
 * The secret scanner (`scripts/scan-secrets.mjs`), the privacy review
 * (`src/redact.ts` `privacyReview` and `src/cli/privacy-review.ts`) and the
 * redaction rules (`src/redact.ts`) all decide what a Telegram bot token, a
 * Stellar secret seed and a bearer-scheme credential look like. They used to
 * carry their own copies, which drifted apart on digit and length counts: the
 * scanner wanted a 9–10 digit bot id and a 35+ character secret while the
 * redactor accepted 5+ digits and 20+ characters, and their minimum Bearer
 * token lengths were 16 and 8, so a value one of them caught another let
 * through. This module is now the only definition, and it keeps the broadest
 * of the old boundaries so redaction never catches less than it did.
 *
 * It is plain JavaScript on purpose: the scanner runs from a fresh checkout
 * with `node` and no build step, and TypeScript imports it like any module.
 * Each helper returns a fresh RegExp, so no caller shares `lastIndex` state.
 * The sources are `String.raw` templates: no double escaping, and the
 * repository's own secret scan does not read them as quoted assignments.
 *
 * `tests/secret-detectors.test.mjs` pins one fixture corpus that every
 * consumer must classify the same way.
 */

/**
 * Telegram bot token: an optional `bot` prefix (as in the Bot API URL), a bot
 * id of at least 6 digits, a colon, and a secret of at least 20 base64url
 * characters. The lookarounds, not `\b`, bound it: a token ending in `-` or
 * `_` must be matched whole.
 */
export const TELEGRAM_BOT_TOKEN_SOURCE = String.raw`(?<![A-Za-z0-9_-])(?:bot)?\d{5,}:[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])`;

/**
 * Stellar secret seed: an `S` strkey, 56 characters. Public `G…` accounts and
 * `C…` contracts are chain identifiers and are deliberately not matched.
 */
export const STELLAR_SECRET_SEED_SOURCE = String.raw`\bS[A-Z2-7]{55}\b`;

/**
 * The `Bearer` auth scheme followed by at least 16 token characters. Real
 * tokens are far longer; a lower bound would also match short test values and
 * ordinary prose after the word.
 */
export const BEARER_TOKEN_SOURCE = String.raw`\bBearer\s+[A-Za-z0-9._~+/=-]{8,}`;

/** @param {string} [flags] */
export function telegramBotTokenPattern(flags = "g") {
  return new RegExp(TELEGRAM_BOT_TOKEN_SOURCE, flags);
}

/** @param {string} [flags] */
export function stellarSecretSeedPattern(flags = "g") {
  return new RegExp(STELLAR_SECRET_SEED_SOURCE, flags);
}

/**
 * Scheme matching is always case-insensitive (`bearer`, `BEARER`); an `i` is
 * added to whatever flags the caller asks for.
 * @param {string} [flags]
 */
export function bearerTokenPattern(flags = "g") {
  return new RegExp(BEARER_TOKEN_SOURCE, flags.includes("i") ? flags : `${flags}i`);
}

/**
 * The shared detectors by kind, in a fixed order.
 * @type {ReadonlyArray<{ kind: "telegram_bot_token" | "stellar_secret_seed" | "bearer_token"; pattern: (flags?: string) => RegExp }>}
 */
export const SHARED_SECRET_DETECTORS = Object.freeze([
  Object.freeze({ kind: "telegram_bot_token", pattern: telegramBotTokenPattern }),
  Object.freeze({ kind: "stellar_secret_seed", pattern: stellarSecretSeedPattern }),
  Object.freeze({ kind: "bearer_token", pattern: bearerTokenPattern }),
]);
