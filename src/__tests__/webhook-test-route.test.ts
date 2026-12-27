import { NextRequest } from "next/server";
import { lookup } from "dns/promises";

jest.mock("dns/promises", () => ({ lookup: jest.fn() }));
const pinnedMock = jest.fn();
jest.mock("@/lib/pinned-request", () => ({ pinnedRequest: (...a: unknown[]) => pinnedMock(...a) }));
const authMock = jest.fn();
jest.mock("@/lib/auth", () => ({ auth: () => authMock() }));
jest.mock("@/lib/logger", () => ({ log: { warn: jest.fn(), info: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/prisma", () => ({ prisma: { webhook: { findUnique: jest.fn() } } }));

import { POST } from "@/app/api/webhooks/[id]/test/route";
import { prisma } from "@/lib/prisma";

const lookupMock = lookup as unknown as jest.Mock;
const findUnique = prisma.webhook.findUnique as unknown as jest.Mock;
const SECRET = "s3cr3t-value-should-never-leak";

const call = (id = "w1") =>
  POST(new NextRequest(`http://app.test/api/webhooks/${id}/test`, { method: "POST" }), {
    params: Promise.resolve({ id }),
  });

const okResponse = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers });

let userCounter = 0;
beforeEach(() => {
  pinnedMock.mockReset();
  lookupMock.mockReset();
  findUnique.mockReset();
  authMock.mockReset();
  userCounter += 1;
  authMock.mockResolvedValue({ user: { id: `u${userCounter}` } });
  lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  findUnique.mockResolvedValue({ id: "w1", userId: `u${userCounter}`, url: "https://hooks.example/x", secret: SECRET });
});

describe("POST /api/webhooks/[id]/test", () => {
  it("401 without a session", async () => {
    authMock.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(401);
    expect(findUnique).not.toHaveBeenCalled();
    expect(pinnedMock).not.toHaveBeenCalled();
  });

  it("404 when the webhook belongs to another user", async () => {
    findUnique.mockResolvedValue({ id: "w1", userId: "someone-else", url: "https://hooks.example/x", secret: SECRET });
    const res = await call();
    expect(res.status).toBe(404);
    expect(pinnedMock).not.toHaveBeenCalled();
  });

  it("404 when the webhook does not exist", async () => {
    findUnique.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
  });

  it("sends a signed test payload and returns only status and truncated body", async () => {
    pinnedMock.mockResolvedValue(okResponse(200, "x".repeat(1000)));
    const res = await call();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.delivered).toBe(true);
    expect(json.status).toBe(200);
    expect(json.body.length).toBeLessThanOrEqual(201);
    expect(Object.keys(json).sort()).toEqual(["body", "delivered", "status"]);
    expect(JSON.stringify(json)).not.toContain(SECRET);
    const init = pinnedMock.mock.calls[0][2];
    expect(init.method).toBe("POST");
    expect(init.headers["X-FormPilot-Signature"]).toMatch(/^[0-9a-f]{64}$/);
    expect(init.headers["X-FormPilot-Event"]).toBe("form.completed");
  });

  it("reports delivered=false for a non-2xx remote status", async () => {
    pinnedMock.mockResolvedValue(okResponse(500, "boom"));
    const json = await (await call()).json();
    expect(json).toEqual({ delivered: false, status: 500, body: "boom" });
  });

  it("rejects a stored URL that now resolves to a private address, without any request", async () => {
    lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
    const res = await call();
    expect(res.status).toBe(400);
    expect(pinnedMock).not.toHaveBeenCalled();
  });

  it("rejects a literal loopback URL", async () => {
    findUnique.mockResolvedValue({ id: "w1", userId: `u${userCounter}`, url: "http://127.0.0.1/", secret: SECRET });
    const res = await call();
    expect(res.status).toBe(400);
    expect(pinnedMock).not.toHaveBeenCalled();
  });

  it("does not follow redirects (redirect to a private host is never requested)", async () => {
    pinnedMock.mockResolvedValue(okResponse(302, "", { location: "http://169.254.169.254/" }));
    const res = await call();
    expect(pinnedMock).toHaveBeenCalledTimes(1);
    const json = await res.json();
    expect(json.delivered).toBe(false);
    expect(json.status).toBe(302);
  });

  it("502 with a generic error when the remote request fails", async () => {
    pinnedMock.mockRejectedValue(new Error("ECONNREFUSED 10.1.2.3:443 internal detail"));
    const res = await call();
    expect(res.status).toBe(502);
    const json = await res.json();
    expect(JSON.stringify(json)).not.toContain("10.1.2.3");
  });

  it("429 after too many tests in a minute", async () => {
    pinnedMock.mockImplementation(async () => okResponse(200, "ok"));
    let last = 200;
    for (let i = 0; i < 11; i++) last = (await call()).status;
    expect(last).toBe(429);
  });
});
