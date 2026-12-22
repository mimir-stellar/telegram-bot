import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  CONVENTION_REFERENCED_CONFIG_FILES,
  isRootConfigFile,
  mentionsPath,
  findUnreferencedRootConfigFiles,
  formatUnreferencedRootConfigFiles,
} from "../scripts/check-config-references.mjs";

const execFileP = promisify(execFile);

async function makeTempRepo(files) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "config-refs-test-"));
  await execFileP("git", ["init"], { cwd: repo });
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(repo, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  await execFileP("git", ["add", "--all"], { cwd: repo });
  return repo;
}

async function withRepo(files, fn) {
  const repo = await makeTempRepo(files);
  try {
    return await fn(repo);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
}

test("config files recognised by shape, nested files and build recipes are not", () => {
  for (const name of [
    "postcss.configs.mjs",
    "jest.config.js",
    "tsconfig.json",
    "tsconfig.build.json",
    "docker-compose.mock.yml",
    ".npmrc",
    ".env.example",
  ]) {
    assert.equal(isRootConfigFile(name), true, `${name} should be a root config file`);
  }

  for (const name of [
    "Dockerfile",
    "README.md",
    "package.json.bak",
    "scripts/check-root-files.mjs",
    "nested/postcss.configs.mjs",
    "config/tsconfig.json",
    "",
  ]) {
    assert.equal(isRootConfigFile(name), false, `${name} should be out of scope`);
  }
});

test("a config named by an npm script is referenced", async () => {
  await withRepo(
    {
      "package.json": JSON.stringify({ scripts: { typecheck: "tsc -p tsconfig.json --noEmit" } }),
      "tsconfig.json": "{}\n",
    },
    async (repo) => {
      assert.deepEqual(await findUnreferencedRootConfigFiles(repo), []);
    },
  );
});

test("a config only named by itself is reported: the stray postcss config boundary", async () => {
  await withRepo(
    {
      "package.json": JSON.stringify({ scripts: { test: "node --test" } }),
      "postcss.configs.mjs": 'export default { plugins: { "@tailwindcss/postcss": {} } };\n',
    },
    async (repo) => {
      const unreferenced = await findUnreferencedRootConfigFiles(repo);
      assert.deepEqual(unreferenced, ["postcss.configs.mjs"]);
      assert.equal(
        formatUnreferencedRootConfigFiles(unreferenced),
        [
          "Root-level config file(s) no script, tool or test references:",
          "  postcss.configs.mjs",
          "Delete the unused config, or wire it into an npm script/CI step/test.",
          "If the file is loaded by convention with no in-repo reference, add a",
          "reasoned entry to CONVENTION_REFERENCED_CONFIG_FILES in",
          "scripts/check-config-references.mjs.",
        ].join("\n"),
      );
    },
  );
});

test("a config referenced by CI, a test or another config is referenced", async () => {
  await withRepo(
    {
      ".github/workflows/ci.yml": "steps:\n  - run: docker compose -f docker-compose.mock.yml up\n",
      "tests/deploy.test.mjs": 'import cfg from "../railway.json"; // .npmrc is read by npm\n',
      "docker-compose.mock.yml": "services: {}\n",
      ".npmrc": "engine-strict=true\n",
    },
    async (repo) => {
      assert.deepEqual(await findUnreferencedRootConfigFiles(repo), []);
    },
  );
});

test("documentation mentions do not keep a config alive", async () => {
  await withRepo(
    {
      "README.md": "We removed `legacy.config.js` in favour of tsconfig.\n",
      "legacy.config.js": "module.exports = {};\n",
    },
    async (repo) => {
      assert.deepEqual(await findUnreferencedRootConfigFiles(repo), ["legacy.config.js"]);
    },
  );
});

test("convention-loaded config files need no in-repo reference", async () => {
  const conventionFiles = [...CONVENTION_REFERENCED_CONFIG_FILES.keys()];
  assert.ok(conventionFiles.includes("package.json"));

  await withRepo(
    {
      "package.json": "{}\n",
      "package-lock.json": "{}\n",
      ".env.example": "BOT_TOKEN=\n",
      ".nvmrc": "22\n",
    },
    async (repo) => {
      assert.deepEqual(await findUnreferencedRootConfigFiles(repo), []);
    },
  );
});

test("package-lock.json is not treated as a reference source", async () => {
  await withRepo(
    {
      "package-lock.json": JSON.stringify({ name: "x", junk: "noisy.config.js" }),
      "noisy.config.js": "module.exports = {};\n",
    },
    async (repo) => {
      assert.deepEqual(await findUnreferencedRootConfigFiles(repo), ["noisy.config.js"]);
    },
  );
});

test("mentionsPath matches whole path tokens only", () => {
  assert.equal(mentionsPath("tsc -p tsconfig.json --noEmit", "tsconfig.json"), true);
  assert.equal(mentionsPath("COPY tsconfig.json ./\n", "tsconfig.json"), true);
  assert.equal(mentionsPath("see `.env.example` first", ".env.example"), true);
  assert.equal(mentionsPath("tsconfig.json ", "config.json"), false);
  assert.equal(mentionsPath("my-config.json", "config.json"), false);
  assert.equal(mentionsPath("tsconfig.jsons", "tsconfig.json"), false);
  assert.equal(mentionsPath("", "config.js"), false);
});

test("the repository itself keeps every root config referenced", async () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  assert.deepEqual(await findUnreferencedRootConfigFiles(repoRoot), []);
});
