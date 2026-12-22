// src/notifications/pagination.ts
// Utilities for paginating list‑style replies and generating inline keyboards.
// The implementation is deliberately lightweight and does not depend on any
// runtime state other than the parameters passed in.

import { InlineKeyboard } from "grammy";

/** Version identifier for the pagination callback payload. */
const CALLBACK_VERSION = "v1" as const;

/** Maximum byte size for any Telegram callback_data payload. */
export const TELEGRAM_CALLBACK_DATA_MAX_BYTES = 64;

/**
 * Printable ASCII, excluding `:` and empty strings. The callback format uses
 * `:` as its field separator, and Telegram limits callback_data to ASCII bytes
 * within 64 bytes.
 */
const KIND_PATTERN = /^[\x20-\x7e]+$/;

/** Return true when `kind` is a non-empty ASCII kind without `:`. */
function isValidKind(kind: unknown): kind is string {
  return (
    typeof kind === "string" &&
    kind.length > 0 &&
    !kind.includes(":") &&
    KIND_PATTERN.test(kind)
  );
}

/** Return true when `page` is a non-negative safe integer. */
function isValidPage(page: unknown): page is number {
  return typeof page === "number" && Number.isSafeInteger(page) && page >= 0;
}

/**
 * Chunk an array of items into pages of a given size.
 *
 * @param items   The full list of items to paginate.
 * @param pageSize Number of items per page (must be > 0).
 * @returns An array where each element is the slice of items for that page.
 */
export function paginate<T>(items: readonly T[], pageSize: number): T[][] {
  if (pageSize <= 0) throw new Error("pageSize must be greater than zero");
  const pages: T[][] = [];
  for (let i = 0; i < items.length; i += pageSize) {
    pages.push(items.slice(i, i + pageSize));
  }
  return pages;
}

/**
 * Encode pagination callback data.
 *
 * The format is `pg:<version>:<kind>:<page>` where:
 *   - `pg` is a short prefix to avoid collisions with existing payloads.
 *   - `<version>` allows future structural changes.
 *   - `<kind>` identifies the list being paginated (e.g. "claims"). It must be
 *     a non-empty printable ASCII string without `:`.
 *   - `<page>` is a 0‑based page index. It must be a non-negative safe integer.
 *
 * The resulting string is guaranteed to be ASCII and at most 64 bytes. Throws a
 * `RangeError` when an argument is invalid or the encoded payload would exceed
 * the 64‑byte Telegram callback limit.
 */
export function encodePaginationCallback(kind: string, page: number): string {
  if (!isValidKind(kind)) {
    throw new RangeError(
      "pagination callback kind must be non-empty printable ASCII without ':'",
    );
  }
  if (!isValidPage(page)) {
    throw new RangeError("pagination callback page must be a non-negative safe integer");
  }
  const data = `pg:${CALLBACK_VERSION}:${kind}:${page}`;
  if (Buffer.byteLength(data, "utf8") > TELEGRAM_CALLBACK_DATA_MAX_BYTES) {
    throw new RangeError(
      `pagination callback data exceeds ${TELEGRAM_CALLBACK_DATA_MAX_BYTES} bytes`,
    );
  }
  return data;
}

/**
 * Parse a pagination callback string.
 * Returns an object with `kind` and `page` if parsing succeeds and the payload
 * is within size limits; otherwise returns `null`.
 */
export function parsePaginationCallback(
  raw: unknown,
): { kind: string; page: number } | null {
  if (typeof raw !== "string") return null;
  if (Buffer.byteLength(raw, "utf8") > TELEGRAM_CALLBACK_DATA_MAX_BYTES) return null;
  const parts = raw.split(":");
  // Expected: ["pg", version, kind, page]
  if (parts.length !== 4) return null;
  const [prefix, version, kind, pageStr] = parts;
  if (prefix !== "pg" || version !== CALLBACK_VERSION) return null;
  if (!pageStr || !isValidKind(kind)) return null;
  const page = Number(pageStr);
  if (!isValidPage(page)) return null;
  return { kind, page };
}

/**
 * Build an inline keyboard for pagination.
 *
 * @param kind   Identifier for the list type (passed to the callback encoder).
 * @param page   Current 0‑based page index.
 * @param pages  Total number of pages.
 * @returns InlineKeyboard with "Prev" / "Next" buttons where applicable.
 * @throws RangeError when `kind` or the emitted page numbers are invalid for
 *         {@link encodePaginationCallback}.
 */
export function pageKeyboard(
  kind: string,
  page: number,
  pages: number,
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const hasPrev = page > 0;
  const hasNext = page < pages - 1;

  if (hasPrev) {
    keyboard.text("◀ Prev", encodePaginationCallback(kind, page - 1));
  }
  if (hasNext) {
    // Add a new row if we already added a Prev button for better layout.
    if (hasPrev) keyboard.row();
    keyboard.text("Next ▶", encodePaginationCallback(kind, page + 1));
  }
  return keyboard;
}
