import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkRootConfigs } from "../scripts/check-root-configs.mjs";

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "root-configs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("reports a root config that no script or tool references", (t) => {
  const root = fixture(t);
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: {} }));
  writeFileSync(path.join(root, "postcss.configs.mjs"), "export default {};");
  const result = checkRootConfigs(root);
  assert.deepEqual(result.configs, ["postcss.configs.mjs"]);
  assert.deepEqual(result.unreferenced, ["postcss.configs.mjs"]);
  assert.equal(result.ok, false);
});

test("accepts configs explicitly used by package scripts and repository tools", (t) => {
  const root = fixture(t);
  mkdirSync(path.join(root, "scripts"));
  mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({
    scripts: { build: "tsc -p tsconfig.json", lint: "eslint --config eslint.config.mjs ." },
  }));
  writeFileSync(path.join(root, "tsconfig.json"), "{}");
  writeFileSync(path.join(root, "eslint.config.mjs"), "export default [];");
  writeFileSync(path.join(root, ".github", "workflows", "ci.yml"), "run: npm run build");
  writeFileSync(path.join(root, "scripts", "verify.mjs"), "import './eslint.config.mjs';");
  const result = checkRootConfigs(root);
  assert.equal(result.ok, true);
  assert.deepEqual(result.unreferenced, []);
});

test("passes when no root-level tool config files exist", (t) => {
  const root = fixture(t);
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: {} }));
  writeFileSync(path.join(root, "README.md"), "No config here.");
  assert.deepEqual(checkRootConfigs(root), { ok: true, configs: [], unreferenced: [] });
});
