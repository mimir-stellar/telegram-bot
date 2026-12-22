// tests/pagination.test.mjs
// Ported from Jest (#593) to node:test, which is what `npm test` runs.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  paginate,
  encodePaginationCallback,
  parsePaginationCallback,
  pageKeyboard,
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
} from "../dist/notifications/pagination.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Helper to extract callback data from InlineKeyboard buttons */
function getButtonData(keyboard) {
  return keyboard.inline_keyboard?.flat().map((b) => b.callback_data);
}

describe("paginate", () => {
  it("splits items into correct page sizes", () => {
    const items = [1, 2, 3, 4, 5];
    const pages = paginate(items, 2);
    assert.deepEqual(pages, [[1, 2], [3, 4], [5]]);
  });
  it("throws on non‑positive pageSize", () => {
    assert.throws(() => paginate([1, 2], 0));
  });
});

describe("encodePaginationCallback", () => {
  it("produces a string under 64 bytes", () => {
    const data = encodePaginationCallback("claims", 0);
    assert.ok(Buffer.byteLength(data, "utf8") <= 64);
    assert.match(data, /^pg:v1:claims:0$/);
  });

  it("rejects kinds with ':' or non-ASCII text", () => {
    assert.throws(() => encodePaginationCallback("claims:extra", 0), RangeError);
    assert.throws(() => encodePaginationCallback(":claims", 0), RangeError);
    assert.throws(() => encodePaginationCallback("claim\u00e9s", 0), RangeError);
    assert.throws(() => encodePaginationCallback("claims\u0000", 0), RangeError);
    assert.throws(() => encodePaginationCallback("", 0), RangeError);
  });

  it("rejects pages that are negative or not safe integers", () => {
    assert.throws(() => encodePaginationCallback("claims", -1), RangeError);
    assert.throws(() => encodePaginationCallback("claims", 1.5), RangeError);
    assert.throws(() => encodePaginationCallback("claims", Number.NaN), RangeError);
    assert.throws(() => encodePaginationCallback("claims", Number.POSITIVE_INFINITY), RangeError);
    assert.throws(() => encodePaginationCallback("claims", Number.MAX_SAFE_INTEGER + 1), RangeError);
    assert.throws(() => encodePaginationCallback("claims", "1"), RangeError);
  });

  it("enforces the 64-byte callback limit at the boundary", () => {
    const max = TELEGRAM_CALLBACK_DATA_MAX_BYTES;
    // "pg:v1:" (6) + kind + ":0" (2) => 56-byte kind fits exactly in 64 bytes.
    const exact = "k".repeat(max - "pg:v1:".length - ":0".length);
    const data = encodePaginationCallback(exact, 0);
    assert.equal(Buffer.byteLength(data, "utf8"), max);
    assert.equal(parsePaginationCallback(data)?.kind, exact);

    const tooLong = "k".repeat(max - "pg:v1:".length - ":0".length + 1);
    assert.throws(() => encodePaginationCallback(tooLong, 0), RangeError);
  });
});

describe("parsePaginationCallback", () => {
  it("parses valid payload", () => {
    const raw = encodePaginationCallback("markets", 2);
    const parsed = parsePaginationCallback(raw);
    assert.deepEqual(parsed, { kind: "markets", page: 2 });
  });
  it("rejects malformed strings", () => {
    assert.equal(parsePaginationCallback("invalid"), null);
    assert.equal(parsePaginationCallback("pg:v2:claims:0"), null); // wrong version
    assert.equal(parsePaginationCallback("pg:v1:claims:-1"), null); // negative page
    assert.equal(parsePaginationCallback("pg:v1::0"), null); // empty kind
    assert.equal(parsePaginationCallback("pg:v1:claims:"), null); // empty page
    assert.equal(parsePaginationCallback("pg:v1:claims:1.5"), null); // non-integer page
    assert.equal(parsePaginationCallback("pg:v1:claims:9007199254740992"), null); // unsafe page
    assert.equal(parsePaginationCallback("pg:v1:claim\u00e9s:0"), null); // non-ASCII kind
    assert.equal(parsePaginationCallback("pg:v1:cl\u0000aims:0"), null); // control char kind
    assert.equal(parsePaginationCallback("pg:v1:a:b:0"), null); // extra colon
  });
  it("rejects overly long payloads", () => {
    const long = "pg:" + "v1:" + "x".repeat(100) + ":0";
    assert.ok(Buffer.byteLength(long, "utf8") > 64);
    assert.equal(parsePaginationCallback(long), null);
  });
});

describe("pageKeyboard", () => {
  const kind = "leaderboard";
  it("omits Prev on first page", () => {
    const kb = pageKeyboard(kind, 0, 3);
    const data = getButtonData(kb);
    assert.deepEqual(data, [encodePaginationCallback(kind, 1)]);
  });
  it("omits Next on last page", () => {
    const kb = pageKeyboard(kind, 2, 3);
    const data = getButtonData(kb);
    assert.deepEqual(data, [encodePaginationCallback(kind, 1)]);
  });
  it("shows both on middle page", () => {
    const kb = pageKeyboard(kind, 1, 3);
    const data = getButtonData(kb);
    assert.deepEqual(data, [
      encodePaginationCallback(kind, 0),
      encodePaginationCallback(kind, 2),
    ]);
  });
  it("rejects an invalid kind or page instead of encoding it", () => {
    assert.throws(() => pageKeyboard("bad:kind", 1, 3), RangeError);
    assert.throws(() => pageKeyboard(kind, Number.POSITIVE_INFINITY, 3), RangeError);
  });
});

describe("pagination module source", () => {
  it("resolves from TypeScript source without a hand-maintained JS copy", () => {
    const tsPath = path.resolve(__dirname, "../src/notifications/pagination.ts");
    const jsPath = path.resolve(__dirname, "../src/notifications/pagination.js");
    assert.equal(existsSync(tsPath), true);
    assert.equal(existsSync(jsPath), false);
  });
});
