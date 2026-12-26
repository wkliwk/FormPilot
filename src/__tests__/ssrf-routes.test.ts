import { NextRequest } from "next/server";
import { lookup } from "dns/promises";

jest.mock("dns/promises", () => ({ lookup: jest.fn() }));
const fetchMock = jest.fn();
jest.mock("@/lib/pinned-request", () => ({ pinnedRequest: (...a: unknown[]) => fetchMock(...a) }));
jest.mock("@/lib/auth", () => ({ auth: jest.fn().mockResolvedValue({ user: { id: "u1" } }) }));
jest.mock("@/lib/ai/provider-chain", () => ({ callTextAI: jest.fn() }));
jest.mock("@/lib/api-error", () => ({ handleApiError: jest.fn() }));
jest.mock("@/lib/logger", () => ({ log: { warn: jest.fn(), info: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/subscription", () => ({
  canUploadForm: jest.fn().mockResolvedValue({ allowed: true }),
  incrementFormUsage: jest.fn().mockResolvedValue(undefined),
  isProUser: jest.fn().mockResolvedValue(true),
}));
jest.mock("@/lib/prisma", () => ({
  prisma: {
    webhook: { findMany: jest.fn(), count: jest.fn().mockResolvedValue(0), create: jest.fn() },
    profile: { findUnique: jest.fn().mockResolvedValue(null) },
    form: { create: jest.fn() },
  },
}));

import { POST as analyzeUrl } from "@/app/api/forms/analyze-url/route";
import { POST as createWebhook } from "@/app/api/webhooks/route";
import { fireWebhooks } from "@/lib/webhooks";
import { prisma } from "@/lib/prisma";

const lookupMock = lookup as unknown as jest.Mock;
const req = (path: string, url: string) =>
  new NextRequest(`http://app.test${path}`, {
    method: "POST",
    body: JSON.stringify({ url }),
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  fetchMock.mockReset();
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});

describe("analyze-url SSRF", () => {
  it.each([
    "http://[::1]:3300/",
    "http://[::ffff:7f00:1]/",
    "http://[fd00::1]/",
    "http://169.254.169.254/",
    "http://127.1/",
    "http://user:pw@example.com/",
  ])("returns 400 and never fetches %s", async (u) => {
    const res = await analyzeUrl(req("/api/forms/analyze-url", u));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 400 for a hostname resolving to a private IP", async () => {
    lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
    const res = await analyzeUrl(req("/api/forms/analyze-url", "http://rebind.example/"));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not follow a redirect to a private IP", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://127.0.0.1:3300/admin" } }));
    const res = await analyzeUrl(req("/api/forms/analyze-url", "https://example.com/x"));
    expect(res.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("webhook registration and delivery SSRF", () => {
  it.each(["http://127.0.0.1:3300/api/stats", "http://[::1]/", "http://[fd00::1]/hook", "http://169.254.169.254/"])(
    "POST /api/webhooks rejects %s with 400",
    async (u) => {
      const res = await createWebhook(req("/api/webhooks", u));
      expect(res.status).toBe(400);
      expect(prisma.webhook.create).not.toHaveBeenCalled();
    }
  );

  it("POST /api/webhooks accepts a public URL", async () => {
    (prisma.webhook.create as jest.Mock).mockResolvedValue({ id: "w1", url: "https://example.com/h" });
    const res = await createWebhook(req("/api/webhooks", "https://example.com/h"));
    expect(res.status).toBe(201);
  });

  const payload = {
    event: "form.completed" as const, formId: "f", title: "t", category: null,
    completedAt: "now", autofillRate: null, fieldCount: 1, fieldsFilledCount: 1,
  };

  it("fireWebhooks skips stored internal URLs and does not follow redirects", async () => {
    (prisma.webhook.findMany as jest.Mock).mockResolvedValue([
      { url: "http://127.0.0.1:3300/api/stats", secret: "s" },
      { url: "https://example.com/hook", secret: "s" },
    ]);
    fetchMock.mockResolvedValue(new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }));
    await fireWebhooks("u1", payload);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0].toString()).toBe("https://example.com/hook");
    expect(fetchMock.mock.calls[0][1]).toEqual({ address: "93.184.216.34", family: 4 });
  });
});
