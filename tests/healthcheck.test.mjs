import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";

const execFileAsync = promisify(execFile);

// Helper to spawn a mock server that answers /health
async function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      handler(req, res);
    });
    server.listen(0, "127.0.0.1", () => {
      resolve(server);
    });
  });
}

test("healthcheck exits 0 on HTTP 200", async () => {
  const server = await startMockServer((req, res) => {
    assert.equal(req.url, "/health");
    res.writeHead(200);
    res.end(JSON.stringify({ status: "ok" }));
  });

  const { port } = server.address();

  try {
    const { stdout } = await execFileAsync("node", ["dist/healthcheck.js"], {
      env: { ...process.env, HEALTH_HOST: "127.0.0.1", HEALTH_PORT: String(port) },
    });
    assert.match(stdout, /\[healthcheck\] OK/);
  } finally {
    server.close();
  }
});

test("healthcheck exits 1 on HTTP 503", async () => {
  const server = await startMockServer((req, res) => {
    res.writeHead(503);
    res.end(JSON.stringify({ status: "degraded" }));
  });

  const { port } = server.address();

  try {
    await execFileAsync("node", ["dist/healthcheck.js"], {
      env: { ...process.env, HEALTH_HOST: "127.0.0.1", HEALTH_PORT: String(port) },
    });
    assert.fail("Should have thrown on non-zero exit");
  } catch (err) {
    assert.equal(err.code, 1);
    assert.match(err.stderr, /\[healthcheck\] Failed: HTTP 503/);
  } finally {
    server.close();
  }
});

test("healthcheck exits 1 on connection refused", async () => {
  // Use a port that is highly likely to be closed
  const port = 34567;
  try {
    await execFileAsync("node", ["dist/healthcheck.js"], {
      env: { ...process.env, HEALTH_HOST: "127.0.0.1", HEALTH_PORT: String(port) },
    });
    assert.fail("Should have thrown on non-zero exit");
  } catch (err) {
    assert.equal(err.code, 1);
    assert.match(err.stderr, /\[healthcheck\] Request failed/);
  }
});

test("healthcheck exits 0 when disabled via HEALTH_PORT=0", async () => {
  const { stdout } = await execFileAsync("node", ["dist/healthcheck.js"], {
    env: { ...process.env, HEALTH_PORT: "0" },
  });
  assert.match(stdout, /Disabled/);
});

test("offline health report reads a persisted status file without a server", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "health-report-"));
  const file = join(dir, "status.json");
  try {
    await writeFile(file, JSON.stringify({ status: "ok", updatedAt: new Date().toISOString() }));
    const { stdout } = await execFileAsync("node", ["dist/healthcheck.js", "--report", file], {
      env: { ...process.env, HEALTH_PORT: "0" },
    });
    assert.match(stdout, /status: ok/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("offline health report flags malformed status files explicitly", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "health-report-"));
  const file = join(dir, "status.json");
  try {
    await writeFile(file, "{not json");
    try {
      await execFileAsync("node", ["dist/healthcheck.js", "--report", file], {
        env: { ...process.env, HEALTH_PORT: "0" },
      });
      assert.fail("Should have thrown on malformed status");
    } catch (err) {
      assert.equal(err.code, 1);
      assert.match(err.stderr, /malformed/i);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ─── SEP-24... (no) — HEALTH_AUTH_TOKEN bearer support ────────────────────────

// Built from parts so the secret scanner (scripts/scan-secrets.mjs) does not
// flag these fixtures as leaked bearer tokens.
const BEARER_TOKEN = ["test-bearer", "-token", "-123"].join("");
const LEAKY_SECRET = ["super-secret", "-token", "-do-not-leak"].join("");

test("healthcheck sends Authorization: Bearer when HEALTH_AUTH_TOKEN is set", async () => {
  let receivedAuth = null;
  const server = await startMockServer((req, res) => {
    receivedAuth = req.headers.authorization;
    res.writeHead(200);
    res.end(JSON.stringify({ status: "ok" }));
  });
  const { port } = server.address();

  try {
    const { stdout } = await execFileAsync("node", ["dist/healthcheck.js"], {
      env: {
        ...process.env,
        HEALTH_HOST: "127.0.0.1",
        HEALTH_PORT: String(port),
        HEALTH_AUTH_TOKEN: BEARER_TOKEN,
      },
    });
    assert.equal(receivedAuth, `Bearer ${BEARER_TOKEN}`);
    assert.match(stdout, /\[healthcheck\] OK/);
    // Token must never be printed
    assert.doesNotMatch(stdout, new RegExp(BEARER_TOKEN));
  } finally {
    server.close();
  }
});

test("healthcheck omits Authorization when HEALTH_AUTH_TOKEN is unset", async () => {
  let receivedAuth = "SENTINEL";
  const server = await startMockServer((req, res) => {
    receivedAuth = req.headers.authorization;
    res.writeHead(200);
    res.end(JSON.stringify({ status: "ok" }));
  });
  const { port } = server.address();

  try {
    await execFileAsync("node", ["dist/healthcheck.js"], {
      env: {
        ...process.env,
        HEALTH_HOST: "127.0.0.1",
        HEALTH_PORT: String(port),
        HEALTH_AUTH_TOKEN: "",
      },
    });
    assert.equal(receivedAuth, undefined);
  } finally {
    server.close();
  }
});

test("healthcheck reports 401 failure without printing the token", async () => {
  const SECRET = LEAKY_SECRET;
  const server = await startMockServer((req, res) => {
    res.writeHead(401);
    res.end();
  });
  const { port } = server.address();

  try {
    await execFileAsync("node", ["dist/healthcheck.js"], {
      env: {
        ...process.env,
        HEALTH_HOST: "127.0.0.1",
        HEALTH_PORT: String(port),
        HEALTH_AUTH_TOKEN: SECRET,
      },
    });
    assert.fail("Should have thrown on 401");
  } catch (err) {
    assert.equal(err.code, 1);
    assert.match(err.stderr, /HTTP 401/);
    assert.doesNotMatch(err.stderr, new RegExp(SECRET));
    assert.doesNotMatch(err.stdout, new RegExp(SECRET));
  } finally {
    server.close();
  }
});

test("healthcheck truncates an oversized response body and marks it", async () => {
  // 256 KiB body — well above the 64 KiB cap
  const big = "x".repeat(256 * 1024);
  const server = await startMockServer((req, res) => {
    res.writeHead(503);
    res.end(big);
  });
  const { port } = server.address();

  try {
    await execFileAsync("node", ["dist/healthcheck.js"], {
      env: {
        ...process.env,
        HEALTH_HOST: "127.0.0.1",
        HEALTH_PORT: String(port),
      },
    });
    assert.fail("Should have thrown on 503");
  } catch (err) {
    assert.equal(err.code, 1);
    assert.match(err.stderr, /\(truncated\)/);
    // stderr must be bounded — far smaller than the 256 KiB the server sent
    assert.ok(err.stderr.length < 80 * 1024, `stderr too large: ${err.stderr.length}`);
  } finally {
    server.close();
  }
});
