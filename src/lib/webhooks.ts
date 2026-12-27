import { prisma } from "@/lib/prisma";
import crypto from "crypto";
import { safeFetch } from "@/lib/safe-fetch";

interface WebhookPayload {
  event: "form.completed";
  formId: string;
  title: string;
  category: string | null;
  completedAt: string;
  autofillRate: number | null;
  fieldCount: number;
  fieldsFilledCount: number;
}

export function signPayload(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

/**
 * Fire all enabled webhooks for a user when a form is completed.
 * Fire-and-forget — failures are silently ignored.
 */
export async function fireWebhooks(userId: string, payload: WebhookPayload): Promise<void> {
  const webhooks = await prisma.webhook.findMany({
    where: { userId, enabled: true },
    select: { url: true, secret: true },
  });

  if (webhooks.length === 0) return;

  const body = JSON.stringify(payload);

  // Deliver in parallel. Every URL is re-validated at send time (SSRF guard), redirects
  // are never followed, and failures are ignored. Callers do not await this function.
  await Promise.allSettled(
    webhooks.map((webhook) =>
      safeFetch(webhook.url, {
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
        timeoutMs: 10_000,
        maxBytes: 64 * 1024,
      })
    )
  );
}
