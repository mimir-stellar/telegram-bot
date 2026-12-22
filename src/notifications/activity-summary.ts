import { escapeMd } from "./format.js";
import { formatUsdc } from "../stellar/decode.js";
import type { ActivitySummaryTemplates } from "../i18n.js";
import { ACTIVITY_SUMMARY } from "../i18n.js";

export interface ActivityEvent {
  type: string;
  at: number;
  stake?: bigint;
  amount?: bigint;
  [key: string]: unknown;
}

export interface ActivityWindow {
  from: number;
  to: number;
}

export interface ActivitySummary {
  window: ActivityWindow;
  claimsCreated: number;
  claimsChallenged: number;
  claimsResolved: number;
  squadDeposits: number;
  squadWithdrawals: number;
  other: number;
  totalStake: bigint;
  totalDepositVolume: bigint;
}

const CLAIM_CREATED = "claim_created";
const CLAIM_CHALLENGED = "claim_challenged";
const CLAIM_RESOLVED = "claim_resolved";
const SQUAD_DEPOSIT = "squad_deposit";
const SQUAD_WITHDRAWAL = "squad_withdrawal";

export function buildActivitySummary(
  events: readonly ActivityEvent[],
  window: ActivityWindow,
): ActivitySummary {
  const summary: ActivitySummary = {
    window: { from: window.from, to: window.to },
    claimsCreated: 0,
    claimsChallenged: 0,
    claimsResolved: 0,
    squadDeposits: 0,
    squadWithdrawals: 0,
    other: 0,
    totalStake: 0n,
    totalDepositVolume: 0n,
  };

  for (const event of events) {
    if (event.at < window.from || event.at > window.to) {
      continue;
    }

    switch (event.type) {
      case CLAIM_CREATED:
        summary.claimsCreated += 1;
        if (typeof event.stake === "bigint") {
          summary.totalStake += event.stake;
        }
        break;
      case CLAIM_CHALLENGED:
        summary.claimsChallenged += 1;
        if (typeof event.stake === "bigint") {
          summary.totalStake += event.stake;
        }
        break;
      case CLAIM_RESOLVED:
        summary.claimsResolved += 1;
        if (typeof event.stake === "bigint") {
          summary.totalStake += event.stake;
        }
        break;
      case SQUAD_DEPOSIT:
        summary.squadDeposits += 1;
        if (typeof event.amount === "bigint") {
          summary.totalDepositVolume += event.amount;
        }
        break;
      case SQUAD_WITHDRAWAL:
        summary.squadWithdrawals += 1;
        break;
      default:
        summary.other += 1;
        break;
    }
  }

  return summary;
}

export function activitySummaryMessage(summary: ActivitySummary, t: ActivitySummaryTemplates = ACTIVITY_SUMMARY): string {
  const lines: string[] = [
    `*${escapeMd(t.heading)}*`,
    `${escapeMd(t.windowLabel)}: ${escapeMd(String(summary.window.from))} — ${escapeMd(String(summary.window.to))}`,
    `\\- ${escapeMd(t.claimsCreatedLabel)}: ${escapeMd(String(summary.claimsCreated))}`,
    `\\- ${escapeMd(t.claimsChallengedLabel)}: ${escapeMd(String(summary.claimsChallenged))}`,
    `\\- ${escapeMd(t.claimsResolvedLabel)}: ${escapeMd(String(summary.claimsResolved))}`,
    `\\- ${escapeMd(t.squadDepositsLabel)}: ${escapeMd(String(summary.squadDeposits))}`,
    `\\- ${escapeMd(t.squadWithdrawalsLabel)}: ${escapeMd(String(summary.squadWithdrawals))}`,
    `\\- ${escapeMd(t.otherLabel)}: ${escapeMd(String(summary.other))}`,
    `\\- ${escapeMd(t.totalStakeLabel)}: ${escapeMd(formatUsdc(summary.totalStake))}`,
    `\\- ${escapeMd(t.totalDepositVolumeLabel)}: ${escapeMd(formatUsdc(summary.totalDepositVolume))}`,
  ];

  return lines.join("\n");
}
