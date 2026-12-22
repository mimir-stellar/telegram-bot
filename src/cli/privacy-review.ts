import { readFile, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { redactText } from "../redact.js";

/** Categories of finding produced by the privacy review. */
export type PrivacyFindingKind = "telegram_chat_id" | "telegram_bot_token" | "secret_strkey" | "url_credential" | "bearer_token" | "credential_assignment";

export interface PrivacyFinding {
  kind: PrivacyFindingKind;
  file: string;
  line: number;
  column: number;
  /** Masked excerpt; never contains the raw secret value. */
  excerpt: string;
}

export interface PrivacyReviewReport {
  filesScanned: number;
  findingCount: number;
  findings: PrivacyFinding[];
  skipped?: { file: string; reason: "binary" | "oversized" | "unreadable" }[];
}

interface DetectorRule {
  kind: PrivacyFindingKind;
  pattern: RegExp;
}

/**
 * Detectors for private chat identifiers and secret-shaped values. Patterns
 * are non-global templates; a fresh global copy is created per scan (see
 * `reviewText`), not per line.
 */
const DETECTORS: readonly DetectorRule[] = [
  { kind: "telegram_bot_token", pattern: /(?<![A-Za-z0-9_-])\d{6,}:[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/ },
  { kind: "secret_strkey", pattern: /\bS[A-Z2-7]{55}\b/ },
  { kind: "telegram_chat_id", pattern: /(?<![\w-])-100\d{7,}(?!\d)/ },
  { kind: "url_credential", pattern: /\bhttps?:\/\/[^/\s:@]+:[^/\s@]+@/i },
  { kind: "bearer_token", pattern: /\bBearer\s+[A-Za-z0-9._+/=-]{8,}/i },
  {
    kind: "credential_assignment",
    pattern: /\b[A-Za-z0-9_]*(?:token|secret|password|authorization)[A-Za-z0-9_]*\s*[:=]\s*\S{8,}/i,
  },
];

/**
 * Mask a matched value, keeping only a short prefix/suffix for triage.
 *
 * The visible width scales with the value length (one character per side for
 * every eight characters, capped at four) so a short identifier such as a
 * 13-digit chat id never reveals most of its digits, while long tokens keep
 * the familiar four-character prefix/suffix.
 */
export function maskSecret(value: string): string {
  if (value.length <= 8) return "[masked]";
  const visible = Math.min(4, Math.floor(value.length / 8));
  return `${value.slice(0, visible)}…${value.slice(-visible)}`;
}

/**
 * Scan text for private identifiers and secret-shaped values. Pure and
 * deterministic: no network access, no clock, no randomness.
 */
export function reviewText(file: string, text: string): PrivacyFinding[] {
  const findings: PrivacyFinding[] = [];
  const lines = text.split(/\r?\n/);
  // Compile each detector exactly once for this scan instead of rebuilding a
  // fresh global RegExp for every line of every file. The global copies are
  // reused across lines, so lastIndex is reset before each line's exec loop.
  const detectors = DETECTORS.map((rule) => ({
    kind: rule.kind,
    pattern: new RegExp(rule.pattern.source, rule.pattern.flags.includes("i") ? "gi" : "g"),
  }));
  lines.forEach((lineText, index) => {
    for (const detector of detectors) {
      const re = detector.pattern;
      re.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(lineText)) !== null) {
        findings.push({
          kind: detector.kind,
          file,
          line: index + 1,
          column: match.index + 1,
          excerpt: redactText(maskSecret(match[0])),
        });
        if (match[0].length === 0) re.lastIndex += 1;
      }
    }
  });
  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind));
  return findings;
}

/** Review several in-memory documents; order of `sources` is preserved in output. */
export function buildPrivacyReport(sources: readonly { file: string; text: string }[]): PrivacyReviewReport {
  const findings: PrivacyFinding[] = [];
  for (const source of sources) {
    findings.push(...reviewText(source.file, source.text));
  }
  return { filesScanned: sources.length, findingCount: findings.length, findings };
}

function escapeMarkdownTableCell(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|");
}

/** Max bytes read per file to avoid scanning huge/binary blobs by accident. */
export const MAX_PRIVACY_REVIEW_BYTES = 1024 * 1024;

function isBinaryBuffer(buf: Buffer): boolean {
  // NUL byte is a strong binary signal; keep the heuristic cheap and deterministic.
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** Deterministic Markdown rendering of a report. */
export function formatPrivacyReportMarkdown(report: PrivacyReviewReport): string {
  const lines: string[] = ["# Privacy review", "", `Files scanned: ${report.filesScanned}`, `Findings: ${report.findingCount}`, ""];
  if (report.findings.length === 0) {
    lines.push("No private identifiers or secret-shaped values found.");
  } else {
    lines.push("| File | Line | Column | Kind | Excerpt |", "| --- | --- | --- | --- | --- |");
    for (const f of report.findings) {
      lines.push(
        `| ${escapeMarkdownTableCell(f.file)} | ${f.line} | ${f.column} | ${escapeMarkdownTableCell(f.kind)} | ${escapeMarkdownTableCell(f.excerpt)} |`,
      );
    }
  }
  return lines.join("\n") + "\n";
}

export interface RunPrivacyReviewOptions {
  /** Max bytes to read per file. Oversized files are skipped. */
  maxBytes?: number;
}

/** CLI entry: review the given local files (no network access). */
export async function runPrivacyReview(
  files: readonly string[],
  options: RunPrivacyReviewOptions = {},
): Promise<PrivacyReviewReport> {
  const maxBytes = options.maxBytes ?? MAX_PRIVACY_REVIEW_BYTES;
  const sources: { file: string; text: string }[] = [];
  const skipped: NonNullable<PrivacyReviewReport["skipped"]> = [];
  for (const file of [...files].sort()) {
    let st;
    try {
      st = await stat(file);
    } catch {
      skipped.push({ file, reason: "unreadable" });
      continue;
    }
    if (!st.isFile()) {
      // Directories/sockets/etc. are not scannable text sources.
      skipped.push({ file, reason: "unreadable" });
      continue;
    }
    if (st.size > maxBytes) {
      skipped.push({ file, reason: "oversized" });
      continue;
    }
    let buf: Buffer;
    try {
      buf = await readFile(file);
    } catch {
      skipped.push({ file, reason: "unreadable" });
      continue;
    }
    if (isBinaryBuffer(buf)) {
      skipped.push({ file, reason: "binary" });
      continue;
    }
    sources.push({ file, text: buf.toString("utf8") });
  }
  const report = buildPrivacyReport(sources);
  if (skipped.length > 0) report.skipped = skipped;
  return report;
}

const USAGE = `usage: npm run privacy:review -- [--json] [--max-bytes <n>] <file...>

Scans files for private chat identifiers and secret-shaped values.
Exits 0 when clean, 1 when findings exist or files were skipped, 2 on usage errors.`;

export interface PrivacyReviewCliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export async function runPrivacyReviewCli(
  argv: readonly string[] = process.argv.slice(2),
  io: PrivacyReviewCliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): Promise<number> {
  let values: { json?: boolean; "max-bytes"?: string; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...argv],
      options: {
        json: { type: "boolean", default: false },
        "max-bytes": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    }));
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`);
    return 2;
  }

  if (values.help) {
    io.stdout(`${USAGE}\n`);
    return 0;
  }

  const files = positionals;
  if (files.length === 0) {
    io.stderr(`at least one file is required\n${USAGE}\n`);
    return 2;
  }

  let maxBytes = MAX_PRIVACY_REVIEW_BYTES;
  if (values["max-bytes"] !== undefined) {
    if (!/^\d+$/.test(values["max-bytes"])) {
      io.stderr(`--max-bytes must be a positive integer, got "${values["max-bytes"]}"\n${USAGE}\n`);
      return 2;
    }
    maxBytes = Number(values["max-bytes"]);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      io.stderr(`--max-bytes must be a positive integer, got "${values["max-bytes"]}"\n${USAGE}\n`);
      return 2;
    }
  }

  try {
    const report = await runPrivacyReview(files, { maxBytes });
    if (values.json) {
      io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      let out = formatPrivacyReportMarkdown(report);
      if (report.skipped && report.skipped.length > 0) {
        const lines = out.trimEnd().split("\n");
        lines.push("", "## Skipped files", "");
        for (const s of report.skipped) {
          lines.push(`- ${escapeMarkdownTableCell(s.file)} (${s.reason})`);
        }
        out = lines.join("\n") + "\n";
      }
      io.stdout(out);
    }
    const hasProblems = report.findingCount > 0 || (report.skipped?.length ?? 0) > 0;
    return hasProblems ? 1 : 0;
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  void runPrivacyReviewCli().then((code) => {
    process.exit(code);
  });
}
