import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildPrivacyReport,
  formatPrivacyReportMarkdown,
  maskSecret,
  reviewText,
  runPrivacyReview,
  runPrivacyReviewCli,
} from "../dist/cli/privacy-review.js";

test("maskSecret scales the visible prefix/suffix with value length", () => {
  // Boundary: short values stay fully masked.
  assert.equal(maskSecret("12345678"), "[masked]");
  // A 13-digit chat id must not reveal eight of its digits.
  assert.equal(maskSecret("1234567890123"), "1…3");
  assert.equal(maskSecret("-1001234567890"), "-…0");
  // Longer values reveal proportionally more, capped at four per side.
  assert.equal(maskSecret("abcdefghijklmnop"), "ab…op");
  assert.equal(maskSecret("abcdefghijklmnopqrstuvwx"), "abc…vwx");
  assert.equal(maskSecret("abcdefghijklmnopqrstuvwxyz0123456789"), "abcd…6789");
});

test("reviewText excerpt for a chat id does not reveal most digits", () => {
  const findings = reviewText("notes.txt", "chat=-1001234567890\n");
  const chatId = findings.find((f) => f.kind === "telegram_chat_id");
  assert.ok(chatId);
  assert.equal(chatId.excerpt, "-…0");
});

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

test("runPrivacyReview detects secret-shaped findings and skips binary/oversized files", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "privacy-review-"));
  try {
    const secret = ["123456789:", "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"].join("");
    const textFile = path.join(dir, "notes.txt");
    const binFile = path.join(dir, "blob.bin");
    const bigFile = path.join(dir, "big.txt");
    await writeFile(textFile, `token=${secret}\nchat=-1001234567890\n`, "utf8");
    await writeFile(binFile, Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await writeFile(bigFile, "a".repeat(128), "utf8");

    const report = await runPrivacyReview([textFile, binFile, bigFile], { maxBytes: 100 });
    assert.equal(report.filesScanned, 1);
    assert.equal(report.findingCount > 0, true);
    assert.equal(report.findings.some((f) => f.kind === "telegram_bot_token"), true);
    assert.equal(report.findings.some((f) => f.kind === "telegram_chat_id"), true);
    // excerpts are masked/redacted, never raw secret
    for (const f of report.findings) {
      assert.equal(f.excerpt.includes(secret), false);
    }
    const skipped = (report.skipped ?? []).map((s) => `${path.basename(s.file)}:${s.reason}`).sort();
    assert.deepEqual(skipped, ["big.txt:oversized", "blob.bin:binary"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runPrivacyReviewCli emits markdown/json and exits non-zero on findings", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "privacy-review-cli-"));
  try {
    const bad = path.join(dir, "bad.txt");
    const clean = path.join(dir, "clean.txt");
    await writeFile(bad, ["Bearer ", "abcdefghijklmnop\n"].join(""), "utf8");
    await writeFile(clean, "nothing sensitive here\n", "utf8");

    let out = "";
    let err = "";
    const io = { stdout: (t) => { out += t; }, stderr: (t) => { err += t; } };

    const code = await runPrivacyReviewCli([bad], io);
    assert.equal(code, 1);
    assert.match(out, /# Privacy review/);
    assert.match(out, /Findings: [1-9]/);
    assert.match(out, /bearer_token/);
    assert.equal(err, "");

    out = ""; err = "";
    const jsonCode = await runPrivacyReviewCli(["--json", bad], io);
    assert.equal(jsonCode, 1);
    const parsed = JSON.parse(out);
    assert.equal(parsed.findingCount > 0, true);
    assert.equal(Array.isArray(parsed.findings), true);

    out = ""; err = "";
    const cleanCode = await runPrivacyReviewCli([clean], io);
    assert.equal(cleanCode, 0);
    assert.match(out, /No private identifiers or secret-shaped values found\./);

    out = ""; err = "";
    const usageCode = await runPrivacyReviewCli([], io);
    assert.equal(usageCode, 2);
    assert.match(err, /at least one file is required/);

    out = ""; err = "";
    const missingCode = await runPrivacyReviewCli([path.join(dir, "nope.txt")], io);
    assert.equal(missingCode, 1);
    assert.match(out, /Skipped files/);
    assert.match(out, /unreadable/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reviewText scans every line without regex state carryover", () => {
  const secret = ["123456789:", "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"].join("");
  const text = `token=${secret}\nchat=-1001234567890\nBearer abcdefghijklmnop\n`;
  const findings = reviewText("multi.txt", text);
  assert.equal(findings.some((f) => f.kind === "telegram_bot_token" && f.line === 1), true);
  assert.equal(findings.some((f) => f.kind === "telegram_chat_id" && f.line === 2), true);
  assert.equal(findings.some((f) => f.kind === "bearer_token" && f.line === 3), true);
  // ordering is by line then column then kind
  const lines = findings.map((f) => f.line);
  const sorted = [...lines].sort((a, b) => a - b);
  assert.deepEqual(lines, sorted);
});

test("reviewText compiles detectors once per scan", () => {
  const OrigRegExp = global.RegExp;
  let count = 0;
  global.RegExp = function (...args) {
    count += 1;
    return new OrigRegExp(...args);
  };
  try {
    reviewText("count.txt", "nothing sensitive here\nstill nothing\n");
    assert.equal(count, 6);
  } finally {
    global.RegExp = OrigRegExp;
  }
});
