/**
 * Tests for Dockerfile stage layout and docker-compose.mock.yml correctness.
 *
 * The mock compose services run the mock RPC and the mock poller entry points.
 * Their npm scripts (`mock:rpc`, `mock:poll`) are invoked via `tsx`, a
 * devDependency, and the entry points themselves are compiled into `dist/`.
 * The production `runner` stage strips devDependencies, so the compose file
 * must target the `dev` stage — which extends `builder` and keeps `tsx`, the
 * TypeScript sources, and `dist/` — for the mock stack to be runnable and
 * to keep tsx-based drill commands available inside the containers.
 *
 * These tests are pure static analysis (regex over file text) and require no
 * Docker daemon, no network, and no credentials.
 *
 * Coverage:
 *   Dockerfile
 *     - defines `builder`, `dev`, and `runner` stages
 *     - `dev` extends `builder` (not an external image)
 *     - `runner` omits devDependencies (`--omit=dev`); `dev` does not
 *     - `runner` CMD runs `node dist/index.js` directly; the `dev` stage has no
 *       production start CMD
 *     - `dev` sets NODE_ENV=development and the same non-root UID/GID
 *     - `dev` appears before `runner`; exactly three FROM statements
 *     - base images stay pinned to node:20-alpine (no unrelated upgrades)
 *   docker-compose.mock.yml
 *     - both services set `target: dev`; neither targets `runner`
 *     - mock-rpc runs the mock RPC entry point; bot runs the mock poller
 *     - both services reference `Dockerfile` with `context: .`
 *     - both services use read-only root filesystems, drop ALL capabilities,
 *       and set no-new-privileges
 *     - the only volume mount is the writable `mock-data:/app/data` named
 *       volume; no bind mounts or extra writable mounts are allowed
 *     - boundary: the hardening validator rejects a writable bind mount,
 *       a read-only data volume, a writable root filesystem, and missing caps
 *   Cross-cutting
 *     - tsx is in devDependencies, not dependencies
 *     - `mock:rpc` and `mock:poll` invoke tsx; `start` uses compiled dist/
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
    "expected 'FROM builder AS dev' in Dockerfile — dev must extend builder so devDependencies (tsx) survive",
  );
});

test("Dockerfile: defines a 'runner' stage", () => {
  assert.ok(
    /^FROM\s+\S+\s+AS\s+runner\b/m.test(dockerfileText),
    "expected 'FROM … AS runner' in Dockerfile",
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

test("Dockerfile: dev stage appears before runner stage", () => {
  const devIdx    = dockerfileText.search(/^FROM\s+builder\s+AS\s+dev\b/m);
  const runnerIdx = dockerfileText.search(/^FROM\s+\S+\s+AS\s+runner\b/m);
  assert.ok(devIdx !== -1,    "dev stage not found");
  assert.ok(runnerIdx !== -1, "runner stage not found");
  assert.ok(devIdx < runnerIdx, "dev stage must be defined before runner stage");
});

/** Slice of the Dockerfile covering the dev stage (from its FROM up to runner). */
function devStageBlock() {
  const devIdx    = dockerfileText.search(/^FROM\s+builder\s+AS\s+dev\b/m);
  const runnerIdx = dockerfileText.search(/^FROM\s+\S+\s+AS\s+runner\b/m);
  assert.ok(devIdx !== -1 && runnerIdx !== -1, "dev/runner stages not found");
  return dockerfileText.slice(devIdx, runnerIdx);
}

/** Slice of the Dockerfile covering the runner stage (its FROM to EOF). */
function runnerStageBlock() {
  const runnerIdx = dockerfileText.search(/^FROM\s+\S+\s+AS\s+runner\b/m);
  assert.ok(runnerIdx !== -1, "runner stage not found");
  return dockerfileText.slice(runnerIdx);
}

test("Dockerfile: runner stage omits devDependencies (--omit=dev)", () => {
  assert.ok(
    runnerStageBlock().includes("--omit=dev"),
    "runner stage must run 'npm ci --omit=dev' so the production image stays minimal",
  );
});

test("Dockerfile: dev stage does NOT omit devDependencies", () => {
  assert.ok(
    !devStageBlock().includes("--omit=dev"),
    "dev stage must not use --omit=dev — devDependencies (tsx) must remain available for the mock stack",
  );
});

test("Dockerfile: runner stage CMD starts the production server (node dist/index.js)", () => {
  // Exec form with node as PID 1 so SIGTERM reaches the drain handlers; see
  // tests/dockerfile-cmd.test.mjs for the wrapper-rejection cases.
  assert.match(
    runnerStageBlock(),
    /^CMD\s+\["node",\s*"dist\/index\.js"\]\s*$/m,
    'runner CMD must be ["node", "dist/index.js"]',
  );
});

test("Dockerfile: dev stage carries no production 'npm start' CMD", () => {
  const cmdLine = devStageBlock().match(/^CMD\s+(.+)$/m)?.[1] ?? "";
  assert.ok(
    !cmdLine.includes('"start"') && !cmdLine.includes("dist/index.js"),
    `dev stage must not default to 'npm start' (it is the mock/dev image), got CMD: ${cmdLine}`,
  );
});

test("Dockerfile: dev stage sets NODE_ENV=development", () => {
  assert.ok(
    /ENV\s+NODE_ENV=development\b/.test(devStageBlock()),
    "dev stage must set NODE_ENV=development",
  );
});

test("Dockerfile: dev stage reuses the runner's non-root UID/GID (1001)", () => {
  const dev = devStageBlock();
  assert.ok(dev.includes("1001"), "dev stage must create the nodejs user/group with id 1001");
  assert.ok(dev.includes("chown"), "dev stage must chown /app so the shared mock-data volume is writable");
});

test("Dockerfile: base images stay pinned to node:20-alpine (no unrelated runtime bump)", () => {
  const fromLines = [...dockerfileText.matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]);
  assert.ok(fromLines.length > 0, "no FROM statements found");
  for (const image of fromLines) {
    assert.ok(
      image === "node:20-alpine" || image === "builder",
      `unexpected base image "${image}" — only node:20-alpine and the builder stage are allowed`,
    );
  }
});

// ---------------------------------------------------------------------------
// docker-compose.mock.yml — service build targets
// ---------------------------------------------------------------------------

/**
 * Extract a named service block: from the `  <name>:` line to the next
 * two-space-indented peer key, or end of file. Null when not found.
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

test("docker-compose.mock.yml: mock-rpc service sets build target to 'dev'", () => {
  const block = extractServiceBlock(composeText, "mock-rpc");
  assert.ok(block, "mock-rpc service not found in compose file");
  assert.ok(
    /target:\s*dev\b/.test(block),
    "mock-rpc build must set 'target: dev' — the runner stage omits tsx and src/",
  );
});

test("docker-compose.mock.yml: bot service sets build target to 'dev'", () => {
  const block = extractServiceBlock(composeText, "bot");
  assert.ok(block, "bot service not found in compose file");
  assert.ok(
    /target:\s*dev\b/.test(block),
    "bot build must set 'target: dev' — the runner stage omits tsx and src/",
  );
});

test("docker-compose.mock.yml: neither service targets the 'runner' stage", () => {
  assert.ok(
    !/target:\s*runner\b/.test(composeText),
    "mock compose services must not target the 'runner' stage",
  );
});

test("docker-compose.mock.yml: mock-rpc command runs the mock RPC entry point", () => {
  const block = extractServiceBlock(composeText, "mock-rpc");
  assert.ok(block, "mock-rpc service not found");
  assert.ok(
    block.includes("mock-rpc"),
    "mock-rpc service command must reference the mock RPC entry point (mock:rpc or dist/stellar/mock-rpc.js)",
  );
});

test("docker-compose.mock.yml: bot command runs the mock poller entry point", () => {
  const block = extractServiceBlock(composeText, "bot");
  assert.ok(block, "bot service not found");
  assert.ok(
    block.includes("mock-run") || block.includes("mock:poll"),
    "bot service command must reference the mock poller entry point (mock:poll or dist/mock-run.js)",
  );
});

test("docker-compose.mock.yml: both services reference Dockerfile", () => {
  const rpc = extractServiceBlock(composeText, "mock-rpc");
  const bot = extractServiceBlock(composeText, "bot");
  assert.ok(/dockerfile:\s*Dockerfile\b/.test(rpc ?? ""), "mock-rpc must reference 'dockerfile: Dockerfile'");
  assert.ok(/dockerfile:\s*Dockerfile\b/.test(bot ?? ""), "bot must reference 'dockerfile: Dockerfile'");
});

test("docker-compose.mock.yml: both build contexts are the repo root (.)", () => {
  const rpc = extractServiceBlock(composeText, "mock-rpc");
  const bot = extractServiceBlock(composeText, "bot");
  assert.ok(/context:\s*\.(\s|$)/.test(rpc ?? ""), "mock-rpc build context must be '.'");
  assert.ok(/context:\s*\.(\s|$)/.test(bot ?? ""), "bot build context must be '.'");
});

// ---------------------------------------------------------------------------
// docker-compose.mock.yml — container hardening
// ---------------------------------------------------------------------------

const COMPOSE_SERVICES = ["mock-rpc", "bot"];

/** List entries under a service's `volumes:` key (6-space indented `- ...`). */
function serviceVolumes(block) {
  const lines = block.split(/\r?\n/);
  const start = lines.findIndex((line) => /^    volumes:\s*$/.test(line));
  if (start === -1) return [];
  const entries = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    const match = /^      -\s+(.+?)\s*$/.exec(line);
    if (!match) break;
    entries.push(match[1].replace(/^["']|["']$/g, ""));
  }
  return entries;
}

/** Split `source:target[:mode]` for the simple mount forms used in compose. */
function parseMount(spec) {
  const [source, target, ...rest] = spec.split(":");
  return { source, target, mode: rest.join(":") || "rw" };
}

/**
 * Return a list of hardening violations for one service block.
 * The only writable mount must be the `mock-data` volume at `/app/data`;
 * no bind mount (host path) is permitted.
 */
function hardeningViolations(name, block) {
  if (!block) return [`${name}: service not found`];
  const violations = [];

  if (!/^\s*read_only:\s*true\s*$/m.test(block)) {
    violations.push(`${name}: root filesystem is not read-only`);
  }
  if (
    !/^\s*cap_drop:\s*(?:\[\s*["']?ALL["']?\s*\]|$)/m.test(block) ||
    (/^\s*cap_drop:\s*$/m.test(block) && !/^\s*-\s*["']?ALL["']?\s*$/m.test(block))
  ) {
    violations.push(`${name}: does not drop ALL capabilities`);
  }
  if (
    !/^\s*security_opt:\s*\[\s*["']?no-new-privileges:true["']?\s*\]\s*$/m.test(block) &&
    !/^\s*security_opt:\s*$/m.test(block)
  ) {
    violations.push(`${name}: does not set no-new-privileges`);
  } else if (
    /^\s*security_opt:\s*$/m.test(block) &&
    !/^\s*-\s*["']?no-new-privileges:true["']?\s*$/m.test(block)
  ) {
    violations.push(`${name}: does not set no-new-privileges`);
  }

  const mounts = serviceVolumes(block).map(parseMount);
  if (mounts.length === 0) {
    violations.push(`${name}: no data volume mounted`);
  }
  for (const mount of mounts) {
    const isBind = mount.source.startsWith(".") || mount.source.startsWith("/") || mount.source.startsWith("~");
    if (isBind) {
      violations.push(`${name}: binds host path '${mount.source}' into the container`);
    }
    if (mount.source !== "mock-data" || mount.target !== "/app/data") {
      violations.push(`${name}: unexpected mount '${mount.source}:${mount.target}' (only mock-data:/app/data is allowed)`);
    }
    if (mount.mode.split(",").includes("ro")) {
      violations.push(`${name}: data volume is mounted read-only; the bot and mock RPC must write state`);
    }
  }
  return violations;
}

for (const name of COMPOSE_SERVICES) {
  test(`docker-compose.mock.yml: ${name} uses a read-only root filesystem`, () => {
    const block = extractServiceBlock(composeText, name);
    assert.ok(block, `${name} service not found`);
    assert.match(block, /^\s*read_only:\s*true\s*$/m, `${name} must set read_only: true`);
  });

  test(`docker-compose.mock.yml: ${name} drops ALL Linux capabilities`, () => {
    const block = extractServiceBlock(composeText, name);
    assert.ok(block, `${name} service not found`);
    assert.ok(
      /^\s*cap_drop:\s*\[\s*["']?ALL["']?\s*\]\s*$/m.test(block) ||
        (/^\s*cap_drop:\s*$/m.test(block) && /^\s*-\s*["']?ALL["']?\s*$/m.test(block)),
      `${name} must drop ALL capabilities (cap_drop: [ALL])`,
    );
  });

  test(`docker-compose.mock.yml: ${name} sets no-new-privileges`, () => {
    const block = extractServiceBlock(composeText, name);
    assert.ok(block, `${name} service not found`);
    assert.ok(
      /no-new-privileges:true/.test(block),
      `${name} must set security_opt no-new-privileges:true`,
    );
  });

  test(`docker-compose.mock.yml: ${name} mounts only the writable mock-data volume at /app/data`, () => {
    const block = extractServiceBlock(composeText, name);
    assert.ok(block, `${name} service not found`);
    const violations = hardeningViolations(name, block);
    assert.deepEqual(violations, [], violations.join("; "));
    const mounts = serviceVolumes(block);
    assert.deepEqual(mounts, ["mock-data:/app/data"]);
  });
}

test("docker-compose.mock.yml: top-level volumes declare only mock-data", () => {
  const volumesBlock = composeText.split(/^volumes:\s*$/m)[1] ?? "";
  const names = volumesBlock
    .split(/\r?\n/)
    .map((line) => /^  ([a-z][a-z0-9_-]*):\s*$/.exec(line)?.[1])
    .filter(Boolean);
  assert.deepEqual(names, ["mock-data"]);
});

test("docker-compose.mock.yml: hardening validator rejects unsafe mounts and flags", () => {
  const unsafe = [
    "  bot:",
    "    read_only: false",
    "    volumes:",
    "      - ./:/app:rw",
    "      - mock-data:/app/data:ro",
    "",
  ].join("\n");
  const violations = hardeningViolations("bot", unsafe);
  assert.ok(violations.some((v) => v.includes("not read-only")), violations.join("; "));
  assert.ok(violations.some((v) => v.includes("does not drop ALL capabilities")), violations.join("; "));
  assert.ok(violations.some((v) => v.includes("binds host path")), violations.join("; "));
  assert.ok(violations.some((v) => v.includes("data volume is mounted read-only")), violations.join("; "));
});

// ---------------------------------------------------------------------------
// Cross-cutting: tsx is a devDependency; mock scripts use tsx; start does not
// ---------------------------------------------------------------------------

test("package.json: tsx is in devDependencies, not dependencies", () => {
  assert.ok(pkg.devDependencies?.tsx, "tsx must be listed in devDependencies");
  assert.ok(!pkg.dependencies?.tsx, "tsx must NOT be in dependencies (it is a dev-only tool)");
});

test("package.json: mock:rpc script invokes tsx", () => {
  const script = pkg.scripts?.["mock:rpc"] ?? "";
  assert.ok(
    script.startsWith("tsx "),
    `mock:rpc must invoke tsx (got: "${script}") — the dev stage exists so this script can run in containers`,
  );
});

test("package.json: mock:poll script invokes tsx", () => {
  const script = pkg.scripts?.["mock:poll"] ?? "";
  assert.ok(
    script.startsWith("tsx "),
    `mock:poll must invoke tsx (got: "${script}") — the dev stage exists so this script can run in containers`,
  );
});

test("package.json: runner 'start' script does NOT use tsx (uses compiled dist)", () => {
  const script = pkg.scripts?.start ?? "";
  assert.ok(!script.includes("tsx"), `'start' must not use tsx: "${script}"`);
  assert.ok(script.includes("dist/"), `'start' must run the compiled dist/ entry point: "${script}"`);
});
