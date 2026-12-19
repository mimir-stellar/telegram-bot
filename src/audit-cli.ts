/**
 * Entrypoint for the operator audit report CLI (`npm run audit`).
 *
 * The renderer lives next to the chain scanner in `src/stellar/events.ts`;
 * this file only marks which mode was entered, so importing this module never
 * touches the RPC and importing the scanner never renders a report.
 *
 * Needs no Telegram or RPC credentials: it reads a local JSONL file and exits.
 */

import { isDirectExecution } from "./cli.js";

import { runAuditCli } from "./stellar/events.js";

if (isDirectExecution(import.meta.url)) {
  runAuditCli().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
