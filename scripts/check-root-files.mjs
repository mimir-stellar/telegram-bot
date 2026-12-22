#!/usr/bin/env node

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ROOT_FILE_ALLOWLIST } from "./root-files-allowlist.mjs";

const execFileP = promisify(execFile);

export async function getTrackedRootFiles(cwd = process.cwd()) {
  const { stdout } = await execFileP("git", ["ls-files", "--cached", "-z"], { cwd });
  return stdout.split("\0").filter((file) => file && !file.includes("/"));
}

export async function findUnexpectedRootFiles(cwd = process.cwd()) {
  const trackedRootFiles = await getTrackedRootFiles(cwd);
  return trackedRootFiles
    .filter((file) => !ROOT_FILE_ALLOWLIST.has(file))
    .sort();
}

export function formatUnexpectedRootFiles(files) {
  return [
    "Unexpected tracked root-level file(s):",
    ...files.map((file) => `  ${file}`),
    "Add reviewed filenames to scripts/root-files-allowlist.mjs to allow them.",
  ].join("\n");
}

export async function main(cwd = process.cwd()) {
  const unexpectedFiles = await findUnexpectedRootFiles(cwd);
  if (unexpectedFiles.length > 0) {
    console.error(formatUnexpectedRootFiles(unexpectedFiles));
    return 1;
  }

  console.log("tracked root-level files match the reviewed allowlist");
  return 0;
}

const invoked = process.argv[1];
if (invoked && invoked.endsWith("check-root-files.mjs")) {
  main().then((code) => {
    process.exit(code);
  }).catch((err) => {
    console.error(`root-file allowlist check error: ${err instanceof Error ? err.message : err}`);
    process.exit(2);
  });
}
