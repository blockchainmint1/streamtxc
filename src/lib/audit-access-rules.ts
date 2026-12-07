/** Raw AWS/node error text is shown only to the video's owner. */
export function publicTranscodeError(raw: string | null | undefined, isOwner: boolean): string | null {
  if (!raw) return null;
  return isOwner ? raw : "Video conversion failed.";
}

/** Diagnostic job lookups expose only progress, never ARNs, paths or AWS error text. */
export function publicJobSummary(job: { job?: { status?: string; jobPercentComplete?: number } } | null | undefined) {
  return { job: { status: job?.job?.status ?? null, jobPercentComplete: job?.job?.jobPercentComplete ?? null } };
}

export function branchIdentityMatches(wallet: string, identity: string): boolean {
  return wallet === identity;
}

/** A renewal TX counts once the chain node reports it (mempool or mined); client inputs never decide this. */
export function renewalPaymentConfirmed(status: { confirmed?: boolean } | undefined): boolean {
  return status !== undefined && typeof status === "object";
}
/** Ledger status for a credited renewal: only a mined tx is "confirmed"; mempool rows are left for the payment-watcher to settle. */
export function renewalChainStatus(status: { confirmed?: boolean } | undefined): "confirmed" | "mempool" {
  return status?.confirmed === true ? "confirmed" : "mempool";
}
/**
 * Fields that cancel a video's expiry/removal countdown. Applied only once a
 * renewal is mined: a mempool credit extends expires_at (which already blocks
 * removal while paid time runs) but leaves the countdown in place, so a
 * payment that is later reversed resumes it instead of restarting it.
 */
const COUNTDOWN_RESET = {
  status: "active",
  expiring_at: null,
  unpin_after: null,
  notified_pre_expiry_at: null,
  notified_expiring_at: null,
  notified_3d_at: null,
  notified_1d_at: null,
} as const;
export function renewalCountdownReset(confirmed: boolean): Partial<typeof COUNTDOWN_RESET> {
  if (!confirmed) return {};
  return COUNTDOWN_RESET;
}
/** A mempool-credited renewal that vanishes for this long is treated as dropped or replaced. */
export const RENEWAL_DROPPED_AFTER_MS = 2 * 3_600_000;
/** A mempool-credited renewal still unmined after this long is reversed. */
export const RENEWAL_UNCONFIRMED_LIMIT_MS = 72 * 3_600_000;

/**
 * Settle a renewal credited from the mempool: keep it once mined (1 block),
 * take the days back if the TX disappears or never confirms.
 */
export function renewalSettlement(
  tx: { found: boolean; confirmed: boolean },
  ageMs: number,
): "confirm" | "wait" | "reverse" {
  if (tx.found && tx.confirmed) return "confirm";
  if (!tx.found && ageMs >= RENEWAL_DROPPED_AFTER_MS) return "reverse";
  if (ageMs >= RENEWAL_UNCONFIRMED_LIMIT_MS) return "reverse";
  return "wait";
}
