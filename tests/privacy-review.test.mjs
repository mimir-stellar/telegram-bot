import assert from "node:assert/strict";
import test from "node:test";

import { formatPrivacyReportMarkdown } from "../dist/cli/privacy-review.js";

test("formatPrivacyReportMarkdown pins escaped table output", () => {
  const report = {
    filesScanned: 1,
    findingCount: 1,
    findings: [
      {
        kind: "telegram_chat_id",
        file: "src/a|b\r\nc.ts",
        line: 3,
        column: 4,
        excerpt: "chat | id\r\npreview",
      },
    ],
  };

  assert.equal(
    formatPrivacyReportMarkdown(report),
    [
      "# Privacy review",
      "",
      "Files scanned: 1",
      "Findings: 1",
      "",
      "| File | Line | Column | Kind | Excerpt |",
      "| --- | --- | --- | --- | --- |",
      "| src/a\\|b c.ts | 3 | 4 | telegram_chat_id | chat \\| id preview |",
      "",
    ].join("\n"),
  );
});

test("formatPrivacyReportMarkdown keeps the no-findings boundary unchanged", () => {
  const report = {
    filesScanned: 0,
    findingCount: 0,
    findings: [],
  };

  assert.equal(
    formatPrivacyReportMarkdown(report),
    [
      "# Privacy review",
      "",
      "Files scanned: 0",
      "Findings: 0",
      "",
      "No private identifiers or secret-shaped values found.",
      "",
    ].join("\n"),
  );
});
