/**
 * The production container must start the notifier with `node dist/index.js`
 * directly, in JSON exec form, so node is PID 1 and SIGTERM/SIGINT from
 * `docker stop` or an orchestrator reach the handlers in src/index.ts that run
 * the bounded graceful drain. `npm start` (or a `sh -c` wrapper) puts another
 * process at PID 1 that does not reliably forward signals, so the drain never
 * starts and the runtime falls back to SIGKILL after its grace period.
 *
 * Pure static analysis: no Docker daemon, network, or credentials needed.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const ROOT = new URL("..", import.meta.url);
const dockerfileText = await readFile(new URL("Dockerfile", ROOT), "utf8");
const pkg = JSON.parse(await readFile(new URL("package.json", ROOT), "utf8"));
const indexSrc = await readFile(new URL("src/index.ts", ROOT), "utf8");

const EXPECTED_ARGV = ["node", "dist/index.js"];

/**
 * Return the last CMD and ENTRYPOINT of the final build stage (the image that
 * `docker build` produces without `--target`).
 */
function finalStageStartup(text) {
  let cmd = null;
  let entrypoint = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^FROM\s/i.test(line)) {
      cmd = null;
      entrypoint = null;
      continue;
    }
    const m = line.match(/^(CMD|ENTRYPOINT)\s+(.+)$/i);
    if (!m) continue;
    if (m[1].toUpperCase() === "CMD") cmd = m[2].trim();
    else entrypoint = m[2].trim();
  }
  return { cmd, entrypoint };
}

/** Validate a Dockerfile's final-stage startup and return its argv. */
function directNodeArgv(text) {
  const { cmd, entrypoint } = finalStageStartup(text);
  if (entrypoint !== null) {
    throw new Error(`final stage must not set an ENTRYPOINT wrapper, got: ${entrypoint}`);
  }
  if (cmd === null) throw new Error("final stage has no CMD");
  if (!cmd.startsWith("[")) {
    throw new Error(`CMD must use JSON exec form (shell form wraps node in /bin/sh), got: ${cmd}`);
  }
  let argv;
  try {
    argv = JSON.parse(cmd);
  } catch {
    throw new Error(`CMD is not a valid JSON exec-form array: ${cmd}`);
  }
  if (
    !Array.isArray(argv) ||
    argv.length !== EXPECTED_ARGV.length ||
    argv.some((part, i) => part !== EXPECTED_ARGV[i])
  ) {
    throw new Error(`CMD must be exactly ${JSON.stringify(EXPECTED_ARGV)}, got: ${cmd}`);
  }
  return argv;
}

test("runner image starts node dist/index.js directly in exec form", () => {
  assert.deepEqual(directNodeArgv(dockerfileText), EXPECTED_ARGV);
});

test("container CMD runs the same entry point as `npm start`", () => {
  // Keeps non-Docker deployments (Railway, bare `npm start`) and the image
  // starting the identical program.
  assert.equal(pkg.scripts.start, EXPECTED_ARGV.join(" "));
});

test("the entry point the container runs installs the SIGTERM/SIGINT drain handlers", () => {
  assert.match(indexSrc, /process\.on\(\s*["']SIGTERM["']/);
  assert.match(indexSrc, /process\.on\(\s*["']SIGINT["']/);
});

test("validator rejects wrappers that would keep signals from reaching node", () => {
  const stage = (body) => `FROM node:20-alpine AS runner\n${body}\n`;
  assert.throws(() => directNodeArgv(stage('CMD ["npm", "start"]')), /must be exactly/);
  assert.throws(() => directNodeArgv(stage("CMD node dist/index.js")), /JSON exec form/);
  assert.throws(
    () => directNodeArgv(stage('CMD ["sh", "-c", "node dist/index.js"]')),
    /must be exactly/,
  );
  assert.throws(
    () => directNodeArgv(stage('ENTRYPOINT ["npm", "exec", "--"]\nCMD ["node", "dist/index.js"]')),
    /ENTRYPOINT/,
  );
  assert.throws(() => directNodeArgv(stage("")), /no CMD/);
  assert.throws(() => directNodeArgv(stage('CMD ["node", dist/index.js]')), /valid JSON/);
});

test("only the final stage's CMD counts (earlier stages are ignored)", () => {
  const text =
    'FROM node:20-alpine AS builder\nCMD ["node", "dist/index.js"]\n' +
    'FROM node:20-alpine AS runner\nCMD ["npm", "start"]\n';
  assert.throws(() => directNodeArgv(text), /must be exactly/);
  const ok =
    'FROM node:20-alpine AS builder\nCMD ["npm", "start"]\n' +
    'FROM node:20-alpine AS runner\nCMD ["node", "dist/index.js"]\n';
  assert.deepEqual(directNodeArgv(ok), EXPECTED_ARGV);
});
