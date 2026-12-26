/**
 * Regression tests for the DB-backed IP limiter in demo/upload and launch-notify.
 * Bug: windowStart was reset to (now - 1h) on every hit, so the window never
 * expired and an IP stayed blocked forever after hitting the limit.
 */
import { NextRequest } from "next/server";

interface Row {
  key: string;
  count: number;
  windowStart: Date;
  updatedAt: Date;
}
type Where = { key: string; windowStart?: { lt: Date } };
interface UpsertArgs {
  where: { key: string };
  update: { count: { increment: number }; windowStart?: { set: Date }; updatedAt?: Date };
  create: { key: string; count: number; windowStart: Date };
}
interface UpdateManyArgs {
  where: Where;
  data: { count?: number; windowStart?: Date; updatedAt?: Date };
}

// In-memory stand-in for prisma.rateLimit with the same semantics as the real table.
const store = new Map<string, Row>();
const rateLimit = {
  upsert: jest.fn(async (args: UpsertArgs) => {
    const row = store.get(args.where.key);
    if (!row) {
      const created: Row = { ...args.create, updatedAt: new Date() };
      store.set(created.key, created);
      return created;
    }
    row.count += args.update.count.increment;
    if (args.update.windowStart) row.windowStart = args.update.windowStart.set;
    row.updatedAt = new Date();
    return row;
  }),
  updateMany: jest.fn(async (args: UpdateManyArgs) => {
    const row = store.get(args.where.key);
    if (!row) return { count: 0 };
    if (args.where.windowStart && !(row.windowStart < args.where.windowStart.lt)) {
      return { count: 0 };
    }
    if (args.data.count !== undefined) row.count = args.data.count;
    if (args.data.windowStart) row.windowStart = args.data.windowStart;
    return { count: 1 };
  }),
};

jest.mock("@/lib/prisma", () => ({
  prisma: {
    rateLimit: {
      upsert: (a: UpsertArgs) => rateLimit.upsert(a),
      updateMany: (a: UpdateManyArgs) => rateLimit.updateMany(a),
    },
    launchNotify: { upsert: jest.fn().mockResolvedValue({}) },
  },
}));
jest.mock("@/lib/pdf/extract", () => ({
  extractTextFromBuffer: jest.fn(),
  getPDFPageCount: jest.fn(),
}));
jest.mock("@/lib/ai/analyze-form", () => ({ analyzeFormFields: jest.fn() }));
jest.mock("@/lib/logger", () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { POST as demoUpload } from "@/app/api/demo/upload/route";
import { POST as launchNotify } from "@/app/api/launch-notify/route";

const HOUR = 60 * 60 * 1000;

function demoReq(ip: string): NextRequest {
  // No file attached: an allowed request ends in 400 "No file provided", a blocked one in 429.
  return new NextRequest("http://localhost/api/demo/upload", {
    method: "POST",
    headers: { "x-forwarded-for": ip },
    body: new FormData(),
  });
}

function notifyReq(ip: string): NextRequest {
  return new NextRequest("http://localhost/api/launch-notify", {
    method: "POST",
    headers: { "x-forwarded-for": ip, "content-type": "application/json" },
    body: JSON.stringify({ email: "a@example.com" }),
  });
}

beforeEach(() => {
  store.clear();
  jest.clearAllMocks();
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2026-12-27T00:00:00Z"));
});
afterEach(() => jest.useRealTimers());

describe("demo/upload IP limiter", () => {
  it("allows 5 per hour then returns 429 with Retry-After", async () => {
    for (let i = 0; i < 5; i++) expect((await demoUpload(demoReq("1.1.1.1"))).status).toBe(400);
    const blocked = await demoUpload(demoReq("1.1.1.1"));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
  });

  it("does not block other IPs", async () => {
    for (let i = 0; i < 6; i++) await demoUpload(demoReq("1.1.1.1"));
    expect((await demoUpload(demoReq("2.2.2.2"))).status).toBe(400);
  });

  it("still blocks inside the window (30 min later)", async () => {
    for (let i = 0; i < 6; i++) await demoUpload(demoReq("1.1.1.1"));
    jest.setSystemTime(Date.now() + 30 * 60 * 1000);
    expect((await demoUpload(demoReq("1.1.1.1"))).status).toBe(429);
  });

  it("allows again after the window expires (61 min later)", async () => {
    for (let i = 0; i < 6; i++) await demoUpload(demoReq("1.1.1.1"));
    expect((await demoUpload(demoReq("1.1.1.1"))).status).toBe(429);
    jest.setSystemTime(Date.now() + HOUR + 60 * 1000);
    expect((await demoUpload(demoReq("1.1.1.1"))).status).toBe(400);
  });

  it("starts a fresh budget of 5 after the window expires", async () => {
    for (let i = 0; i < 6; i++) await demoUpload(demoReq("1.1.1.1"));
    jest.setSystemTime(Date.now() + HOUR + 60 * 1000);
    for (let i = 0; i < 5; i++) expect((await demoUpload(demoReq("1.1.1.1"))).status).toBe(400);
    expect((await demoUpload(demoReq("1.1.1.1"))).status).toBe(429);
  });

  it("does not extend the window by hammering while blocked", async () => {
    for (let i = 0; i < 6; i++) await demoUpload(demoReq("1.1.1.1"));
    jest.setSystemTime(Date.now() + 50 * 60 * 1000);
    await demoUpload(demoReq("1.1.1.1")); // blocked hit at minute 50
    jest.setSystemTime(Date.now() + 11 * 60 * 1000); // minute 61 since first hit
    expect((await demoUpload(demoReq("1.1.1.1"))).status).toBe(400);
  });
});

describe("launch-notify IP limiter", () => {
  it("allows 3 per hour then returns 429 with Retry-After", async () => {
    for (let i = 0; i < 3; i++) expect((await launchNotify(notifyReq("3.3.3.3"))).status).toBe(200);
    const blocked = await launchNotify(notifyReq("3.3.3.3"));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
  });

  it("allows again after the window expires (61 min later)", async () => {
    for (let i = 0; i < 4; i++) await launchNotify(notifyReq("3.3.3.3"));
    expect((await launchNotify(notifyReq("3.3.3.3"))).status).toBe(429);
    jest.setSystemTime(Date.now() + HOUR + 60 * 1000);
    expect((await launchNotify(notifyReq("3.3.3.3"))).status).toBe(200);
  });
});
