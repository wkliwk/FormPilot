/**
 * Vercel Cron invokes routes with GET and sends `Authorization: Bearer $CRON_SECRET`.
 * Each cron route must accept GET (auth unchanged), keep POST for manual calls,
 * and fail closed when CRON_SECRET is unset. (#447)
 */
import { NextRequest } from "next/server";

const SECRET = "test-cron-secret";

jest.mock("@/lib/prisma", () => ({
  prisma: {
    form: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      update: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    user: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    profile: { findUnique: jest.fn().mockResolvedValue(null) },
  },
}));
jest.mock("jose", () => {
  class SignJWT {
    setProtectedHeader() { return this; }
    setIssuedAt() { return this; }
    setExpirationTime() { return this; }
    async sign() { return "token"; }
  }
  return { SignJWT };
});
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/logger", () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("@/emails/FormAbandonedEmail", () => ({ __esModule: true, default: () => null }));
jest.mock("@/emails/StaleFormsDigestEmail", () => ({ __esModule: true, default: () => null }));
jest.mock("@/emails/StalledFormEmail", () => ({ __esModule: true, default: () => null }));
jest.mock("@/emails/DripEmail2", () => ({ __esModule: true, default: () => null }));
jest.mock("@/emails/DripEmail3", () => ({ __esModule: true, default: () => null }));

type Handler = (req: NextRequest) => Promise<Response>;
interface RouteModule {
  GET?: Handler;
  POST?: Handler;
}

const ROUTES = [
  "nudge-abandoned",
  "digest-stale",
  "stalled-forms",
  "drip-emails",
  "purge-stale-fills",
];

function load(route: string, secret: string | undefined): RouteModule {
  if (secret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = secret;
  let mod: RouteModule = {};
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require(`@/app/api/cron/${route}/route`) as RouteModule;
  });
  return mod;
}

function req(method: string, auth?: string): NextRequest {
  const headers: Record<string, string> = {};
  if (auth) headers.authorization = auth;
  return new NextRequest("http://localhost/api/cron/x", { method, headers });
}

describe.each(ROUTES)("cron route %s", (route) => {
  const original = process.env.CRON_SECRET;
  afterAll(() => {
    if (original === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = original;
  });

  it("GET with correct secret returns 200", async () => {
    const mod = load(route, SECRET);
    expect(mod.GET).toBeDefined();
    const res = await mod.GET!(req("GET", `Bearer ${SECRET}`));
    expect(res.status).toBe(200);
  });

  it("GET without secret returns 401", async () => {
    const mod = load(route, SECRET);
    const res = await mod.GET!(req("GET"));
    expect(res.status).toBe(401);
  });

  it("GET with wrong secret returns 401", async () => {
    const mod = load(route, SECRET);
    const res = await mod.GET!(req("GET", "Bearer wrong"));
    expect(res.status).toBe(401);
  });

  it("GET fails closed when CRON_SECRET is unset", async () => {
    const mod = load(route, undefined);
    const res = await mod.GET!(req("GET", "Bearer undefined"));
    expect(res.status).toBe(401);
    const res2 = await mod.GET!(req("GET", "Bearer "));
    expect(res2.status).toBe(401);
  });

  it("POST with correct secret still returns 200", async () => {
    const mod = load(route, SECRET);
    const res = await mod.POST!(req("POST", `Bearer ${SECRET}`));
    expect(res.status).toBe(200);
  });

  it("POST without secret returns 401", async () => {
    const mod = load(route, SECRET);
    const res = await mod.POST!(req("POST"));
    expect(res.status).toBe(401);
  });
});
