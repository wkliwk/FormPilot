import { prisma } from "@/lib/prisma";

export const REFERRAL_BONUS_PER_REFERRAL = 1;
export const REFERRAL_MAX_BONUS = 5;
export const REFERRAL_TRIAL_DAYS = 30;
/** Lifetime cap on how many referees can earn a Pro trial (and bonus form) for one referrer. */
export const REFERRAL_MAX_TRIAL_REFERRALS = 5;

/** Generates a short alphanumeric referral code. */
function generateCode(): string {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789"; // no ambiguous chars (0/O, 1/l/I)
  let code = "";
  for (let i = 0; i < 8; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

/** Returns the user's referral code, creating one if they don't have it yet. */
export async function getOrCreateReferralCode(userId: string): Promise<string> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { referralCode: true } });
  if (user?.referralCode) return user.referralCode;

  // Generate a unique code — retry on collision (extremely rare)
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateCode();
    try {
      await prisma.user.update({ where: { id: userId }, data: { referralCode: code } });
      return code;
    } catch {
      // Unique constraint violation — try another code
    }
  }
  throw new Error("Failed to generate referral code");
}

/** Returns the userId for a given referral code, or null if not found. */
export async function getUserByReferralCode(code: string): Promise<string | null> {
  const user = await prisma.user.findUnique({ where: { referralCode: code }, select: { id: true } });
  return user?.id ?? null;
}

/**
 * Extends a user's Pro trial by REFERRAL_TRIAL_DAYS from today (or from current expiry if later).
 * Safe to call multiple times — always pushes the expiry forward.
 */
export async function grantProTrial(userId: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { proTrialExpiresAt: true } });
  const base = user?.proTrialExpiresAt && user.proTrialExpiresAt > new Date() ? user.proTrialExpiresAt : new Date();
  const newExpiry = new Date(base.getTime() + REFERRAL_TRIAL_DAYS * 24 * 60 * 60 * 1000);
  await prisma.user.update({ where: { id: userId }, data: { proTrialExpiresAt: newExpiry } });
}

/**
 * Grants a referral bonus (+1 bonus form and a Pro trial for both users) when a referred user
 * uploads their first form.
 *
 * Idempotent per referee via the ReferralTrialGrant ledger (unique refereeId). The ledger row is
 * persisted and never removed on form deletion, so delete + re-upload cannot re-fire the reward.
 * Each referrer can earn at most REFERRAL_MAX_TRIAL_REFERRALS grants over their lifetime.
 */
export async function grantReferralBonus(referredUserId: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: referredUserId },
    select: { referredBy: true },
  });
  if (!user?.referredBy) return;

  const referrerId = user.referredBy;
  if (referrerId === referredUserId) return; // self-referral

  // Claim the reward first: the unique refereeId makes concurrent/repeat calls no-ops
  try {
    await prisma.referralTrialGrant.create({ data: { referrerId, refereeId: referredUserId } });
  } catch (err) {
    if ((err as { code?: string }).code === "P2002") return; // already rewarded
    throw err;
  }

  // Lifetime cap per referrer: roll back the claim if over the cap
  const granted = await prisma.referralTrialGrant.count({ where: { referrerId } });
  if (granted > REFERRAL_MAX_TRIAL_REFERRALS) {
    await prisma.referralTrialGrant.delete({ where: { refereeId: referredUserId } });
    return;
  }

  // Apply bonus, capped at REFERRAL_MAX_BONUS
  await prisma.usageCount.upsert({
    where: { userId: referrerId },
    create: { userId: referrerId, formsThisMonth: 0, bonusForms: REFERRAL_BONUS_PER_REFERRAL },
    update: {
      bonusForms: { increment: REFERRAL_BONUS_PER_REFERRAL },
    },
  });

  // Re-read to enforce cap
  const usage = await prisma.usageCount.findUnique({ where: { userId: referrerId }, select: { bonusForms: true } });
  if (usage && usage.bonusForms > REFERRAL_MAX_BONUS) {
    await prisma.usageCount.update({
      where: { userId: referrerId },
      data: { bonusForms: REFERRAL_MAX_BONUS },
    });
  }

  // Grant Pro trial to both referrer and referred user
  await Promise.all([
    grantProTrial(referrerId),
    grantProTrial(referredUserId),
  ]);
}

const COMPLETION_BONUS = 2;

/**
 * Grants +2 bonus forms to the referrer when a referred user completes their first form.
 * Idempotent: uses ReferralReward table — one reward per referee, regardless of form count.
 */
export async function awardReferralBonus(referredUserId: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: referredUserId },
    select: { referredBy: true },
  });
  if (!user?.referredBy) return;

  const referrerId = user.referredBy;

  // Idempotency: skip if already rewarded for this referee
  const existing = await prisma.referralReward.findUnique({ where: { refereeId: referredUserId } });
  if (existing) return;

  // Record reward first (prevents races on concurrent completions)
  await prisma.referralReward.create({ data: { referrerId, refereeId: referredUserId } });

  // Apply bonus, capped at REFERRAL_MAX_BONUS
  await prisma.usageCount.upsert({
    where: { userId: referrerId },
    create: { userId: referrerId, formsThisMonth: 0, bonusForms: Math.min(COMPLETION_BONUS, REFERRAL_MAX_BONUS) },
    update: { bonusForms: { increment: COMPLETION_BONUS } },
  });

  // Enforce cap
  const usage = await prisma.usageCount.findUnique({ where: { userId: referrerId }, select: { bonusForms: true } });
  if (usage && usage.bonusForms > REFERRAL_MAX_BONUS) {
    await prisma.usageCount.update({ where: { userId: referrerId }, data: { bonusForms: REFERRAL_MAX_BONUS } });
  }
}

/** Returns the number of successful referrals for a user (users who signed up and uploaded ≥1 form). */
export async function getReferralStats(userId: string): Promise<{ count: number; bonusForms: number }> {
  const [count, usage] = await Promise.all([
    prisma.user.count({
      where: {
        referredBy: userId,
        forms: { some: {} }, // at least one form uploaded
      },
    }),
    prisma.usageCount.findUnique({ where: { userId }, select: { bonusForms: true } }),
  ]);
  return { count, bonusForms: usage?.bonusForms ?? 0 };
}

export interface ReferralEntry {
  email: string; // obfuscated, e.g. j***@gmail.com
  joinedAt: string; // ISO string
  activated: boolean; // has uploaded at least one form
  rewarded: boolean; // ReferralReward row exists
}

/** Returns full referral stats and history for /api/referral */
export async function getFullReferralStats(userId: string): Promise<{
  code: string;
  link: string;
  totalReferred: number;
  totalActivated: number;
  monthsEarned: number;
  referrals: ReferralEntry[];
}> {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "https://getformpilot.com";
  const [code, referredUsers, rewards] = await Promise.all([
    getOrCreateReferralCode(userId),
    prisma.user.findMany({
      where: { referredBy: userId },
      select: { id: true, email: true, createdAt: true, forms: { select: { id: true }, take: 1 } },
      orderBy: { createdAt: "desc" },
    }),
    prisma.referralReward.findMany({ where: { referrerId: userId }, select: { refereeId: true } }),
  ]);

  const rewardedSet = new Set(rewards.map((r) => r.refereeId));

  const referrals: ReferralEntry[] = referredUsers.map((u) => {
    const [local, domain] = u.email.split("@");
    const obfuscated = `${local[0]}***@${domain}`;
    return {
      email: obfuscated,
      joinedAt: u.createdAt.toISOString(),
      activated: u.forms.length > 0,
      rewarded: rewardedSet.has(u.id),
    };
  });

  const totalActivated = referrals.filter((r) => r.activated).length;
  const monthsEarned = rewards.length;

  return {
    code,
    link: `${appUrl}/?ref=${code}`,
    totalReferred: referrals.length,
    totalActivated,
    monthsEarned,
    referrals,
  };
}
