#!/usr/bin/env node
/**
 * Fail when a package.json script points at a missing src/, scripts/ or dist/
 * entry file (issue #1350). Offline and zero-dependency: reads package.json and
 * checks the filesystem, never runs a script.
 *
 * `dist/` is gitignored build output, so a `dist/foo.js` entry is accepted when
 * either the built file or its `src/foo.ts` source exists.
 *
 * Exit 0: every referenced entry exists. Exit 1: missing entries (listed on
 * stderr). Exit 2: the checker could not run.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ENTRY_RE = /^(?:src|scripts|dist)\/[^\s"'`*]+$/;

/** Extract src/, scripts/ and dist/ paths from a single script command. */
export function extractEntryPaths(command) {
  const entries = [];
  for (const raw of command.split(/\s+/)) {
    const token = raw.replace(/^["'`]+|["'`,;]+$/g, "").replace(/^\.\//, "");
    if (ENTRY_RE.test(token) && !entries.includes(token)) entries.push(token);
  }
  return entries;
}

/** Return true when the referenced entry (or its dist source) exists. */
export function entryExists(rootDir, entry) {
  if (fs.existsSync(path.join(rootDir, entry))) return true;
  if (entry.startsWith("dist/") && entry.endsWith(".js")) {
    const source = `src/${entry.slice("dist/".length, -".js".length)}.ts`;
    return fs.existsSync(path.join(rootDir, source));
  }
  return false;
}

/** Check a scripts object against rootDir; returns missing entries. */
export function checkScripts(scripts, rootDir) {
  const missing = [];
  for (const [name, command] of Object.entries(scripts)) {
    for (const entry of extractEntryPaths(String(command))) {
      if (!entryExists(rootDir, entry)) missing.push({ script: name, entry });
    }
  }
  return missing;
}

function main() {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  } catch (error) {
    console.error(`check-script-entries: cannot read package.json: ${error.message}`);
    process.exit(2);
  }
  const scripts = pkg.scripts ?? {};
  let checked = 0;
  for (const command of Object.values(scripts)) {
    checked += extractEntryPaths(String(command)).length;
  }
  const missing = checkScripts(scripts, rootDir);
  if (missing.length > 0) {
    for (const { script, entry } of missing) {
      console.error(`missing entry for script "${script}": ${entry}`);
    }
    process.exit(1);
  }
  console.log(`check-script-entries: ${checked} entry path(s) across ${Object.keys(scripts).length} script(s) OK`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
