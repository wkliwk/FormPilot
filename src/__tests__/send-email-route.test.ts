/**
 * Abuse-resistance tests for POST /api/forms/[id]/send-email (#443).
 * Prisma is replaced by an in-memory fake whose $queryRaw/$executeRaw emulate
 * the atomic counter statements (single-threaded JS == row-locked upsert).
 */

const mockAuth = jest.fn();
jest.mock("@/lib/auth", () => ({ auth: () => mockAuth() }));

const mockIsPro = jest.fn();
jest.mock("@/lib/subscription", () => ({ isProUser: (id: string) => mockIsPro(id) }));

jest.mock("@/lib/pdf/fill", () => ({ fillPDF: jest.fn(async () => new Uint8Array([1])) }));
jest.mock("@/lib/pdf/generate-summary", () => ({ generateSummaryPDF: jest.fn(async () => new Uint8Array([1])) }));
jest.mock("@/emails/FilledFormEmail", () => ({ __esModule: true, default: () => null }));
const mockRender = jest.fn(async (_el: unknown) => "<html></html>");
jest.mock("@react-email/render", () => ({ render: (el: unknown) => mockRender(el) }));

const mockSend = jest.fn(async (_p: Record<string, unknown>) => ({ data: { id: "x" } }));
jest.mock("resend", () => ({ Resend: jest.fn().mockImplementation(() => ({ emails: { send: (p: Record<string, unknown>) => mockSend(p) } })) }));

type Form = { id: string; userId: string; title: string; sourceType: string; fileBytes: null; fields: unknown; filledData: unknown };
const forms = new Map<string, Form>();
let userRow: { email: string | null } | null = { email: "owner@example.com" };
const counters = new Map<string, { count: number; windowStart: number }>();

// Positional contract with src/lib/send-limit.ts: values = [key, windowSeconds x3, limit]
const fakePrisma = {
  form: {
    findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
      await Promise.resolve();
      return forms.get(where.id) ?? null;
    }),
    update: jest.fn(async () => ({})),
  },
  user: { findUnique: jest.fn(async () => userRow) },
  $queryRaw: jest.fn(async (_s: TemplateStringsArray, key: string, windowSeconds: number, _w2: number, _w3: number, limit: number) => {
    await Promise.resolve();
    const now = Date.now();
    const row = counters.get(key);
    if (!row || row.windowStart <= now - windowSeconds * 1000) {
      counters.set(key, { count: 1, windowStart: now });
      return [{ count: 1 }];
    }
    if (row.count >= limit) return [];
    row.count += 1;
    return [{ count: row.count }];
  }),
  $executeRaw: jest.fn(async (_s: TemplateStringsArray, key: string) => {
    const row = counters.get(key);
    if (row && row.count > 0) row.count -= 1;
    return 1;
  }),
};
jest.mock("@/lib/prisma", () => ({ prisma: fakePrisma }));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/forms/[id]/send-email/route";

function makeForm(id: string): Form {
  return {
    id,
    userId: "u1",
    title: "Tax form",
    sourceType: "WEB",
    fileBytes: null,
    fields: [{ label: "Name", value: "Ann" }],
    filledData: {},
  };
}

function call(formId: string, body: Record<string, unknown>) {
  const req = new NextRequest("http://localhost/api/forms/" + formId + "/send-email", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return POST(req, { params: Promise.resolve({ id: formId }) });
}

beforeEach(() => {
  jest.clearAllMocks();
  forms.clear();
  counters.clear();
  userRow = { email: "owner@example.com" };
  mockAuth.mockResolvedValue({ user: { id: "u1" } });
  mockIsPro.mockResolvedValue(true);
  process.env.RESEND_API_KEY = "re_test";
  for (let i = 0; i < 10; i++) forms.set("f" + i, makeForm("f" + i));
});

describe("send-email abuse limits", () => {
  it("parallel requests on one form send at most 5 and 429 the rest", async () => {
    const res = await Promise.all(
      Array.from({ length: 10 }, (_, i) => call("f0", { to: `r${i}@example.org` }))
    );
    const ok = res.filter((r) => r.status === 200).length;
    expect(ok).toBe(5);
    expect(res.filter((r) => r.status === 429).length).toBe(5);
    expect(mockSend).toHaveBeenCalledTimes(5);
  });

  it("per-user daily cap applies across different forms", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      for (let j = 0; j < 3; j++) {
        const r = await call("f" + i, { to: `r${i}-${j}@example.org` });
        statuses.push(r.status);
      }
    }
    expect(statuses.filter((s) => s === 200).length).toBe(20);
    expect(mockSend).toHaveBeenCalledTimes(20);
  });

  it("caps sends to the same recipient across forms", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await call("f" + i, { to: "victim@example.org" })).status);
    expect(statuses.filter((s) => s === 200).length).toBe(3);
    expect(statuses[5]).toBe(429);
  });

  it("releases the reservation when the provider fails", async () => {
    mockSend.mockRejectedValueOnce(new Error("resend down"));
    const first = await call("f0", { to: "a@example.org" });
    expect(first.status).toBeGreaterThanOrEqual(500);
    for (let i = 0; i < 5; i++) {
      expect((await call("f0", { to: `b${i}@example.org` })).status).toBe(200);
    }
  });

  it("does not consume quota for requests rejected before sending", async () => {
    forms.set("empty", { ...makeForm("empty"), fields: [{ label: "Name", value: "" }] });
    for (let i = 0; i < 10; i++) expect((await call("empty", { to: "a@example.org" })).status).toBe(400);
    expect((await call("f0", { to: "a@example.org" })).status).toBe(200);
  });
});

describe("free-plan guard", () => {
  beforeEach(() => mockIsPro.mockResolvedValue(false));

  it("fails closed (403) when the user has no email", async () => {
    userRow = { email: null };
    const res = await call("f0", { to: "victim@example.org" });
    expect(res.status).toBe(403);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("fails closed (403) when the user row is missing", async () => {
    userRow = null;
    expect((await call("f0", { to: "victim@example.org" })).status).toBe(403);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("still allows sending to own email", async () => {
    expect((await call("f0", { to: "Owner@Example.com" })).status).toBe(200);
  });

  it("blocks other recipients", async () => {
    expect((await call("f0", { to: "victim@example.org" })).status).toBe(403);
  });
});

describe("recipient and subject validation", () => {
  it.each([
    "a@example.org\r\nBcc: x@example.org",
    "a@example.org,b@example.org",
    "a@example.org;b@example.org",
    "Evil <a@example.org>",
    "a@example.org\n",
    "a b@example.org",
  ])("rejects recipient %j", async (to) => {
    const res = await call("f0", { to });
    expect(res.status).toBe(400);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("rejects subject containing newlines", async () => {
    const res = await call("f0", { to: "a@example.org", subject: "hi\r\nBcc: x@example.org" });
    expect(res.status).toBe(400);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("prefixes user-supplied subjects so they cannot impersonate the product", async () => {
    await call("f0", { to: "a@example.org", subject: "Your FormPilot account is suspended" });
    const payload = mockSend.mock.calls[0][0] as { subject: string };
    expect(payload.subject).toMatch(/^\[Message from a FormPilot user\] /);
  });

  it("strips CR/LF from the default subject derived from the form title", async () => {
    forms.set("f0", { ...makeForm("f0"), title: "Bad\r\nBcc: x@example.org" });
    await call("f0", { to: "a@example.org" });
    const payload = mockSend.mock.calls[0][0] as { subject: string };
    expect(payload.subject).not.toMatch(/[\r\n]/);
  });

  it("blocks sending to the product's own sender domain", async () => {
    const res = await call("f0", { to: "ceo@getformpilot.com" });
    expect(res.status).toBe(400);
  });

  it("passes the sender identity to the template so the message is attributed", async () => {
    await call("f0", { to: "a@example.org", message: "click http://evil.example" });
    const el = mockRender.mock.calls[0][0] as { props: { senderEmail?: string; senderMessage?: string } };
    expect(el.props.senderEmail).toBe("owner@example.com");
    expect(el.props.senderMessage).toBe("click http://evil.example");
  });
});
