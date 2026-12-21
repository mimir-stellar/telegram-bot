/**
 * Property-based tests verifying agreement between `formatUsdc` (decode.ts)
 * and `displayUsdc` / `displayUsdcMarkdownV2` (amount-display.ts).
 *
 * Checks that:
 * 1. `formatUsdc` round-trips every `bigint` (including negative, zero, and
 *    i128 boundaries) to exact atomic 7-decimal units.
 * 2. `displayUsdc` emits properly comma-grouped strings whose parsed value
 *    agrees with `formatUsdc` truncated toward zero to `maxDecimals`, and
 *    round-trips exactly when `maxDecimals === 7`.
 * 3. `bigint` and decimal `string` inputs to `displayUsdc` agree identically.
 * 4. Invalid option / input boundaries fail closed.
 *
 * Uses a deterministic seeded PRNG (no external dependencies).
 */
import assert from "node:assert/strict";
import test from "node:test";

import { formatUsdc, USDC_UNIT } from "../dist/stellar/decode.js";
import {
  displayUsdc,
  displayUsdcMarkdownV2,
} from "../dist/notifications/amount-display.js";

const USDC_DECIMALS = 7;
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;

// ── Seeded PRNG (Mulberry32) ─────────────────────────────────────────────────

class SeededRandom {
  constructor(seed = 0x51e11a4) {
    this.seed = seed >>> 0;
  }

  nextU32() {
    let t = (this.seed = (this.seed + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }

  nextInt(min, max) {
    return min + (this.nextU32() % (max - min + 1));
  }

  nextBool() {
    return (this.nextU32() & 1) === 1;
  }

  /** Uniform random unsigned bigint in [0, 2^bits - 1]. */
  nextUnsignedBits(bits) {
    let result = 0n;
    let remaining = bits;
    while (remaining > 0) {
      const chunk = Math.min(32, remaining);
      const val = BigInt(this.nextU32() >>> (32 - chunk));
      result = (result << BigInt(chunk)) | val;
      remaining -= chunk;
    }
    return result;
  }

  /** Random signed i128 across varied bit widths to hit small, medium, and huge magnitudes. */
  nextI128() {
    const bucket = this.nextInt(0, 5);
    let mag;
    if (bucket === 0) {
      // Sub-unit and small amounts
      mag = this.nextUnsignedBits(24);
    } else if (bucket === 1) {
      // Typical market amounts (up to ~2^48 units)
      mag = this.nextUnsignedBits(48);
    } else if (bucket === 2) {
      // Around 64-bit boundaries
      mag = this.nextUnsignedBits(64);
    } else if (bucket === 3) {
      // Full 127-bit magnitude
      mag = this.nextUnsignedBits(127);
    } else if (bucket === 4) {
      // Exact multiples of 10^k to exercise trailing-zero trimming
      const k = this.nextInt(0, 12);
      const base = this.nextUnsignedBits(40);
      mag = base * 10n ** BigInt(k);
      if (mag > I128_MAX) mag = mag % I128_MAX;
    } else {
      // Near I128_MAX / I128_MIN
      const offset = this.nextUnsignedBits(32);
      return this.nextBool() ? I128_MAX - offset : I128_MIN + offset;
    }
    return this.nextBool() ? -mag : mag;
  }
}

// ── Strict parsers & truncation reference ────────────────────────────────────

const FORMAT_USDC_RE = /^(-?)(0|[1-9]\d*)\.(\d{7})$/;
const GROUPED_INT_RE = /^(0|[1-9]\d{0,2}(?:,\d{3})*)$/;

/**
 * Parse a `formatUsdc` string back to atomic bigint units, asserting its
 * exact canonical 7-decimal ungrouped grammar.
 */
function parseFormattedUsdc(text) {
  const match = FORMAT_USDC_RE.exec(text);
  assert.ok(match, `formatUsdc output "${text}" did not match canonical grammar`);
  const [, sign, whole, frac] = match;
  const units = BigInt(whole) * USDC_UNIT + BigInt(frac);
  return sign === "-" ? -units : units;
}

/**
 * Parse a `displayUsdc` string back to atomic bigint units, asserting:
 * - valid optional leading `-`
 * - valid thousands-grouped integer part
 * - fractional part length within [minDecimals, maxDecimals]
 * - no extraneous trailing zeros beyond `minDecimals`
 */
function parseGroupedDisplayUsdc(text, minDecimals, maxDecimals) {
  const negative = text.startsWith("-");
  const unsigned = negative ? text.slice(1) : text;
  const dotParts = unsigned.split(".");
  assert.ok(
    dotParts.length === 1 || dotParts.length === 2,
    `displayUsdc output "${text}" has invalid decimal separators`,
  );

  const [groupedWhole, frac = ""] = dotParts;
  assert.match(
    groupedWhole,
    GROUPED_INT_RE,
    `displayUsdc integer part "${groupedWhole}" in "${text}" is not validly grouped`,
  );

  if (dotParts.length === 2) {
    assert.ok(
      /^\d+$/.test(frac),
      `displayUsdc fraction "${frac}" in "${text}" must be digits only`,
    );
    assert.ok(
      frac.length >= minDecimals && frac.length <= maxDecimals,
      `displayUsdc fraction length ${frac.length} in "${text}" out of [${minDecimals}, ${maxDecimals}]`,
    );
    if (frac.length > minDecimals) {
      assert.notStrictEqual(
        frac[frac.length - 1],
        "0",
        `displayUsdc output "${text}" retained trailing zero beyond minDecimals=${minDecimals}`,
      );
    }
  } else {
    assert.strictEqual(
      minDecimals,
      0,
      `displayUsdc output "${text}" omitted fraction despite minDecimals=${minDecimals}`,
    );
  }

  const ungroupedWhole = groupedWhole.replaceAll(",", "");
  const paddedFrac = frac.padEnd(USDC_DECIMALS, "0");
  const units = BigInt(ungroupedWhole) * USDC_UNIT + BigInt(paddedFrac);
  return negative ? -units : units;
}

/** Truncate atomic units toward zero to the given decimal precision (0..7). */
function truncateToPrecision(units, maxDecimals) {
  const quantum = 10n ** BigInt(USDC_DECIMALS - maxDecimals);
  return (units / quantum) * quantum;
}

/** Assert full agreement between `formatUsdc` and `displayUsdc` for one input & precision pair. */
function assertAgreement(units, minDecimals, maxDecimals) {
  const raw = formatUsdc(units);
  const parsedRaw = parseFormattedUsdc(raw);
  assert.strictEqual(
    parsedRaw,
    units,
    `formatUsdc round-trip failed for ${units} -> "${raw}"`,
  );

  const displayed = displayUsdc(units, { minDecimals, maxDecimals });
  const displayedFromString = displayUsdc(units.toString(), {
    minDecimals,
    maxDecimals,
  });
  assert.strictEqual(
    displayedFromString,
    displayed,
    `displayUsdc(bigint) and displayUsdc(string) disagreed for ${units}`,
  );

  const parsedDisplay = parseGroupedDisplayUsdc(
    displayed,
    minDecimals,
    maxDecimals,
  );
  const expectedTruncated = truncateToPrecision(units, maxDecimals);
  assert.strictEqual(
    parsedDisplay,
    expectedTruncated,
    `displayUsdc("${displayed}", {min:${minDecimals}, max:${maxDecimals}}) parsed to ${parsedDisplay}, expected ${expectedTruncated} for units=${units}`,
  );

  // Error bound: |units - parsedDisplay| < 10^(7 - maxDecimals)
  const quantum = 10n ** BigInt(USDC_DECIMALS - maxDecimals);
  const diff = units - parsedDisplay;
  const absDiff = diff < 0n ? -diff : diff;
  assert.ok(
    absDiff < quantum,
    `truncation error ${absDiff} >= quantum ${quantum} for units=${units}, maxDecimals=${maxDecimals}`,
  );

  // Full precision must be lossless
  if (maxDecimals === USDC_DECIMALS) {
    assert.strictEqual(parsedDisplay, parsedRaw);
  }

  // MarkdownV2 wrapper must unescape back to exact displayUsdc output
  const md = displayUsdcMarkdownV2(units, { minDecimals, maxDecimals });
  const unescaped = md.replace(/\\([_*[\]()~`>#+\-=|{}.!])/g, "$1");
  assert.strictEqual(unescaped, displayed);
}

// ── All 36 valid (minDecimals, maxDecimals) combinations ─────────────────────

const ALL_PRECISION_PAIRS = [];
for (let max = 0; max <= USDC_DECIMALS; max++) {
  for (let min = 0; min <= max; min++) {
    ALL_PRECISION_PAIRS.push([min, max]);
  }
}

// ── Boundary corpus ──────────────────────────────────────────────────────────

const BOUNDARY_VALUES = [
  // Zero and unit neighbors
  0n,
  1n,
  -1n,
  9n,
  -9n,
  10n,
  -10n,
  // Sub-cent and cent boundaries
  99_999n,
  -99_999n,
  100_000n,
  -100_000n,
  100_001n,
  -100_001n,
  // Whole-USDC boundaries
  USDC_UNIT - 1n,
  -(USDC_UNIT - 1n),
  USDC_UNIT,
  -USDC_UNIT,
  USDC_UNIT + 1n,
  -(USDC_UNIT + 1n),
  // Thousands-grouping boundaries
  999n * USDC_UNIT,
  -999n * USDC_UNIT,
  1_000n * USDC_UNIT,
  -1_000n * USDC_UNIT,
  999_999n * USDC_UNIT + 9_999_999n,
  -(999_999n * USDC_UNIT + 9_999_999n),
  1_000_000n * USDC_UNIT,
  -1_000_000n * USDC_UNIT,
  // JS safe integer and 64-bit boundaries
  BigInt(Number.MAX_SAFE_INTEGER),
  -BigInt(Number.MAX_SAFE_INTEGER),
  (1n << 63n) - 1n,
  -(1n << 63n),
  (1n << 64n) - 1n,
  -(1n << 64n),
  // i128 boundaries
  I128_MIN,
  I128_MIN + 1n,
  I128_MIN + USDC_UNIT,
  I128_MAX - USDC_UNIT,
  I128_MAX - 1n,
  I128_MAX,
];

// ── Tests ────────────────────────────────────────────────────────────────────

test("property: negative, zero, and i128 boundary values agree across all precision pairs", () => {
  for (const units of BOUNDARY_VALUES) {
    for (const [minDecimals, maxDecimals] of ALL_PRECISION_PAIRS) {
      assertAgreement(units, minDecimals, maxDecimals);
    }
  }
});

test("property: seeded random i128 sweep (500 cases) agrees between formatUsdc and displayUsdc", () => {
  const rng = new SeededRandom(0xc0ffee42);
  for (let i = 0; i < 500; i++) {
    const units = rng.nextI128();
    // Default precision (min=0, max=2)
    assertAgreement(units, 0, 2);
    // Full precision (min=0, max=7) and fixed full precision (min=7, max=7)
    assertAgreement(units, 0, 7);
    assertAgreement(units, 7, 7);
    // Random valid (min, max) pair
    const maxDecimals = rng.nextInt(0, USDC_DECIMALS);
    const minDecimals = rng.nextInt(0, maxDecimals);
    assertAgreement(units, minDecimals, maxDecimals);
  }
});

test("boundary: sub-precision negative values truncate to zero without losing sign semantics", () => {
  // -1 atomic unit (-0.0000001) at maxDecimals=2 truncates to 0n
  assertAgreement(-1n, 0, 2);
  assertAgreement(-1n, 2, 2);
  assertAgreement(-99_999n, 0, 2);
  assert.strictEqual(displayUsdc(-1n, { maxDecimals: 7 }), "-0.0000001");
  assert.strictEqual(formatUsdc(-1n), "-0.0000001");
});

test("boundary: invalid options and malformed inputs fail closed", () => {
  assert.throws(
    () => displayUsdc(0n, { minDecimals: 3, maxDecimals: 2 }),
    RangeError,
  );
  assert.throws(() => displayUsdc(0n, { maxDecimals: 8 }), RangeError);
  assert.throws(() => displayUsdc(0n, { minDecimals: -1 }), RangeError);
  assert.throws(() => displayUsdc(0n, { maxDecimals: 1.5 }), RangeError);
  assert.throws(() => displayUsdc(0n, { minDecimals: Number.NaN }), RangeError);
  assert.throws(() => displayUsdc(""), SyntaxError);
  assert.throws(() => displayUsdc("   "), SyntaxError);
  assert.throws(() => displayUsdc("12.34"), SyntaxError);
  assert.throws(() => displayUsdc("not-a-number"), SyntaxError);
});
