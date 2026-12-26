-- CreateTable
CREATE TABLE "ReferralTrialGrant" (
    "id" TEXT NOT NULL,
    "referrerId" TEXT NOT NULL,
    "refereeId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralTrialGrant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReferralTrialGrant_refereeId_key" ON "ReferralTrialGrant"("refereeId");

-- CreateIndex
CREATE INDEX "ReferralTrialGrant_referrerId_idx" ON "ReferralTrialGrant"("referrerId");
