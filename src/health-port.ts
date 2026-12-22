/**
 * Shared TCP-port parsing and resolution for the health server (`src/config.ts`)
 * and the container probe (`src/healthcheck.ts`), so both resolve the same port
 * from the same environment.
 */

/** Loopback default used when neither `HEALTH_PORT` nor a usable `PORT` is set. */
export const DEFAULT_HEALTH_PORT = 8787;

export type HealthPortParse =
  | { kind: "unset" }
  | { kind: "valid"; port: number }
  | { kind: "invalid"; raw: string };

export type HealthPortResolution =
  | { kind: "valid"; port: number }
  | { kind: "invalid"; raw: string };

/**
 * Strict decimal port parser: only all-digit strings in [min, 65535] pass.
 * Rejects `parseInt`'s partially numeric inputs ("8080abc", "12.5", "+80") and
 * out-of-range/zero values; blank values are treated as unset.
 */
export function parseHealthPort(raw: string | undefined, min = 0): HealthPortParse {
  if (raw === undefined || raw.trim() === "") return { kind: "unset" };
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { kind: "invalid", raw };
  const port = Number(trimmed);
  if (!Number.isSafeInteger(port) || port < min || port > 65_535) {
    return { kind: "invalid", raw };
  }
  return { kind: "valid", port };
}

/** Platform `PORT` fallback: only a valid non-zero port overrides the default. */
export function fallbackHealthPort(platformPort: string | undefined): number {
  const parsed = parseHealthPort(platformPort, 1);
  return parsed.kind === "valid" ? parsed.port : DEFAULT_HEALTH_PORT;
}

/**
 * Resolve the health port the way both the server and the probe do:
 * explicit `HEALTH_PORT` (0 disables) wins, otherwise a usable `PORT`, then 8787.
 */
export function resolveHealthPort(
  healthPortRaw: string | undefined,
  platformPortRaw: string | undefined,
): HealthPortResolution {
  const parsed = parseHealthPort(healthPortRaw, 0);
  if (parsed.kind === "invalid") return { kind: "invalid", raw: parsed.raw };
  if (parsed.kind === "valid") return { kind: "valid", port: parsed.port };
  return { kind: "valid", port: fallbackHealthPort(platformPortRaw) };
}
