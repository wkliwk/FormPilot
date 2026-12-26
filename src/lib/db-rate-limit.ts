import { prisma } from "@/lib/prisma";

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the current window ends (always >= 1 when blocked). */
  retryAfterSec: number;
}

/**
 * Fixed-window limiter backed by the RateLimit table (shared across serverless
 * instances). The window starts at the first hit and is NOT extended by later
 * hits, so a blocked key becomes usable again once `windowMs` has elapsed.
 */
export async function checkDbRateLimit(
  key: string,
  max: number,
  windowMs: number,
): Promise<RateLimitResult> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - windowMs);

  // 1. If the stored window has expired, atomically start a new one (count = 1).
  //    Only one concurrent request can win this conditional update.
  const reset = await prisma.rateLimit.updateMany({
    where: { key, windowStart: { lt: cutoff } },
    data: { count: 1, windowStart: now },
  });
  if (reset.count > 0) {
    return { allowed: max >= 1, retryAfterSec: Math.ceil(windowMs / 1000) };
  }

  // 2. Otherwise increment inside the current window (or create the first one).
  //    windowStart is deliberately left untouched on update.
  const rl = await prisma.rateLimit.upsert({
    where: { key },
    update: { count: { increment: 1 } },
    create: { key, count: 1, windowStart: now },
  });

  const retryAfterSec = Math.max(
    1,
    Math.ceil((rl.windowStart.getTime() + windowMs - now.getTime()) / 1000),
  );
  return { allowed: rl.count <= max, retryAfterSec };
}
