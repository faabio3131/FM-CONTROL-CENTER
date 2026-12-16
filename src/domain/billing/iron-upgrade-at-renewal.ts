/**
 * IRON plan changes (FM commercial decision, 27/11/2026, addendum):
 * Upgrades only, for a higher-priced plan within the same billing interval,
 * bought at full price through Cakto in the last 5 days before renewal.
 * After verified payment reconciliation, the higher plan's entitlements are
 * activated immediately in IRON; the superseded plan's recurrence is stopped.
 * The new paid period starts at superseded.paidThrough (the previous period's
 * end), preserving prepaid days without proration or a difference charge.
 * Downgrades and cross-interval changes are not offered.
 *
 * Billing intervals are calendar months (1 or 12), not fixed 30/365-day spans.
 * This function only validates upgrade eligibility; payment, the outbox,
 * entitlement transition and provider cancellation are governed separately.
 */
export const IRON_UPGRADE_WINDOW_DAYS = 5;
const DAY = 86_400_000;

export type IronUpgradeCheck =
  | { allowed: true; opensAt: Date; renewalAt: Date }
  | { allowed: false; reason: "not_upgrade" | "interval_mismatch" | "no_paid_period" | "window_not_open" | "period_ended"; opensAt?: Date; renewalAt?: Date };

export function ironUpgradeAtRenewal(
  current: { amountMinor: number; interval: string; paidThrough: Date | null },
  target: { amountMinor: number; interval: string },
  now: Date,
): IronUpgradeCheck {
  if (!["monthly","yearly"].includes(current.interval) || current.interval !== target.interval)
    return { allowed: false, reason: "interval_mismatch" };
  if (!Number.isSafeInteger(current.amountMinor) || !Number.isSafeInteger(target.amountMinor) ||
      current.amountMinor <= 0 || !(target.amountMinor > current.amountMinor))
    return { allowed: false, reason: "not_upgrade" };
  const renewalAt = current.paidThrough;
  if (!Number.isFinite(now.getTime()) || !renewalAt || !Number.isFinite(renewalAt.getTime())) return { allowed: false, reason: "no_paid_period" };
  const opensAt = new Date(renewalAt.getTime() - IRON_UPGRADE_WINDOW_DAYS * DAY);
  if (now.getTime() < opensAt.getTime()) return { allowed: false, reason: "window_not_open", opensAt, renewalAt };
  if (now.getTime() >= renewalAt.getTime()) return { allowed: false, reason: "period_ended", opensAt, renewalAt };
  return { allowed: true, opensAt, renewalAt };
}
