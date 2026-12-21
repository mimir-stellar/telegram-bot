/**
 * Fast topic inspection helpers for Soroban events.
 *
 * Decoding full event values (`scValToNative` on `event.value`) is the dominant
 * CPU cost when scanning busy contracts. `peekEventName` extracts only the
 * event name symbol from `topic[0]` without touching subsequent topics or the
 * payload value, allowing callers to filter or count events cheaply.
 *
 * The event name is almost always an ScVal symbol or string, whose text is
 * already carried on the ScVal. `peekEventName` reads it directly out of
 * `topic[0]`, skipping `scValToNative`, and only falls back to the generic
 * converter for other topic shapes.
 */

import { scValToNative, type rpc, type xdr } from "@stellar/stellar-sdk";

/**
 * Read an ScVal's arm name (`scvSymbol`, `scvString`, …) without decoding its
 * value.
 *
 * `@stellar/stellar-sdk` 17 carries the arm name as a `type` string; 16 exposed
 * a `switch()` method. Returns `""` when the object has neither so the caller
 * can fall back to `scValToNative`.
 */
function scValArm(first: unknown): string {
  const v = first as { type?: unknown; switch?: unknown };
  if (typeof v.type === "string") {
    return v.type;
  }
  if (typeof v.switch === "function") {
    const sw = (v.switch as () => unknown).call(first);
    return typeof sw === "object" && sw !== null && "name" in sw
      ? String((sw as { name: unknown }).name)
      : String(sw);
  }
  return "";
}

/**
 * Read an ScVal's payload without converting it: the `value` getter (SDK 17)
 * or the `value()` method (SDK 16).
 */
function scValRawValue(first: unknown): unknown {
  const raw = (first as { value?: unknown }).value;
  return typeof raw === "function" ? (raw as () => unknown).call(first) : raw;
}

/**
 * Extract the event name from the first topic symbol of a raw Soroban event.
 *
 * Soroban contract events encode the event name as an `xdr.ScVal` (symbol,
 * string, or bytes) in `topic[0]`.
 *
 * Returns the decoded event name string, or `""` if the event is malformed,
 * missing topics, or topic[0] is not a valid event name string/symbol.
 * Never throws.
 */
export function peekEventName(rawEvent: unknown): string {
  if (!rawEvent || typeof rawEvent !== "object") {
    return "";
  }

  const topic = (rawEvent as Partial<rpc.Api.EventResponse>).topic;
  if (!Array.isArray(topic) || topic.length === 0) {
    return "";
  }

  const first = topic[0];
  if (first === null || first === undefined) {
    return "";
  }

  // If already decoded as string
  if (typeof first === "string") {
    return first;
  }

  // If already a Buffer / Uint8Array
  if (first instanceof Uint8Array) {
    try {
      return Buffer.from(first).toString("utf8");
    } catch {
      return "";
    }
  }

  // Fast path: a symbol/string ScVal already carries its text, so read it
  // directly rather than paying for the generic `scValToNative` conversion.
  if (typeof first === "object") {
    try {
      const arm = scValArm(first);
      if (arm === "scvSymbol" || arm === "scvString") {
        const value = scValRawValue(first);
        if (typeof value === "string") {
          return value;
        }
        if (value instanceof Uint8Array) {
          return Buffer.from(value).toString("utf8");
        }
      }
    } catch {
      // Unreadable name — fall through to the generic converter below.
    }
  }

  // Soroban RPC returns `topic[0]` as an ScVal object or string/buffer
  try {
    const nativeVal = scValToNative(first as xdr.ScVal);
    if (typeof nativeVal === "string") {
      return nativeVal;
    }
    if (nativeVal instanceof Uint8Array) {
      return Buffer.from(nativeVal).toString("utf8");
    }
    return "";
  } catch {
    return "";
  }
}
