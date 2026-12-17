/**
 * Tests for Dockerfile stage layout and docker-compose.mock.yml correctness.
 *
 * The mock compose services run `npm run mock:rpc` and `npm run mock:poll`,
 * both of which invoke `tsx` — a devDependency.  The production `runner` stage
 * strips devDependencies, so the compose file must target the `dev` stage,
 * which keeps devDependencies and the TypeScript source tree.
 *
 * These tests are pure static analysis (string / regex over file text) and
 * require no Docker daemon, no network, and no credentials.
 *
 * Coverage:
 *   Dockerfile
 *     - defines a `builder` stage
 *     - defines a `dev` stage that extends `builder`
 *     - defines a `runner` stage that is separate from `dev`
 *     - `runner` omits devDependencies (`--omit=dev`)
 *     - `dev` does NOT use `--omit=dev` (keeps tsx available)
 *     - `runner` starts with `npm start` (node dist/index.js)
 *     - `dev` default CMD is a mock command (not `npm start`)
 *     - `dev` appears before `runner`
 *     - exactly three FROM statements
 *   docker-compose.mock.yml
 *     - both mock-rpc and bot services set `target: dev`
 *     - neither service targets `runner`
 *     - mock-rpc runs `npm run mock:rpc`
 *     - bot runs `npm run mock:poll`
 *     - both services reference the same Dockerfile
 *     - both services use context: . (repo root)
 *   Cross-cutting
 *     - mock:rpc and mock:poll scripts in package.json invoke tsx
 *     - tsx is listed in devDependencies, not dependencies
 *     - npm start does not use tsx (uses compiled dist/)
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const ROOT = new URL("..", import.meta.url);

const dockerfileText = await readFile(new URL("Dockerfile", ROOT), "utf8");
const composeText    = await readFile(new URL("docker-compose.mock.yml", ROOT), "utf8");
const pkg            = JSON.parse(await readFile(new URL("package.json", ROOT), "utf8"));

// ---------------------------------------------------------------------------
// Dockerfile — stage definitions
// ---------------------------------------------------------------------------

test("Dockerfile: defines a 'builder' stage", () => {
  assert.ok(
    /^FROM\s+\S+\s+AS\s+builder\b/m.test(dockerfileText),
    "expected 'FROM … AS builder' in Dockerfile",
  );
});

test("Dockerfile: defines a 'dev' stage that extends 'builder'", () => {
  assert.ok(
    /^FROM\s+builder\s+AS\s+dev\b/m.test(dockerfileText),
    "expected 'FROM builder AS dev' in Dockerfile — dev must extend builder, not an external image",
  );
});

test("Dockerfile: defines a 'runner' stage", () => {
  assert.ok(
    /^FROM\s+\S+\s+AS\s+runner\b/m.test(dockerfileText),
    "expected 'FROM … AS runner' in Dockerfile",
  );
});

test("Dockerfile: runner stage omits devDependencies (--omit=dev)", () => {
  const runnerIdx = dockerfileText.search(/^FROM\s+\S+\s+AS\s+runner\b/m);
  assert.ok(runnerIdx !== -1, "runner stage not found");
  const runnerBlock = dockerfileText.slice(runnerIdx);
  assert.ok(
    runnerBlock.includes("--omit=dev"),
    "runner stage must run 'npm ci --omit=dev' to exclude devDependencies (including tsx)",
  );
});

test("Dockerfile: dev stage does NOT omit devDependencies", () => {
  const devIdx    = dockerfileText.search(/^FROM\s+builder\s+AS\s+dev\b/m);
  const runnerIdx = dockerfileText.search(/^FROM\s+\S+\s+AS\s+runner\b/m);
  assert.ok(devIdx !== -1,    "dev stage not found");
  assert.ok(runnerIdx !== -1, "runner stage not found");
  const devBlock = dockerfileText.slice(devIdx, runnerIdx);
  assert.ok(
    !devBlock.includes("--omit=dev"),
    "dev stage must NOT use --omit=dev — devDependencies (tsx) must remain available for mock scripts",
  );
});

test("Dockerfile: runner stage CMD starts the production server (npm start)", () => {
  const runnerIdx = dockerfileText.search(/^FROM\s+\S+\s+AS\s+runner\b/m);
  assert.ok(runnerIdx !== -1, "runner stage not found");
  const runnerBlock = dockerfileText.slice(runnerIdx);
  assert.ok(
    runnerBlock.includes("npm") && runnerBlock.includes("start"),
    "runner CMD must invoke 'npm start'",
  );
});

test("Dockerfile: dev stage CMD is a mock command, not 'npm start'", () => {
  const devIdx    = dockerfileText.search(/^FROM\s+builder\s+AS\s+dev\b/m);
  const runnerIdx = dockerfileText.search(/^FROM\s+\S+\s+AS\s+runner\b/m);
  assert.ok(devIdx !== -1,    "dev stage not found");
  assert.ok(runnerIdx !== -1, "runner stage not found");
  const devBlock = dockerfileText.slice(devIdx, runnerIdx);
  const cmdLine = devBlock.match(/^CMD\s+(.+)$/m)?.[1] ?? "";
  assert.ok(
    devBlock.includes("mock"),
    `dev stage CMD should be a mock command (e.g. mock:poll), got CMD: ${cmdLine}`,
  );
  assert.ok(
    !cmdLine.includes('"start"'),
    "dev stage must not use 'npm start' as its default CMD",
  );
});

test("Dockerfile: dev stage appears before runner stage", () => {
  const devIdx    = dockerfileText.search(/^FROM\s+builder\s+AS\s+dev\b/m);
  const runnerIdx = dockerfileText.search(/^FROM\s+\S+\s+AS\s+runner\b/m);
  assert.ok(devIdx !== -1,    "dev stage not found");
  assert.ok(runnerIdx !== -1, "runner stage not found");
  assert.ok(
    devIdx < runnerIdx,
    "dev stage must be defined before runner stage in the Dockerfile",
  );
});

test("Dockerfile: exactly three FROM statements (builder, dev, runner)", () => {
  const froms = [...dockerfileText.matchAll(/^FROM\s+/gm)];
  assert.equal(
    froms.length,
    3,
    `expected 3 FROM statements (builder, dev, runner), found ${froms.length}`,
  );
});

// ---------------------------------------------------------------------------
// docker-compose.mock.yml — service build targets
// ---------------------------------------------------------------------------

test("docker-compose.mock.yml: mock-rpc service sets build target to 'dev'", () => {
  const mockRpcBlock = extractServiceBlock(composeText, "mock-rpc");
  assert.ok(mockRpcBlock, "mock-rpc service not found in compose file");
  assert.ok(
    /target:\s*dev\b/.test(mockRpcBlock),
    "mock-rpc build must set 'target: dev' — runner stage omits tsx",
  );
});

test("docker-compose.mock.yml: bot service sets build target to 'dev'", () => {
  const botBlock = extractServiceBlock(composeText, "bot");
  assert.ok(botBlock, "bot service not found in compose file");
  assert.ok(
    /target:\s*dev\b/.test(botBlock),
    "bot build must set 'target: dev' — runner stage omits tsx",
  );
});

test("docker-compose.mock.yml: neither service targets the 'runner' stage", () => {
  assert.ok(
    !/target:\s*runner\b/.test(composeText),
    "mock compose services must not target the 'runner' stage — it omits tsx and the src/ tree",
  );
});

test("docker-compose.mock.yml: mock-rpc command invokes mock:rpc script", () => {
  const mockRpcBlock = extractServiceBlock(composeText, "mock-rpc");
  assert.ok(mockRpcBlock, "mock-rpc service not found");
  assert.ok(
    mockRpcBlock.includes("mock:rpc"),
    "mock-rpc service command must run the mock:rpc npm script",
  );
});

test("docker-compose.mock.yml: bot command invokes mock:poll script", () => {
  const botBlock = extractServiceBlock(composeText, "bot");
  assert.ok(botBlock, "bot service not found");
  assert.ok(
    botBlock.includes("mock:poll"),
    "bot service command must run the mock:poll npm script",
  );
});

test("docker-compose.mock.yml: both services reference Dockerfile", () => {
  const mockRpcBlock = extractServiceBlock(composeText, "mock-rpc");
  const botBlock     = extractServiceBlock(composeText, "bot");
  assert.ok(
    /dockerfile:\s*Dockerfile\b/.test(mockRpcBlock ?? ""),
    "mock-rpc must reference 'dockerfile: Dockerfile'",
  );
  assert.ok(
    /dockerfile:\s*Dockerfile\b/.test(botBlock ?? ""),
    "bot must reference 'dockerfile: Dockerfile'",
  );
});

test("docker-compose.mock.yml: mock-rpc build context is the repo root (.)", () => {
  const mockRpcBlock = extractServiceBlock(composeText, "mock-rpc");
  assert.ok(mockRpcBlock, "mock-rpc service not found");
  assert.ok(
    /context:\s*\.(\s|$)/.test(mockRpcBlock),
    "mock-rpc build context must be '.' (repo root)",
  );
});

test("docker-compose.mock.yml: bot build context is the repo root (.)", () => {
  const botBlock = extractServiceBlock(composeText, "bot");
  assert.ok(botBlock, "bot service not found");
  assert.ok(
    /context:\s*\.(\s|$)/.test(botBlock),
    "bot build context must be '.' (repo root)",
  );
});

// ---------------------------------------------------------------------------
// Cross-cutting: tsx is a devDependency; mock scripts use tsx; start does not
// ---------------------------------------------------------------------------

test("package.json: tsx is in devDependencies, not dependencies", () => {
  assert.ok(
    pkg.devDependencies?.tsx,
    "tsx must be listed in devDependencies",
  );
  assert.ok(
    !pkg.dependencies?.tsx,
    "tsx must NOT be in dependencies (it is a dev-only tool)",
  );
});

test("package.json: mock:rpc script invokes tsx", () => {
  const script = pkg.scripts?.["mock:rpc"] ?? "";
  assert.ok(
    script.startsWith("tsx "),
    `mock:rpc must invoke tsx (got: "${script}") — the dev stage is required in compose`,
  );
});

test("package.json: mock:poll script invokes tsx", () => {
  const script = pkg.scripts?.["mock:poll"] ?? "";
  assert.ok(
    script.startsWith("tsx "),
    `mock:poll must invoke tsx (got: "${script}") — the dev stage is required in compose`,
  );
});

test("package.json: runner 'start' script does NOT use tsx (uses compiled dist)", () => {
  const script = pkg.scripts?.start ?? "";
  assert.ok(
    !script.includes("tsx"),
    `'start' must not use tsx — it should run the compiled dist/: "${script}"`,
  );
  assert.ok(
    script.includes("dist/"),
    `'start' must run the compiled dist/ entry point, got: "${script}"`,
  );
});

// ---------------------------------------------------------------------------
// Helper: extract a named service block from YAML text
// ---------------------------------------------------------------------------

/**
 * Returns the substring of `text` from the line `  <name>:` to the line
 * before the next two-space-indented peer service key, or end of file.
 * Returns null when the service is not found.
 */
function extractServiceBlock(text, name) {
  const startRe = new RegExp(`^  ${name}:\\s*$`, "m");
  const startMatch = startRe.exec(text);
  if (!startMatch) return null;

  const start = startMatch.index;
  const nextPeerRe = /^  [a-z][a-z0-9_-]*:\s*$/gm;
  nextPeerRe.lastIndex = start + startMatch[0].length;
  const nextMatch = nextPeerRe.exec(text);
  return nextMatch ? text.slice(start, nextMatch.index) : text.slice(start);
}
