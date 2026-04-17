import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getFullReferralStats } from "@/lib/referral";

/** Returns the current user's referral code, link, and stats. */
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const stats = await getFullReferralStats(session.user.id);
  return NextResponse.json(stats);
}
