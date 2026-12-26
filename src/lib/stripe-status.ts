import type Stripe from "stripe";

export type LocalSubscriptionStatus = "ACTIVE" | "CANCELED" | "PAST_DUE" | "INACTIVE";

/**
 * Explicit mapping of every Stripe subscription status to our SubscriptionStatus.
 * Pro access is granted ONLY for ACTIVE (see isProUser in lib/subscription.ts).
 *
 *  active              -> ACTIVE    paid and current
 *  trialing            -> ACTIVE    trial of a paid plan keeps Pro
 *  past_due            -> PAST_DUE  payment failed, Stripe retrying. PRODUCT DECISION: no Pro
 *                                   access while PAST_DUE (conservative; no grace period)
 *  unpaid              -> PAST_DUE  retries exhausted, subscription still open; no Pro access
 *  canceled            -> CANCELED
 *  incomplete_expired  -> CANCELED  first payment never completed, subscription dead
 *  paused              -> CANCELED  trial ended without payment method; no Pro access
 *  incomplete          -> INACTIVE  first payment not yet confirmed; never granted Pro
 *
 * Unknown future statuses fall back to INACTIVE (deny Pro, not marked as cancelled).
 */
const STATUS_MAP: Record<Stripe.Subscription.Status, LocalSubscriptionStatus> = {
  active: "ACTIVE",
  trialing: "ACTIVE",
  past_due: "PAST_DUE",
  unpaid: "PAST_DUE",
  canceled: "CANCELED",
  incomplete_expired: "CANCELED",
  paused: "CANCELED",
  incomplete: "INACTIVE",
};

export function mapStripeStatus(status: string): LocalSubscriptionStatus {
  return STATUS_MAP[status as Stripe.Subscription.Status] ?? "INACTIVE";
}
