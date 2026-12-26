/**
 * Issue #439: free quota and referral Pro trial must not be farmable via an
 * upload / delete loop. Uses a small in-memory fake of the Prisma calls involved.
 */
import { NextRequest } from "next/server";

interface UserRow { id: string; referredBy: string | null; proTrialExpiresAt: Date | null }
interface Usage { userId: string; formsThisMonth: number; bonusForms: number; periodStart: Date }

const db = {
  users: new Map<string, UserRow>(),
  forms: new Map<string, { id: string; userId: string }>(),
  usage: new Map<string, Usage>(),
  trialGrants: new Map<string, { referrerId: string; refereeId: string }>(),
};

function uniqueError(): Error {
  return Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
}

jest.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => db.users.get(where.id) ?? null),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<UserRow> }) => {
        const u = db.users.get(where.id)!;
        Object.assign(u, data);
        return u;
      }),
    },
    form: {
      count: jest.fn(async ({ where }: { where: { userId: string } }) =>
        [...db.forms.values()].filter((f) => f.userId === where.userId).length),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => db.forms.get(where.id) ?? null),
      delete: jest.fn(async ({ where }: { where: { id: string } }) => { db.forms.delete(where.id); }),
    },
    subscription: { findUnique: jest.fn(async () => null) },
    formTemplate: { updateMany: jest.fn(async () => ({ count: 0 })) },
    usageCount: {
      upsert: jest.fn(async ({ where, create, update }: {
        where: { userId: string }; create: Partial<Usage> & { userId: string }; update: { bonusForms?: { increment: number } };
      }) => {
        const existing = db.usage.get(where.userId);
        if (!existing) {
          const row: Usage = { formsThisMonth: 0, bonusForms: 0, periodStart: new Date(), ...create };
          db.usage.set(where.userId, row);
          return row;
        }
        if (update.bonusForms) existing.bonusForms += update.bonusForms.increment;
        return existing;
      }),
      findUnique: jest.fn(async ({ where }: { where: { userId: string } }) => db.usage.get(where.userId) ?? null),
      update: jest.fn(async ({ where, data }: {
        where: { userId: string };
        data: { bonusForms?: number; formsThisMonth?: { increment?: number; decrement?: number } };
      }) => {
        const u = db.usage.get(where.userId)!;
        if (typeof data.bonusForms === "number") u.bonusForms = data.bonusForms;
        if (data.formsThisMonth?.increment) u.formsThisMonth += data.formsThisMonth.increment;
        if (data.formsThisMonth?.decrement) u.formsThisMonth -= data.formsThisMonth.decrement;
        return u;
      }),
    },
    referralTrialGrant: {
      create: jest.fn(async ({ data }: { data: { referrerId: string; refereeId: string } }) => {
        if (db.trialGrants.has(data.refereeId)) throw uniqueError();
        db.trialGrants.set(data.refereeId, data);
        return data;
      }),
      count: jest.fn(async ({ where }: { where: { referrerId: string } }) =>
        [...db.trialGrants.values()].filter((g) => g.referrerId === where.referrerId).length),
      delete: jest.fn(async ({ where }: { where: { refereeId: string } }) => { db.trialGrants.delete(where.refereeId); }),
    },
  },
}));

jest.mock("@/lib/auth", () => ({ auth: jest.fn(async () => ({ user: { id: "B" } })) }));
jest.mock("@/lib/api-error", () => ({
  handleApiError: jest.fn(() => new Response(JSON.stringify({ error: "boom" }), { status: 500 })),
}));
jest.mock("@/lib/ai/extract-memory", () => ({ extractMemoryFromForm: jest.fn() }));
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn() }));
jest.mock("@/lib/webhooks", () => ({ fireWebhooks: jest.fn() }));
jest.mock("@/emails/FormCompletedEmail", () => ({ __esModule: true, default: jest.fn() }));

import { grantReferralBonus, REFERRAL_MAX_TRIAL_REFERRALS } from "@/lib/referral";
import { canUploadForm, incrementFormUsage, FREE_FORM_LIMIT } from "@/lib/subscription";
import { DELETE } from "@/app/api/forms/[id]/route";

async function uploadForm(userId: string, formId: string): Promise<void> {
  db.forms.set(formId, { id: formId, userId });
  await incrementFormUsage(userId);
  await grantReferralBonus(userId);
}

async function deleteForm(formId: string): Promise<void> {
  const res = await DELETE({} as NextRequest, { params: Promise.resolve({ id: formId }) });
  expect(res.status).toBe(200);
}

beforeEach(() => {
  db.users.clear(); db.forms.clear(); db.usage.clear(); db.trialGrants.clear();
  db.users.set("A", { id: "A", referredBy: null, proTrialExpiresAt: null });
  db.users.set("B", { id: "B", referredBy: "A", proTrialExpiresAt: null });
});

describe("referral reward farming (#439)", () => {
  it("upload -> delete -> upload only rewards the referrer once", async () => {
    await uploadForm("B", "f1");
    const trialAfterFirst = db.users.get("A")!.proTrialExpiresAt;
    const bonusAfterFirst = db.usage.get("A")!.bonusForms;
    const refereeTrial = db.users.get("B")!.proTrialExpiresAt;
    expect(trialAfterFirst).not.toBeNull();
    expect(bonusAfterFirst).toBe(1);

    await deleteForm("f1");
    await uploadForm("B", "f2");
    await deleteForm("f2");
    await uploadForm("B", "f3");

    expect(db.users.get("A")!.proTrialExpiresAt).toEqual(trialAfterFirst);
    expect(db.users.get("B")!.proTrialExpiresAt).toEqual(refereeTrial);
    expect(db.usage.get("A")!.bonusForms).toBe(bonusAfterFirst);
    expect(db.trialGrants.size).toBe(1);
  });

  it("first-referral reward still works", async () => {
    await uploadForm("B", "f1");
    expect(db.users.get("A")!.proTrialExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect(db.users.get("B")!.proTrialExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect(db.usage.get("A")!.bonusForms).toBe(1);
  });

  it("caps the number of referrals that can earn a Pro trial per referrer", async () => {
    for (let i = 0; i < REFERRAL_MAX_TRIAL_REFERRALS + 3; i++) {
      db.users.set(`R${i}`, { id: `R${i}`, referredBy: "A", proTrialExpiresAt: null });
      await uploadForm(`R${i}`, `rf${i}`);
    }
    expect(db.trialGrants.size).toBe(REFERRAL_MAX_TRIAL_REFERRALS);
    // referrer trial is at most cap * 30 days (+ small tolerance)
    const maxMs = REFERRAL_MAX_TRIAL_REFERRALS * 30 * 24 * 3600 * 1000 + 60_000;
    expect(db.users.get("A")!.proTrialExpiresAt!.getTime() - Date.now()).toBeLessThanOrEqual(maxMs);
    // a capped referee gets nothing
    expect(db.users.get(`R${REFERRAL_MAX_TRIAL_REFERRALS}`)!.proTrialExpiresAt).toBeNull();
  });

  it("ignores self-referral", async () => {
    db.users.set("S", { id: "S", referredBy: "S", proTrialExpiresAt: null });
    await uploadForm("S", "fs");
    expect(db.users.get("S")!.proTrialExpiresAt).toBeNull();
    expect(db.trialGrants.size).toBe(0);
  });
});

describe("free quota refund (#439)", () => {
  it("deleting a form does not refund the monthly quota", async () => {
    db.users.get("B")!.referredBy = null;
    for (let i = 1; i <= FREE_FORM_LIMIT; i++) await uploadForm("B", `q${i}`);
    expect(db.usage.get("B")!.formsThisMonth).toBe(FREE_FORM_LIMIT);

    await deleteForm("q1");

    expect(db.usage.get("B")!.formsThisMonth).toBe(FREE_FORM_LIMIT);
    expect((await canUploadForm("B")).allowed).toBe(false);
  });
});
