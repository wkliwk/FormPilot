import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkRateLimit } from "@/lib/rate-limit";
import { safeFetch, UnsafeUrlError } from "@/lib/safe-fetch";
import { signPayload } from "@/lib/webhooks";
import { log } from "@/lib/logger";

const MAX_BODY_CHARS = 200;

// POST /api/webhooks/[id]/test — send a sample payload to the user's own webhook, server side,
// through the SSRF guard. Never echoes the secret or the full remote response.
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rl = checkRateLimit(`webhook-test:${session.user.id}`);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many requests" },
        { status: 429, headers: { "Retry-After": String(rl.retryAfter ?? 60) } }
      );
    }

    const { id } = await params;
    const webhook = await prisma.webhook.findUnique({ where: { id } });
    if (!webhook || webhook.userId !== session.user.id) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const body = JSON.stringify({
      event: "form.completed",
      formId: "test_123",
      title: "Test Form — FormPilot Webhook",
      category: "GENERAL",
      completedAt: new Date().toISOString(),
      autofillRate: 85,
      fieldCount: 10,
      fieldsFilledCount: 8,
    });

    try {
      const result = await safeFetch(webhook.url, {
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-FormPilot-Signature": signPayload(body, webhook.secret),
            "X-FormPilot-Event": "form.completed",
          },
          body,
        },
        maxRedirects: 0,
        timeoutMs: 5_000,
        maxBytes: 1024,
      });
      const text = new TextDecoder().decode(result.body).slice(0, MAX_BODY_CHARS);
      return NextResponse.json({ delivered: result.ok, status: result.status, body: text });
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        return NextResponse.json({ error: "URL not allowed" }, { status: 400 });
      }
      return NextResponse.json({ error: "Could not reach the webhook URL" }, { status: 502 });
    }
  } catch (err) {
    log.error("webhook test failed", { err: err instanceof Error ? err.message : "unknown" });
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
