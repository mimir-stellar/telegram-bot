/**
 * Shared CLI entry-point guard and usage-error helpers.
 *
 * Keeps every command-line tool consistent whether executed via `tsx src/...ts`,
 * `node dist/...js`, a relative path, or a symlinked binary (for example macOS
 * `/var` -> `/private/var` or `node_modules/.bin/*`).
 *
 * Intentionally side-effect-free: never imports `dotenv/config` or `config.ts`,
 * so offline tools that require a clean stderr can import it safely.
 */

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXIT_ERROR, EXIT_OK, EXIT_USAGE } from "./exitCodes.js";

export { EXIT_ERROR, EXIT_OK, EXIT_USAGE };

/** Maximum length of a formatted CLI error message written to stderr. */
const MAX_CLI_ERROR_CHARS = 300;

function canonicalPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Returns true when `moduleUrl` (`import.meta.url`) matches the executed script
 * path (`argv1`, defaulting to `process.argv[1]`), resolving relative paths and
 * filesystem symlinks on both sides.
 */
export function isDirectExecution(
  moduleUrl: string,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (!argv1 || argv1.trim().length === 0) return false;
  let modulePath: string;
  try {
    modulePath = fileURLToPath(moduleUrl);
  } catch {
    return false;
  }

  const canonicalModule = canonicalPath(modulePath);
  const canonicalInvoked = canonicalPath(argv1);

  if (process.platform === "win32") {
    return canonicalModule.toLowerCase() === canonicalInvoked.toLowerCase();
  }
  return canonicalModule === canonicalInvoked;
}

export interface CliUsageErrorOptions {
  /** Process exit code for this usage error; defaults to {@link EXIT_USAGE} (4). */
  exitCode?: number;
  /** Optional usage string appended after the error message. */
  usage?: string;
}

/**
 * Typed error representing invalid CLI flags, arguments, or subcommands.
 * Maps to {@link EXIT_USAGE} (4) by default unless overridden for a tool with
 * a pre-existing documented exit-code contract.
 */
export class CliUsageError extends Error {
  readonly exitCode: number;
  readonly usage: string | undefined;

  constructor(message: string, options: CliUsageErrorOptions = {}) {
    super(message);
    this.name = "CliUsageError";
    this.exitCode = options.exitCode ?? EXIT_USAGE;
    this.usage = options.usage;
  }
}

/** Type guard for {@link CliUsageError}. */
export function isCliUsageError(err: unknown): err is CliUsageError {
  return err instanceof CliUsageError;
}

/** Resolve the exit code for a thrown CLI error. */
export function exitCodeForCliError(
  err: unknown,
  defaultCode: number = EXIT_ERROR,
): number {
  return isCliUsageError(err) ? err.exitCode : defaultCode;
}

/** Format a CLI error into a bounded single-line message with optional usage line. */
export function formatCliError(err: unknown, prefix?: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const compact = raw.replace(/\s+/g, " ").trim().slice(0, MAX_CLI_ERROR_CHARS);
  const headline = prefix ? `[${prefix}] ${compact}` : compact;
  if (isCliUsageError(err) && err.usage) {
    return `${headline}\n${err.usage}`;
  }
  return headline;
}

export interface RunCliMainOptions {
  /** Optional log prefix without brackets (e.g. `"doctor"` -> `[doctor] ...`). */
  prefix?: string;
  /** Fallback exit code for non-usage errors; defaults to {@link EXIT_ERROR} (1). */
  defaultErrorExitCode?: number;
  /** Override `process.argv[1]` for deterministic unit tests. */
  argv1?: string | undefined;
  /** Override stderr sink for deterministic unit tests. */
  stderr?: (line: string) => void;
  /** Override exit handler for deterministic unit tests. */
  exit?: (code: number) => void;
}

/**
 * Execute `fn` only when `moduleUrl` is invoked directly as a CLI entrypoint,
 * mapping {@link CliUsageError} to {@link EXIT_USAGE} (4) and unexpected errors
 * to `defaultErrorExitCode` ({@link EXIT_ERROR}).
 */
export function runCliMain(
  moduleUrl: string,
  fn: () => number | void | Promise<number | void>,
  options: RunCliMainOptions = {},
): Promise<void> | undefined {
  if (!isDirectExecution(moduleUrl, options.argv1)) return undefined;
  const stderr = options.stderr ?? ((line: string) => console.error(line));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const defaultCode = options.defaultErrorExitCode ?? EXIT_ERROR;

  return Promise.resolve()
    .then(() => fn())
    .then((code) => {
      if (typeof code === "number" && code !== EXIT_OK) {
        exit(code);
      }
    })
    .catch((err: unknown) => {
      stderr(formatCliError(err, options.prefix));
      exit(exitCodeForCliError(err, defaultCode));
    });
}
