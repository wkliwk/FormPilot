/**
 * Tests for the clear-expired-sessions cron route and its schedule.
 * Vercel Cron calls GET with `Authorization: Bearer $CRON_SECRET`.
 */
import { readFileSync } from "fs";
import { join } from "path";

const findMany = jest.fn();
const update = jest.fn();

jest.mock("@/lib/prisma", () => ({
  prisma: { form: { findMany: (...a: unknown[]) => findMany(...a), update: (...a: unknown[]) => update(...a) } },
}));
jest.mock("@/lib/logger", () => ({ log: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));

type Handler = (req: import("next/server").NextRequest) => Promise<Response>;

function load(secret: string | undefined): { GET: Handler; POST: Handler } {
  jest.resetModules();
  if (secret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = secret;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("@/app/api/cron/clear-expired-sessions/route");
}

function makeReq(method: string, auth?: string): import("next/server").NextRequest {
  const headers = new Headers();
  if (auth) headers.set("authorization", auth);
  return new Request("http://localhost/api/cron/clear-expired-sessions", { method, headers }) as unknown as import("next/server").NextRequest;
}

beforeEach(() => {
  findMany.mockReset().mockResolvedValue([]);
  update.mockReset().mockResolvedValue({});
});

describe("clear-expired-sessions route", () => {
  it("GET with the correct secret returns 200", async () => {
    const { GET } = load("s3cret");
    const res = await GET(makeReq("GET", "Bearer s3cret"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cleared: 0 });
  });

  it("GET without Authorization returns 401 and does not touch the DB", async () => {
    const { GET } = load("s3cret");
    const res = await GET(makeReq("GET"));
    expect(res.status).toBe(401);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("GET with a wrong secret returns 401", async () => {
    const { GET } = load("s3cret");
    expect((await GET(makeReq("GET", "Bearer nope"))).status).toBe(401);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("fails closed when CRON_SECRET is unset (even for 'Bearer ')", async () => {
    const { GET } = load(undefined);
    expect((await GET(makeReq("GET", "Bearer "))).status).toBe(401);
    expect((await GET(makeReq("GET", "Bearer undefined"))).status).toBe(401);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("POST still requires the secret", async () => {
    const { POST } = load("s3cret");
    expect((await POST(makeReq("POST"))).status).toBe(401);
    expect((await POST(makeReq("POST", "Bearer s3cret"))).status).toBe(200);
  });

  it("GET clears expired forms", async () => {
    findMany.mockResolvedValue([{ id: "f1", fields: [{ id: "a", value: "x", fieldState: "filled" }] }]);
    const { GET } = load("s3cret");
    const res = await GET(makeReq("GET", "Bearer s3cret"));
    expect(await res.json()).toEqual({ cleared: 1 });
    expect(update).toHaveBeenCalledWith({
      where: { id: "f1" },
      data: { fields: [{ id: "a" }], filledData: {}, status: "ANALYZED" },
    });
  });
});

describe("vercel.json schedule", () => {
  it("schedules /api/cron/clear-expired-sessions", () => {
    const cfg = JSON.parse(readFileSync(join(__dirname, "../../vercel.json"), "utf8")) as {
      crons: { path: string; schedule: string }[];
    };
    const entry = cfg.crons.find((c) => c.path === "/api/cron/clear-expired-sessions");
    expect(entry).toBeDefined();
    expect(entry?.schedule.split(" ")).toHaveLength(5);
  });
});
