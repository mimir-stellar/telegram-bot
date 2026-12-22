#!/usr/bin/env node
/**
 * Root config reference check (issue #1348).
 *
 * A repository-level config file is only worth keeping if something actually
 * loads it: an npm script, the CI workflow, a Docker build, a test, or the
 * tooling that reads it by convention. `postcss.configs.mjs` sat at the root
 * for months referencing `@tailwindcss/postcss`, a plugin this repository does
 * not install and no script ever executed. It was invisible to the root-file
 * allowlist (which only asks "was this filename reviewed?") and to every test,
 * because nothing consumed it.
 *
 * This check closes that gap: every tracked root-level config file must be
 * named by at least one tracked non-documentation file other than itself, or
 * be listed in `CONVENTION_REFERENCED_CONFIG_FILES` with a reason.
 *
 * Deliberate boundaries, so the check stays deterministic and offline:
 *   - the tracked file set comes from the git index (`git ls-files --cached`),
 *     so it sees exactly what a commit would contain, and it never touches the
 *     network;
 *   - a file cannot reference itself (that is how the stray config survived);
 *   - markdown is not a reference: prose describing a config does not prove a
 *     tool loads it. Genuinely convention-loaded files carry an explicit entry
 *     in `CONVENTION_REFERENCED_CONFIG_FILES` instead, so each exemption is a
 *     reviewed, commented line rather than a paragraph someone skimmed;
 *   - `package-lock.json` is skipped as a reference source: it is machine
 *     generated and matches nearly every filename by accident.
 */

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/**
 * Root config files that tooling loads by convention, with no in-repo
 * reference. Each entry needs a reason: an entry without one is how a stray
 * config becomes immortal.
 */
export const CONVENTION_REFERENCED_CONFIG_FILES = new Map([
  ["package.json", "npm reads the manifest directly; every script and dependency lives here"],
  ["package-lock.json", "npm ci/install regenerate and verify it; no script names it"],
  [".nvmrc", "nvm/fnm and CI setup-node read it from the repository root"],
  [".editorconfig", "editor and IDE integrations read it from the repository root"],
  [".gitignore", "git reads it from the repository root"],
  [".gitattributes", "git reads it from the repository root"],
  [".dockerignore", "Docker reads it from the build context root"],
  ["railway.json", "the Railway platform reads it from the repository root at deploy time"],
  [".env.example", "the documented runtime settings template; dotenv-compatible tooling and the README copy step consume it"],
]);

/**
 * Filenames at the repository root that are configuration by shape.
 * Kept narrow on purpose: build recipes (Dockerfile) and application entry
 * points are out of scope for this check.
 */
const CONFIG_NAME_PATTERNS = [
  /^(?:[^/]*\.configs?)\.(?:js|cjs|mjs|ts|cts|mts)$/i, // postcss.configs.mjs, jest.config.js
  /^(?:[^/]*[-_.])?config\.(?:json|ya?ml|toml)$/i, // config.json, bot-config.yaml
  /^tsconfig(?:\.[\w.-]+)*\.json$/i, // tsconfig.json, tsconfig.build.json
  /^docker-compose(?:\.[\w.-]+)*\.ya?ml$/i, // docker-compose.mock.yml
  /^\.[^/]*rc(?:\.[\w.-]+)*$/i, // .npmrc, .eslintrc.json
  /^\.env(?:\.[\w.-]+)*$/i, // .env, .env.example
];

/** Machine-generated indexes that match almost any filename by accident. */
const SKIPPED_REFERENCE_SOURCES = new Set(["package-lock.json"]);

/** Prose does not prove a tool loads a config file. */
const DOCUMENTATION_PATTERN = /\.(?:md|mdx|markdown)$/i;

export function isRootConfigFile(name) {
  if (typeof name !== "string" || name.length === 0) return false;
  if (name.includes("/")) return false;
  return CONFIG_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

export function isDocumentationFile(name) {
  return DOCUMENTATION_PATTERN.test(name);
}

async function getTrackedFiles(cwd) {
  const { stdout } = await execFileP("git", ["ls-files", "--cached", "-z"], { cwd });
  return stdout.split("\0").filter(Boolean);
}

/**
 * Read one tracked file. The tracked *set* comes from the Git index; content is
 * read from the working tree because it is the same bytes in CI and orders of
 * magnitude cheaper than one `git show` process per file. Paths that exist only
 * in the index (deleted in the working tree) fall back to `git show`.
 */
async function readTrackedText(cwd, file) {
  try {
    return await fs.readFile(path.join(cwd, file), "utf8");
  } catch {
    try {
      const { stdout } = await execFileP("git", ["show", `:${file}`], {
        cwd,
        maxBuffer: 20 * 1024 * 1024,
      });
      return stdout;
    } catch {
      // Binary blob or an index entry we cannot read as text.
      return null;
    }
  }
}

/**
 * Does `text` name `file` as a path token? Whole-token match, so `tsconfig.json`
 * matches `tsc -p tsconfig.json` but `config.json` does not match
 * `my-config.json` and a shorter name does not match inside a longer one.
 */
export function mentionsPath(text, file) {
  if (typeof text !== "string" || text.length === 0) return false;
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(^|[^\\w./-])${escaped}(?![\\w.-])`, "m");
  return pattern.test(text);
}

/**
 * Root-level config files that no other tracked file names.
 * Sorted, so failure output is stable across machines.
 */
export async function findUnreferencedRootConfigFiles(cwd = process.cwd()) {
  const trackedFiles = await getTrackedFiles(cwd);

  const configFiles = trackedFiles
    .filter((file) => isRootConfigFile(file) && !CONVENTION_REFERENCED_CONFIG_FILES.has(file))
    .sort();

  if (configFiles.length === 0) return [];

  const referenceSources = trackedFiles.filter(
    (file) =>
      !SKIPPED_REFERENCE_SOURCES.has(file) && !isDocumentationFile(file),
  );

  const sourceTexts = [];
  for (const file of referenceSources) {
    const text = await readTrackedText(cwd, file);
    if (text !== null) sourceTexts.push([file, text]);
  }

  return configFiles.filter((configFile) => {
    const referenced = sourceTexts.some(
      ([sourceFile, text]) => sourceFile !== configFile && mentionsPath(text, configFile),
    );
    return !referenced;
  });
}

export function formatUnreferencedRootConfigFiles(files) {
  return [
    "Root-level config file(s) no script, tool or test references:",
    ...files.map((file) => `  ${file}`),
    "Delete the unused config, or wire it into an npm script/CI step/test.",
    "If the file is loaded by convention with no in-repo reference, add a",
    "reasoned entry to CONVENTION_REFERENCED_CONFIG_FILES in",
    "scripts/check-config-references.mjs.",
  ].join("\n");
}

export async function main(cwd = process.cwd()) {
  const unreferencedFiles = await findUnreferencedRootConfigFiles(cwd);
  if (unreferencedFiles.length > 0) {
    console.error(formatUnreferencedRootConfigFiles(unreferencedFiles));
    return 1;
  }

  console.log("every tracked root-level config file is referenced by a script or tool");
  return 0;
}

const invoked = process.argv[1];
if (invoked && invoked.endsWith("check-config-references.mjs")) {
  main().then((code) => {
    process.exit(code);
  }).catch((err) => {
    console.error(`root config reference check error: ${err instanceof Error ? err.message : err}`);
    process.exit(2);
  });
}
