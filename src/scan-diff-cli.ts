import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export interface ScanEvent {
  id: string;
  ledger: number;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ScanReport {
  events?: ScanEvent[];
  [code: string]: unknown;
}

export type FieldDiff = {
  field: string;
  before: unknown;
  after: unknown;
};

export type EventDiff = {
  id: string;
  ledger: number;
  status: "added" | "removed" | "changed";
  fields?: FieldDiff[];
};

const MAX_REPORTED_ISSUES = 20;

/**
 * Thrown when a scan-diff input report fails structural, event-id, or ledger
 * validation (e.g. duplicate event ids within one report, missing/empty ids,
 * or missing/non-numeric ledgers).
 */
export class ScanDiffValidationError extends Error {
  readonly label: string;
  readonly issues: readonly string[];

  constructor(label: string, issues: readonly string[]) {
    const shown = issues.slice(0, MAX_REPORTED_ISSUES);
    const extra =
      issues.length > shown.length
        ? `\n  - ... and ${issues.length - shown.length} more issue(s)`
        : "";
    super(`Invalid scan report (${label}):\n${shown.map((i) => `  - ${i}`).join("\n")}${extra}`);
    this.name = "ScanDiffValidationError";
    this.label = label;
    this.issues = issues;
  }
}

function describeValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return JSON.stringify(value.slice(0, 40));
  if (typeof value === "boolean") return String(value);
  return typeof value;
}

/**
 * Validate a scan report's event list, rejecting missing/empty ids, duplicate
 * ids within the same report, and missing/non-numeric/unsafe/negative ledgers.
 *
 * Returns a map keyed by validated event id.
 */
export function validateScanReport(
  report: ScanReport,
  label: string = "report",
): Map<string, ScanEvent> {
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw new ScanDiffValidationError(label, ["expected a report object"]);
  }
  if (report.events !== undefined && !Array.isArray(report.events)) {
    throw new ScanDiffValidationError(label, ['"events" must be an array']);
  }

  const events = report.events ?? [];
  const issues: string[] = [];
  const firstIndexById = new Map<string, number>();
  const eventMap = new Map<string, ScanEvent>();

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i] as unknown;
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
      issues.push(`events[${i}]: expected an event object, got ${describeValue(ev)}`);
      continue;
    }

    const record = ev as Record<string, unknown>;
    const rawId = record.id;
    const hasValidId = typeof rawId === "string" && rawId.trim().length > 0;
    if (!hasValidId) {
      issues.push(
        `events[${i}]: missing or invalid event id (expected non-empty string, got ${describeValue(rawId)})`,
      );
    }

    const rawLedger = record.ledger;
    const hasValidLedger =
      typeof rawLedger === "number" && Number.isSafeInteger(rawLedger) && rawLedger >= 0;
    if (!hasValidLedger) {
      const idTag = hasValidId ? ` (id=${JSON.stringify(rawId)})` : "";
      issues.push(
        `events[${i}]${idTag}: missing or invalid ledger (expected non-negative safe integer, got ${describeValue(rawLedger)})`,
      );
    }

    if (hasValidId) {
      const id = rawId as string;
      const firstIndex = firstIndexById.get(id);
      if (firstIndex !== undefined) {
        issues.push(
          `events[${i}]: duplicate event id ${JSON.stringify(id)} (first seen at events[${firstIndex}])`,
        );
      } else {
        firstIndexById.set(id, i);
        if (hasValidLedger) {
          eventMap.set(id, ev as ScanEvent);
        }
      }
    }
  }

  if (issues.length > 0) {
    throw new ScanDiffValidationError(label, issues);
  }

  return eventMap;
}

const BIGINT_REGEX = /^-?\d+$/;

function isBigIntString(value: unknown): value is string {
  return typeof value === "string" && BIGINT_REGEX.test(value);
}

function normalizeValue(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(normalizeValue);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = normalizeValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (isBigIntString(a) && isBigIntString(b)) {
    try {
      return BigInt(a) === BigInt(b);
    } catch {
      return false;
    }
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    return a.every((item, i) => valuesEqual(item, b[i]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const aKeys = Object.keys(a as Record<string, unknown>).sort();
    const bKeys = Object.keys(b as Record<string, unknown>).sort();
    if (aKeys.length !== bKeys.length) {
      return false;
    }
    for (let i = 0; i < aKeys.length; i++) {
      if (aKeys[i] !== bKeys[i]) {
        return false;
      }
    }
    return aKeys.every((key) =>
      valuesEqual(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      ),
    );
  }
  return false;
}

function comparePayloads(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): FieldDiff[] {
  const a = normalizeValue(before ?? {}) as Record<string, unknown>;
  const b = normalizeValue(after ?? {}) as Record<string, unknown>;
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort();
  const diffs: FieldDiff[] = [];
  for (const key of keys) {
    const hasA = Object.prototype.hasOwnProperty.call(a, key);
    const hasB = Object.prototype.hasOwnProperty.call(b, key);
    if (!hasA) {
      diffs.push({ field: key, before: undefined, after: b[key] });
    } else if (!hasB) {
      diffs.push({ field: key, before: a[key], after: undefined });
    } else if (!valuesEqual(a[key], b[key])) {
      diffs.push({ field: key, before: a[key], after: b[key] });
    }
  }
  return diffs;
}

export function diffScans(
  beforeReport: ScanReport,
  afterReport: ScanReport,
): EventDiff[] {
  const beforeMap = validateScanReport(beforeReport, "before");
  const afterMap = validateScanReport(afterReport, "after");

  const diffs: EventDiff[] = [];
  const allIds = Array.from(new Set([...beforeMap.keys(), ...afterMap.keys()]));
  for (const id of allIds) {
    const before = beforeMap.get(id);
    const after = afterMap.get(id);
    if (!before && after) {
      diffs.push({ id, ledger: after.ledger, status: "added" });
    } else if (before && !after) {
      diffs.push({ id, ledger: before.ledger, status: "removed" });
    } else if (before && after) {
      const fields = comparePayloads(before.payload, after.payload);
      if (fields.length > 0) {
        diffs.push({
          id,
          ledger: after.ledger,
          status: "changed",
          fields,
        });
      }
    }
  }

  diffs.sort((a, b) => {
    if (a.ledger !== b.ledger) {
      return a.ledger - b.ledger;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return diffs;
}

export function formatDiffs(diffs: EventDiff[]): string {
  if (diffs.length === 0) {
    return "No differences.\n";
  }
  const lines: string[] = [];
  for (const d of diffs) {
    lines.push(`[${d.status.toUpperCase()}] ledger=${d.ledger} id=${d.id}`);
    if (d.fields && d.fields.length > 0) {
      for (const f of d.fields) {
        lines.push(
          `  ${f.field}: ${formatValue(f.before)} -> ${formatValue(f.after)}`,
        );
      }
    }
  }
  return lines.join("\n") + "\n";
}

function formatValue(value: unknown): string {
  if (value === undefined) {
    return "<undefined>";
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(normalizeValue(value));
  } catch {
    return String(value);
  }
}

function parseReport(raw: string, label: string): ScanReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label}: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid report in ${label}: expected an object`);
  }
  const report = parsed as ScanReport;
  if (report.events !== undefined && !Array.isArray(report.events)) {
    throw new Error(`Invalid report in ${label}: "events" must be an array`);
  }
  validateScanReport(report, label);
  return report;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  if (argv.length !== 2) {
    process.stderr.write("Usage: scan-diff <before.json> <after.json>\n");
    return 2;
  }
  const [beforePath, afterPath] = argv;
  let beforeReport: ScanReport;
  let afterReport: ScanReport;
  try {
    beforeReport = parseReport(readFileSync(beforePath!, "utf8"), beforePath!);
    afterReport = parseReport(readFileSync(afterPath!, "utf8"), afterPath!);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return 2;
  }

  const diffs = diffScans(beforeReport, afterReport);
  process.stdout.write(formatDiffs(diffs));
  return diffs.length === 0 ? 0 : 1;
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(path.resolve(invokedPath)).href) {
  process.exitCode = main();
}
