/**
 * Stripe webhook: signature, idempotency (event.id), ordering (event.created)
 * and subscription status mapping (#446).
 */
import { NextRequest } from "next/server";

type SubRow = {
  userId: string;
  stripeCustomerId: string;
  stripeSubscriptionId: string | null;
  status: string;
  currentPeriodEnd: Date | null;
  lastStripeEventAt: Date | null;
};

const mockState = {
  events: new Set<string>(),
  sub: null as SubRow | null,
  failNextUpdate: false,
};
const mockSendEmail = jest.fn().mockResolvedValue(undefined);
const mockResetUsage = jest.fn().mockResolvedValue(undefined);
let mockConstructEvent: jest.Mock;

function matches(row: SubRow, where: Record<string, unknown>): boolean {
  if (where.stripeCustomerId && row.stripeCustomerId !== where.stripeCustomerId) return false;
  if (where.userId && row.userId !== where.userId) return false;
  const or = where.OR as Array<{ lastStripeEventAt: null | { lt?: Date; lte?: Date } }> | undefined;
  if (or) {
    const last = row.lastStripeEventAt;
    return or.some((c) => {
      if (c.lastStripeEventAt === null) return last === null;
      const cond = c.lastStripeEventAt;
      if (last === null) return false;
      if (cond.lt) return last < cond.lt;
      if (cond.lte) return last <= cond.lte;
      return false;
    });
  }
  return true;
}

jest.mock("@/lib/prisma", () => ({
  prisma: {
    stripeEvent: {
      create: jest.fn(async ({ data }: { data: { id: string } }) => {
        if (mockState.events.has(data.id)) {
          throw Object.assign(new Error("Unique constraint"), { code: "P2002" });
        }
        mockState.events.add(data.id);
      }),
      delete: jest.fn(async ({ where }: { where: { id: string } }) => {
        mockState.events.delete(where.id);
      }),
    },
    subscription: {
      findUnique: jest.fn(async ({ where }: { where: Record<string, string> }) => {
        const s = mockState.sub;
        if (!s) return null;
        if (where.userId && s.userId !== where.userId) return null;
        if (where.stripeCustomerId && s.stripeCustomerId !== where.stripeCustomerId) return null;
        return { ...s };
      }),
      create: jest.fn(async ({ data }: { data: SubRow }) => {
        mockState.sub = { ...data, currentPeriodEnd: data.currentPeriodEnd ?? null } as SubRow;
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<SubRow> }) => {
        if (mockState.failNextUpdate) {
          mockState.failNextUpdate = false;
          throw new Error("db down");
        }
        if (!mockState.sub || !matches(mockState.sub, where)) return { count: 0 };
        mockState.sub = { ...mockState.sub, ...data };
        return { count: 1 };
      }),
    },
    user: {
      findUnique: jest.fn(async () => ({ id: "u1", email: "u@example.com", name: "U" })),
    },
  },
}));

jest.mock("@/lib/stripe", () => ({
  getStripe: () => ({
    webhooks: { constructEvent: (...a: unknown[]) => mockConstructEvent(...a) },
    subscriptions: {
      retrieve: jest.fn(async () => ({
        items: { data: [{ current_period_end: 1893456000 }] },
      })),
    },
  }),
}));
jest.mock("@/lib/subscription", () => ({ resetMonthlyUsage: (...a: unknown[]) => mockResetUsage(...a) }));
jest.mock("@/lib/email", () => ({ sendEmail: (...a: unknown[]) => mockSendEmail(...a) }));
jest.mock("@/emails/ProUpgradeEmail", () => ({ __esModule: true, default: () => null }));
jest.mock("@/emails/PaymentFailedEmail", () => ({ __esModule: true, default: () => null }));

import { POST } from "@/app/api/billing/webhook/route";
import { mapStripeStatus } from "@/lib/stripe-status";

function req(): NextRequest {
  return new NextRequest("http://localhost/api/billing/webhook", {
    method: "POST",
    body: "{}",
    headers: { "stripe-signature": "sig" },
  });
}

function deliver(event: object) {
  mockConstructEvent = jest.fn(() => event);
  return POST(req());
}

function subEvent(
  id: string,
  type: string,
  created: number,
  status: string,
  subId = "sub_1"
) {
  return {
    id,
    type,
    created,
    data: { object: { id: subId, customer: "cus_1", status, items: { data: [{ current_period_end: 1893456000 }] } } },
  };
}

const T = 1_800_000_000;

function seedSub(overrides: Partial<SubRow> = {}) {
  mockState.sub = {
    userId: "u1",
    stripeCustomerId: "cus_1",
    stripeSubscriptionId: "sub_1",
    status: "ACTIVE",
    currentPeriodEnd: null,
    lastStripeEventAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  mockState.events.clear();
  mockState.sub = null;
  mockState.failNextUpdate = false;
  mockSendEmail.mockClear();
  mockResetUsage.mockClear();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("signature", () => {
  it("returns 400 for a bad signature", async () => {
    mockConstructEvent = jest.fn(() => {
      throw new Error("bad sig");
    });
    const res = await POST(req());
    expect(res.status).toBe(400);
  });
});

describe("idempotency", () => {
  const invoicePaid = {
    id: "evt_paid",
    type: "invoice.paid",
    created: T,
    data: { object: { customer: "cus_1" } },
  };

  it("resets usage once when the same invoice.paid is delivered twice", async () => {
    seedSub();
    expect((await deliver(invoicePaid)).status).toBe(200);
    const second = await deliver(invoicePaid);
    expect(second.status).toBe(200);
    expect(mockResetUsage).toHaveBeenCalledTimes(1);
  });

  it("sends the payment-failed email once for a replayed invoice.payment_failed", async () => {
    seedSub();
    const ev = { id: "evt_fail", type: "invoice.payment_failed", created: T, data: { object: { customer: "cus_1" } } };
    await deliver(ev);
    await deliver(ev);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockState.sub?.status).toBe("PAST_DUE");
  });

  it("sends the Pro email once for a replayed checkout.session.completed", async () => {
    const ev = {
      id: "evt_co",
      type: "checkout.session.completed",
      created: T,
      data: { object: { metadata: { userId: "u1" }, subscription: "sub_1", customer: "cus_1" } },
    };
    await deliver(ev);
    await deliver(ev);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockState.sub?.status).toBe("ACTIVE");
  });

  it("returns 500 and releases the claim when the handler fails, so the retry is processed", async () => {
    seedSub();
    const ev = subEvent("evt_retry", "customer.subscription.updated", T, "past_due");
    mockState.failNextUpdate = true;
    expect((await deliver(ev)).status).toBe(500);
    expect(mockState.events.has("evt_retry")).toBe(false);
    expect((await deliver(ev)).status).toBe(200);
    expect(mockState.sub?.status).toBe("PAST_DUE");
  });
});

describe("ordering", () => {
  it("does not re-activate a cancelled subscription when an older updated arrives after deleted", async () => {
    seedSub();
    await deliver(subEvent("evt_del", "customer.subscription.deleted", T + 100, "canceled"));
    expect(mockState.sub?.status).toBe("CANCELED");
    await deliver(subEvent("evt_old", "customer.subscription.updated", T + 50, "active"));
    expect(mockState.sub?.status).toBe("CANCELED");
  });

  it("applies a newer event", async () => {
    seedSub({ lastStripeEventAt: new Date(T * 1000) });
    await deliver(subEvent("evt_new", "customer.subscription.updated", T + 10, "past_due"));
    expect(mockState.sub?.status).toBe("PAST_DUE");
  });

  it("lets deleted win a same-second tie", async () => {
    seedSub({ lastStripeEventAt: new Date(T * 1000) });
    await deliver(subEvent("evt_tie", "customer.subscription.deleted", T, "canceled"));
    expect(mockState.sub?.status).toBe("CANCELED");
  });

  it("ignores events for a subscription id that is not the current one", async () => {
    seedSub({ stripeSubscriptionId: "sub_new" });
    await deliver(subEvent("evt_oldsub", "customer.subscription.deleted", T, "canceled", "sub_old"));
    expect(mockState.sub?.status).toBe("ACTIVE");
    expect(mockState.sub?.stripeSubscriptionId).toBe("sub_new");
  });

  it("ignores a stale invoice.payment_failed without emailing", async () => {
    seedSub({ lastStripeEventAt: new Date((T + 100) * 1000) });
    await deliver({ id: "evt_sf", type: "invoice.payment_failed", created: T, data: { object: { customer: "cus_1" } } });
    expect(mockState.sub?.status).toBe("ACTIVE");
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});

describe("status mapping", () => {
  const cases: Array<[string, string]> = [
    ["active", "ACTIVE"],
    ["trialing", "ACTIVE"],
    ["past_due", "PAST_DUE"],
    ["unpaid", "PAST_DUE"],
    ["canceled", "CANCELED"],
    ["incomplete_expired", "CANCELED"],
    ["paused", "CANCELED"],
    ["incomplete", "INACTIVE"],
    ["some_future_status", "INACTIVE"],
  ];

  it.each(cases)("maps %s to %s", (stripe, local) => {
    expect(mapStripeStatus(stripe)).toBe(local);
  });

  it("stores a trialing subscription as ACTIVE via the webhook", async () => {
    seedSub({ status: "INACTIVE" });
    await deliver(subEvent("evt_trial", "customer.subscription.updated", T, "trialing"));
    expect(mockState.sub?.status).toBe("ACTIVE");
  });
});
