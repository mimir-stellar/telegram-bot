import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

function read(rel) {
  return readFileSync(path.join(root, rel), "utf8");
}

function usesLines(yaml) {
  return yaml
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- uses: ") || line.startsWith("uses: "))
    .map((line) => line.replace(/^-?\s*uses:\s*/, ""));
}

test("CI workflow pins GitHub Actions to full commit SHAs with version comments", () => {
  const workflow = read(".github/workflows/ci.yml");
  const uses = usesLines(workflow);
  assert.ok(uses.length > 0, "expected actions in workflow");

  for (const ref of uses) {
    // owner/action@<40-hex-sha> # vX.Y.Z
    assert.match(
      ref,
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}\s+#\s*v\d+\.\d+\.\d+$/,
      `action not pinned to full SHA with version comment: ${ref}`,
    );
  }

  // Guard expected actions are present (behavior-preserving pin).
  assert.ok(
    uses.some((r) => r.startsWith("actions/checkout@") && r.includes("# v7.0.1")),
    "checkout pinned to v7.0.1 SHA",
  );
  assert.ok(
    uses.some((r) => r.startsWith("actions/setup-node@") && r.includes("# v7.2.0")),
    "setup-node pinned to v7.2.0 SHA",
  );
});

test("Dependabot keeps GitHub Actions updates enabled", () => {
  const dependabot = read(".github/dependabot.yml");
  assert.match(dependabot, /package-ecosystem:\s*"github-actions"/);
  assert.match(dependabot, /directory:\s*"\/"/);
  assert.match(dependabot, /interval:\s*"weekly"/);
});
