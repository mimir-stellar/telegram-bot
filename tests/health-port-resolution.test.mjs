import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";

import {
  DEFAULT_HEALTH_PORT,
  parseHealthPort,
  resolveHealthPort,
} from "../dist/health-port.js";

const execFileAsync = promisify(execFile);

function probeEnv(overrides) {
  const env = { ...process.env };
  delete env.HEALTH_HOST;
  delete env.HEALTH_PORT;
  delete env.PORT;
  Object.assign(env, { HEALTH_HOST: "127.0.0.1" }, overrides);
  return env;
}

async function startMockServer() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      res.writeHead(req.url === "/health" ? 200 : 404);
      res.end("{}");
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("healthcheck port parser accepts boundaries and rejects partial numbers", () => {
  assert.deepEqual(parseHealthPort("1", 1), { kind: "valid", port: 1 });
  assert.deepEqual(parseHealthPort("0", 0), { kind: "valid", port: 0 });
  assert.deepEqual(parseHealthPort("65535", 1), { kind: "valid", port: 65535 });
  for (const raw of ["8080abc", "12.5", "+80", "1e3", "0x50", "-1", "65536", "0"]) {
    assert.equal(parseHealthPort(raw, 1).kind, "invalid", `${raw} must be rejected`);
  }
  assert.equal(parseHealthPort("0", 1).kind, "invalid");
  assert.equal(parseHealthPort("65536", 0).kind, "invalid");
  assert.equal(parseHealthPort("   ", 1).kind, "unset");
  assert.equal(parseHealthPort(undefined, 1).kind, "unset");
});

test("shared resolver: unset HEALTH_PORT falls back to PORT", () => {
  assert.deepEqual(resolveHealthPort(undefined, "8080"), { kind: "valid", port: 8080 });
});

test("shared resolver: default 8787 when neither HEALTH_PORT nor PORT is set", () => {
  assert.deepEqual(resolveHealthPort(undefined, undefined), {
    kind: "valid",
    port: DEFAULT_HEALTH_PORT,
  });
  assert.deepEqual(resolveHealthPort("   ", "   "), { kind: "valid", port: 8787 });
});

test("shared resolver: explicit HEALTH_PORT wins over PORT", () => {
  assert.deepEqual(resolveHealthPort("9999", "8888"), { kind: "valid", port: 9999 });
});

test("shared resolver: boundary HEALTH_PORT values 1, 65535, 0 are accepted", () => {
  assert.deepEqual(resolveHealthPort("1", undefined), { kind: "valid", port: 1 });
  assert.deepEqual(resolveHealthPort("65535", undefined), { kind: "valid", port: 65535 });
  assert.deepEqual(resolveHealthPort("0", "8443"), { kind: "valid", port: 0 });
});

test("shared resolver: rejects partially numeric and out-of-range HEALTH_PORT", () => {
  for (const value of ["8080abc", "12.5", "+80", "1e3", "65536", "-1"]) {
    assert.deepEqual(
      resolveHealthPort(value, "8443"),
      { kind: "invalid", raw: value },
      `HEALTH_PORT=${JSON.stringify(value)} must be rejected`,
    );
  }
});

test("shared resolver: ignores invalid or zero PORT fallback", () => {
  for (const value of ["65536", "+80", "12.5", "8080abc", "0", "not-a-port"]) {
    assert.deepEqual(
      resolveHealthPort(undefined, value),
      { kind: "valid", port: 8787 },
      `PORT=${JSON.stringify(value)} must not override the default`,
    );
  }
});

test("healthcheck: unset HEALTH_PORT falls back to PORT", async () => {
  const server = await startMockServer();
  const { port } = server.address();
  try {
    const { stdout } = await execFileAsync("node", ["dist/healthcheck.js"], {
      env: probeEnv({ PORT: String(port) }),
    });
    assert.match(stdout, /\[healthcheck\] OK/);
  } finally {
    server.close();
  }
});

test("healthcheck: HEALTH_PORT wins over PORT", async () => {
  const server = await startMockServer();
  const { port } = server.address();
  try {
    const { stdout } = await execFileAsync("node", ["dist/healthcheck.js"], {
      env: probeEnv({ HEALTH_PORT: String(port), PORT: "1" }),
    });
    assert.match(stdout, /\[healthcheck\] OK/);
  } finally {
    server.close();
  }
});

test("healthcheck: rejects partially numeric and out-of-range HEALTH_PORT", async () => {
  for (const value of ["8080abc", "12.5", "+80", "65536"]) {
    await assert.rejects(
      execFileAsync("node", ["dist/healthcheck.js"], {
        env: probeEnv({ HEALTH_PORT: value }),
      }),
      (err) => err.code === 1 && /Invalid HEALTH_PORT/.test(err.stderr),
      `HEALTH_PORT=${JSON.stringify(value)} must be rejected`,
    );
  }
});

test("healthcheck: boundary HEALTH_PORT=0 disables even with PORT set", async () => {
  const { stdout } = await execFileAsync("node", ["dist/healthcheck.js"], {
    env: probeEnv({ HEALTH_PORT: "0", PORT: "8080" }),
  });
  assert.match(stdout, /Disabled/);
});
