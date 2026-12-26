/**
 * Vercel Cron invokes routes with GET (see vercel.json). Each cron route must
 * accept GET and POST, and must fail closed (401) without the Bearer secret.
 */
import { NextRequest } from "next/server";

const SECRET = "test-cron-secret";

jest.mock("@/lib/prisma", () => {
  const model = new Proxy(
    {},
    { get: () => jest.fn().mockResolvedValue([]) },
  );
  return { prisma: new Proxy({}, { get: () => model }) };
});
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }));
jest.mock("jose", () => ({
  SignJWT: jest.fn().mockImplementation(() => {
    const b: Record<string, unknown> = {};
    for (const k of ["setProtectedHeader", "setIssuedAt", "setExpirationTime", "setSubject"]) b[k] = () => b;
    b.sign = () => Promise.resolve("tok");
    return b;
  }),
}));
jest.mock("@/emails/StaleFormsDigestEmail", () => ({ __esModule: true, default: () => null }));
jest.mock("@/emails/DripEmail2", () => ({ __esModule: true, default: () => null }));
jest.mock("@/emails/DripEmail3", () => ({ __esModule: true, default: () => null }));
jest.mock("@/lib/logger", () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const ROUTES = [
  "nudge-abandoned",
  "digest-stale",
  "stalled-forms",
  "drip-emails",
  "purge-stale-fills",
] as const;

type Handler = (req: NextRequest) => Promise<Response>;
interface RouteModule {
  GET: Handler;
  POST: Handler;
}

function load(route: string, secret: string | undefined): RouteModule {
  let mod!: RouteModule;
  const prev = process.env.CRON_SECRET;
  if (secret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = secret;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require(`@/app/api/cron/${route}/route`) as RouteModule;
  });
  if (prev === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = prev;
  return mod;
}

function req(method: string, auth?: string): NextRequest {
  return new NextRequest(`http://localhost/api/cron/x`, {
    method,
    headers: auth ? { authorization: auth } : {},
  });
}

describe.each(ROUTES)("cron route %s", (route) => {
  it.each(["GET", "POST"] as const)("%s with correct secret returns 200", async (method) => {
    const mod = load(route, SECRET);
    const res = await mod[method](req(method, `Bearer ${SECRET}`));
    expect(res.status).toBe(200);
  });

  it.each(["GET", "POST"] as const)("%s without secret returns 401", async (method) => {
    const mod = load(route, SECRET);
    expect((await mod[method](req(method))).status).toBe(401);
  });

  it.each(["GET", "POST"] as const)("%s with wrong secret returns 401", async (method) => {
    const mod = load(route, SECRET);
    expect((await mod[method](req(method, "Bearer nope"))).status).toBe(401);
  });

  it.each(["GET", "POST"] as const)(
    "%s fails closed when CRON_SECRET is unset",
    async (method) => {
      const mod = load(route, undefined);
      expect((await mod[method](req(method, "Bearer "))).status).toBe(401);
      expect((await mod[method](req(method, "Bearer undefined"))).status).toBe(401);
    },
  );
});
