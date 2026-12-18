#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const CONFIG_FILE_RE = /(?:^|[.-])config(?:s)?(?:\.[^.]+)+$/i;
const TYPESCRIPT_CONFIG_RE = /^tsconfig(?:\.[^.]+)?$/i;
const TOOL_ROOT_FILES = ["package.json", "Dockerfile", "railway.json"];
const TOOL_ROOT_RE = /^docker-compose(?:\..+)?\.(?:yml|yaml)$/i;

function walkFiles(directory) {
  if (!existsSync(directory)) return [];
  const files = [];
  for (const entry of readdirSync(directory).sort()) {
    const absolute = path.join(directory, entry);
    const stat = statSync(absolute);
    if (stat.isDirectory()) files.push(...walkFiles(absolute));
    else if (stat.isFile()) files.push(absolute);
  }
  return files;
}

function toolFiles(root) {
  const files = TOOL_ROOT_FILES.filter((name) => existsSync(path.join(root, name)))
    .map((name) => path.join(root, name));
  for (const name of readdirSync(root)) {
    if (TOOL_ROOT_RE.test(name)) files.push(path.join(root, name));
  }
  files.push(...walkFiles(path.join(root, "scripts")));
  files.push(...walkFiles(path.join(root, ".github", "workflows")));
  return [...new Set(files)];
}

/** @returns {{ok: boolean, configs: string[], unreferenced: string[]}} */
export function checkRootConfigs(root = process.cwd()) {
  const absoluteRoot = path.resolve(root);
  const configs = readdirSync(absoluteRoot)
    .filter((name) => CONFIG_FILE_RE.test(name) || TYPESCRIPT_CONFIG_RE.test(name))
    .sort();
  const sources = toolFiles(absoluteRoot).map((file) => readFileSync(file, "utf8"));
  const unreferenced = configs.filter((name) => !sources.some((source) => source.includes(name)));
  return { ok: unreferenced.length === 0, configs, unreferenced };
}

function main(argv) {
  let root = process.cwd();
  for (const arg of argv) {
    if (arg.startsWith("--root=")) root = path.resolve(arg.slice("--root=".length));
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/check-root-configs.mjs [--root=DIR]");
      return 0;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  const report = checkRootConfigs(root);
  console.log(`root config files: ${report.configs.length}`);
  if (report.ok) console.log("references: ok");
  else {
    console.error("unreferenced root config file(s):");
    for (const name of report.unreferenced) console.error(`  - ${name}`);
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) {
    console.error(`root config check failed: ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}
