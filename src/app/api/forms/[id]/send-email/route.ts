import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { handleApiError } from "@/lib/api-error";
import { reserveAll, releaseAll } from "@/lib/send-limit";
import { isProUser } from "@/lib/subscription";
import { fillPDF } from "@/lib/pdf/fill";
import { generateSummaryPDF } from "@/lib/pdf/generate-summary";
import { Resend } from "resend";
import { render } from "@react-email/render";
import FilledFormEmail from "@/emails/FilledFormEmail";
import type { FormField } from "@/lib/ai/analyze-form";
import * as React from "react";

const FROM = "FormPilot <hello@getformpilot.com>";
const FROM_DOMAIN = "getformpilot.com";
const DAY_SECONDS = 24 * 60 * 60;
// Product decisions (see PR): caps are per rolling 24h window.
const PER_FORM_DAILY_LIMIT = 5;
const PER_USER_DAILY_LIMIT = 20;
const PER_RECIPIENT_DAILY_LIMIT = 3;
const SUBJECT_PREFIX = "[Message from a FormPilot user] ";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const BodySchema = z.object({
  to: z
    .string()
    .max(254)
    .refine(
      (v) => !CONTROL_CHARS.test(v) && !/[\s,;<>"()]/.test(v),
      "Invalid email address",
    )
    .pipe(z.string().email("Invalid email address")),
  subject: z
    .string()
    .min(1)
    .max(200)
    .refine((v) => !CONTROL_CHARS.test(v), "Subject must be a single line")
    .optional(),
  message: z.string().max(500).optional(),
});

function getResend() {
  return new Resend(process.env.RESEND_API_KEY);
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;

  let body: z.infer<typeof BodySchema>;
  try {
    const raw = await req.json();
    body = BodySchema.parse(raw);
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json(
        { error: err.errors[0]?.message ?? "Invalid input" },
        { status: 400 },
      );
    }
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  try {
    const form = await prisma.form.findUnique({ where: { id } });

    if (!form || form.userId !== session.user.id) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    // Pro gate: free users may only send to their own account email
    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { email: true },
    });
    const senderEmail = user?.email ?? null;
    const toLower = body.to.toLowerCase();

    // Never relay to the product's own sender domain (spoofing / mailbox abuse),
    // except the user's own address.
    if (
      toLower.endsWith(`@${FROM_DOMAIN}`) &&
      toLower !== senderEmail?.toLowerCase()
    ) {
      return NextResponse.json({ error: "Invalid recipient" }, { status: 400 });
    }

    const isPro = await isProUser(session.user.id);
    if (!isPro) {
      // Fail closed: a missing user/email must not skip the guard.
      if (!senderEmail || toLower !== senderEmail.toLowerCase()) {
        return NextResponse.json(
          {
            error:
              "Free plan: you can only send to your own account email. Upgrade to Pro to send to any address.",
          },
          { status: 403 },
        );
      }
    }

    const fields = form.fields as unknown as FormField[];
    const filledFields = fields.filter((f) => f.value);

    if (filledFields.length === 0) {
      return NextResponse.json(
        { error: "No filled fields to export" },
        { status: 400 },
      );
    }

    // Atomic reservation (per user, per form, per recipient). Released if sending fails.
    const reservation = await reserveAll([
      {
        key: `send-email:user:${session.user.id}`,
        limit: PER_USER_DAILY_LIMIT,
        windowSeconds: DAY_SECONDS,
      },
      {
        key: `send-email:form:${id}`,
        limit: PER_FORM_DAILY_LIMIT,
        windowSeconds: DAY_SECONDS,
      },
      {
        key: `send-email:rcpt:${toLower}`,
        limit: PER_RECIPIENT_DAILY_LIMIT,
        windowSeconds: DAY_SECONDS,
      },
    ]);
    if (!reservation.ok) {
      const which = reservation.blockedKey.startsWith("send-email:user:")
        ? `max ${PER_USER_DAILY_LIMIT} emails per day on your account`
        : reservation.blockedKey.startsWith("send-email:form:")
          ? `max ${PER_FORM_DAILY_LIMIT} sends per form per day`
          : "this recipient has received too many emails from FormPilot today";
      return NextResponse.json(
        { error: `Email limit reached — ${which}.` },
        { status: 429 },
      );
    }

    try {
      // Generate the attachment — same logic as export route
      let attachmentContent: Buffer;
      let attachmentFilename: string;
      let attachmentContentType: string;

      const safeTitle = form.title.replace(/[^a-z0-9]/gi, "_");

      if (form.sourceType === "PDF" && form.fileBytes) {
        try {
          const originalBuffer = Buffer.from(form.fileBytes);
          attachmentContent = Buffer.from(
            await fillPDF(originalBuffer, fields),
          );
          attachmentFilename = `${safeTitle}_filled.pdf`;
          attachmentContentType = "application/pdf";
        } catch {
          // Fall through to summary PDF
          const summaryBuffer = await generateSummaryPDF(
            form.title,
            fields,
            new Date(),
          );
          attachmentContent = Buffer.from(summaryBuffer);
          attachmentFilename = `${safeTitle}_summary.pdf`;
          attachmentContentType = "application/pdf";
        }
      } else if (form.sourceType === "IMAGE") {
        const summaryBuffer = await generateSummaryPDF(
          form.title,
          fields,
          new Date(),
        );
        attachmentContent = Buffer.from(summaryBuffer);
        attachmentFilename = `${safeTitle}_summary.pdf`;
        attachmentContentType = "application/pdf";
      } else {
        // JSON fallback
        const exportData = {
          title: form.title,
          exportedAt: new Date().toISOString(),
          fields: filledFields.map((f) => ({ label: f.label, value: f.value })),
        };
        attachmentContent = Buffer.from(JSON.stringify(exportData, null, 2));
        attachmentFilename = `${safeTitle}_filled.json`;
        attachmentContentType = "application/json";
      }

      // Render email
      const subject = body.subject
        ? `${SUBJECT_PREFIX}${body.subject}`
        : `Your completed ${form.title}`
            .replace(/[\u0000-\u001f\u007f]+/g, " ")
            .slice(0, 200);
      const html = await render(
        React.createElement(FilledFormEmail, {
          formTitle: form.title,
          senderMessage: body.message,
          senderEmail: senderEmail ?? undefined,
        }),
      );

      if (!process.env.RESEND_API_KEY) {
        // Dev/test: skip actual send but record the attempt
      } else {
        await getResend().emails.send({
          from: FROM,
          to: body.to,
          subject,
          html,
          attachments: [
            {
              filename: attachmentFilename,
              content: attachmentContent,
              contentType: attachmentContentType,
            },
          ],
        });
      }

      return NextResponse.json({ sent: true, to: body.to });
    } catch (sendErr) {
      await releaseAll(reservation.keys);
      throw sendErr;
    }
  } catch (err) {
    return handleApiError(err, "POST /api/forms/[id]/send-email");
  }
}
