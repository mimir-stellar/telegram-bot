/**
 * Test helper: add the `--plan-digest` a reviewed dry-run would have printed to
 * a replay argv that uses `--send`, computed the same way runReplayCli does.
 */
import { readFileSync } from "node:fs";
import { networkLabel } from "../../dist/config.js";
import { buildReplayPlan } from "../../dist/stellar/replay.js";

export function withPlanDigest(argv, config) {
  if (!config || !argv.includes("--send") || argv.includes("--plan-digest")) return argv;
  const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const contract = flag("contract");
  const archive = flag("archive");
  const targets = [
    { source: "market", contractId: config.marketContractId },
    { source: "squad", contractId: config.squadContractId },
  ].filter((t) => !contract || t.source === contract);
  // Archive mode without --from uses the archive's oldest ledger, as the CLI does.
  const from = flag("from") ?? (archive ? JSON.parse(readFileSync(archive, "utf8")).ledgers.oldest : undefined);
  const toRaw = flag("to");
  const { digest } = buildReplayPlan({
    network: networkLabel(config),
    from,
    to: toRaw !== undefined ? parseInt(toRaw, 10) : null,
    targets,
  });
  const i = argv.indexOf("--send");
  return [...argv.slice(0, i + 1), "--plan-digest", digest, ...argv.slice(i + 1)];
}
