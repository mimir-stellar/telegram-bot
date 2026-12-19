/**
 * Container-packaging tests: `Dockerfile` must invoke `node dist/index.js`
 * directly in exec form (PID 1) so SIGTERM/SIGINT reach the notifier's drain
 * handlers without an intermediate `npm` or `/bin/sh` wrapper.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const indexSrc = await readFile(new URL("../src/index.ts", import.meta.url), "utf8");

/**
 * Extracts the final non-comment `CMD` instruction from a Dockerfile and
 * validates that it uses exec-form `node` invocation rather than `npm` or
 * shell form.
 *
 * @param {string} content
 * @returns {{ ok: true, argv: string[] } | { ok: false, reason: string }}
 */
function validateDirectNodeCmd(content) {
  const cmdLines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .filter((line) => /^CMD\s+/i.test(line));

  if (cmdLines.length === 0) {
    return { ok: false, reason: "missing CMD instruction" };
  }

  const lastCmd = cmdLines[cmdLines.length - 1].replace(/^CMD\s+/i, "").trim();
  if (!lastCmd.startsWith("[")) {
    return { ok: false, reason: "CMD must use exec form (JSON array), not shell form" };
  }

  let argv;
  try {
    argv = JSON.parse(lastCmd);
  } catch {
    return { ok: false, reason: "CMD exec form is not valid JSON" };
  }

  if (!Array.isArray(argv) || argv.length < 2 || !argv.every((item) => typeof item === "string")) {
    return { ok: false, reason: "CMD exec form must be a non-empty string array" };
  }

  if (argv[0] !== "node") {
    return { ok: false, reason: `CMD must start with "node", got "${argv[0]}"` };
  }

  return { ok: true, argv };
}

describe("Dockerfile container entrypoint", () => {
  it("runs node dist/index.js directly in exec form", () => {
    const result = validateDirectNodeCmd(dockerfile);
    assert.equal(result.ok, true, result.ok ? undefined : result.reason);
    assert.deepEqual(result.argv, ["node", "dist/index.js"]);
  });

  it("matches package.json main and start script target", () => {
    assert.equal(pkg.main, "dist/index.js");
    assert.equal(pkg.scripts.start, "node dist/index.js");
  });

  it("targets an entrypoint that registers SIGTERM and SIGINT drain handlers", () => {
    assert.match(indexSrc, /process\.on\(["']SIGTERM["']/);
    assert.match(indexSrc, /process\.on\(["']SIGINT["']/);
  });
});

describe("Dockerfile CMD validation boundary cases", () => {
  it("rejects npm wrapper CMD", () => {
    const result = validateDirectNodeCmd('FROM node:20-alpine\nCMD ["npm", "start"]\n');
    assert.equal(result.ok, false);
    assert.match(result.reason, /must start with "node"/);
  });

  it("rejects shell-form CMD", () => {
    const result = validateDirectNodeCmd("FROM node:20-alpine\nCMD node dist/index.js\n");
    assert.equal(result.ok, false);
    assert.match(result.reason, /exec form/);
  });

  it("rejects missing CMD", () => {
    const result = validateDirectNodeCmd("FROM node:20-alpine\nWORKDIR /app\n");
    assert.equal(result.ok, false);
    assert.match(result.reason, /missing CMD/);
  });

  it("rejects malformed JSON in exec-form CMD", () => {
    const result = validateDirectNodeCmd('FROM node:20-alpine\nCMD ["node", "dist/index.js"\n');
    assert.equal(result.ok, false);
    assert.match(result.reason, /not valid JSON/);
  });
});
