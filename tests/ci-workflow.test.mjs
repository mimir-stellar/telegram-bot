import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const workflow = readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8");

function stepBlock(name) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.notEqual(start, -1, `missing workflow step: ${name}`);
  const indent = lines[start].search(/\S/);
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() !== "" && line.search(/\S/) <= indent) break;
    block.push(line);
  }
  return block.join("\n");
}

test("CI runs the e2e smoke test in every supported Node matrix leg", () => {
  assert.match(workflow, /node-version:\s*\[20,\s*22,\s*24\]/);
  const step = stepBlock("End-to-end smoke test");
  assert.match(step, /^\s+run:\s*node scripts\/e2e-smoke\.mjs\s*$/m);
  assert.doesNotMatch(step, /^\s+if:/m, "smoke step must not be gated to a single Node version");
  assert.doesNotMatch(workflow, /matrix\.node-version\s*==\s*22/, "no Node 22-only smoke gate");
  assert.match(workflow, /^\s+timeout-minutes:\s*20\s*$/m, "existing job timeout is preserved");
});
