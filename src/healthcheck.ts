/**
 * Container healthcheck script.
 * 
 * Designed to be run periodically by a container supervisor (like Docker HEALTHCHECK or K8s liveness/readiness probes).
 * It reads the same HEALTH_HOST / HEALTH_PORT (falling back to PORT, then 8787)
 * used by the main process and issues an HTTP GET to /health.
 * 
 * Exits 0 if the health endpoint returns HTTP 200.
 * Exits 1 otherwise.
 *
 * Offline mode (`--report <status-file>`): reads a persisted status snapshot
 * (see STATUS_FILE) and prints it as `key: value` lines without contacting a
 * server, for incident review when the process is down. Exits 1 when the file
 * is missing or malformed.
 */

import http from "node:http";
import { readFileSync } from "node:fs";

import { resolveHealthPort } from "./health-port.js";

// Maximum number of bytes read from the health response body before truncating.
// Prevents unbounded memory growth if a server returns an unexpectedly large body.
export const MAX_RESPONSE_BODY_BYTES = 64 * 1024;

function formatReportValue(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function offlineReport(file: string | undefined): never {
  if (!file) {
    console.error("[healthcheck] --report requires a status file path");
    process.exit(1);
  }
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    console.error(`[healthcheck] Cannot read status file ${file}: ${(err as Error).message}`);
    process.exit(1);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error(`[healthcheck] Status file ${file} is malformed (not valid JSON)`);
    process.exit(1);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.error(`[healthcheck] Status file ${file} is malformed (expected a JSON object)`);
    process.exit(1);
  }
  console.log(`[healthcheck] Offline report from ${file}`);
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    console.log(`${key}: ${formatReportValue(value)}`);
  }
  process.exit(0);
}

function main() {
  const reportIndex = process.argv.indexOf("--report");
  if (reportIndex !== -1) {
    offlineReport(process.argv[reportIndex + 1]);
  }

  const host = process.env.HEALTH_HOST || "127.0.0.1";
  const portInput = resolveHealthPort(process.env.HEALTH_PORT, process.env.PORT);
  if (portInput.kind === "invalid") {
    console.error(
      `[healthcheck] Invalid HEALTH_PORT: must be an integer between 0 and 65535; got "${portInput.raw}"`,
    );
    process.exit(1);
  }
  const port = portInput.port;

  if (port === 0) {
    console.log("[healthcheck] Disabled (HEALTH_PORT=0)");
    process.exit(0);
  }

  const headers: Record<string, string> = {
    Connection: "close",
  };
  const authToken = process.env.HEALTH_AUTH_TOKEN;
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }

  const req = http.request(
    {
      host,
      port,
      path: "/health",
      method: "GET",
      timeout: 2000,
      headers,
    },
    (res) => {
      let body = "";
      let truncated = false;
      res.on("data", (chunk) => {
        if (truncated) return;
        body += chunk;
        if (Buffer.byteLength(body, "utf8") > MAX_RESPONSE_BODY_BYTES) {
          body = Buffer.from(body, "utf8").subarray(0, MAX_RESPONSE_BODY_BYTES).toString("utf8");
          truncated = true;
        }
      });
      res.on("end", () => {
        if (res.statusCode === 200) {
          console.log("[healthcheck] OK");
          process.exit(0);
        } else {
          const suffix = truncated ? " (truncated)" : "";
          console.error(`[healthcheck] Failed: HTTP ${res.statusCode} - ${body.trim()}${suffix}`);
          process.exit(1);
        }
      });
    }
  );

  req.on("error", (err) => {
    console.error(`[healthcheck] Request failed: ${err.message}`);
    process.exit(1);
  });

  req.on("timeout", () => {
    req.destroy();
    console.error("[healthcheck] Request timed out");
    process.exit(1);
  });

  req.end();
}

main();
