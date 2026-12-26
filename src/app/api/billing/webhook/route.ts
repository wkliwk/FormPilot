import { NextRequest, NextResponse } from "next/server";
import { getStripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import { resetMonthlyUsage } from "@/lib/subscription";
import { mapStripeStatus } from "@/lib/stripe-status";
import { sendEmail } from "@/lib/email";
import ProUpgradeEmail from "@/emails/ProUpgradeEmail";
import PaymentFailedEmail from "@/emails/PaymentFailedEmail";
import type Stripe from "stripe";
import * as React from "react";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? "https://getformpilot.com";

/** Extract subscription period end from item-level billing data (Stripe v21+) */
function getSubscriptionPeriodEnd(sub: Stripe.Subscription): Date | null {
  const firstItem = sub.items?.data?.[0];
  if (firstItem?.current_period_end) {
    return new Date(firstItem.current_period_end * 1000);
  }
  return null;
}

/**
 * Where-clause that only matches a subscription row whose last applied Stripe event
 * is older than this one. Stripe `created` has 1s resolution, so terminal events
 * (deleted) also win ties; everything else needs to be strictly newer.
 */
function notNewerThan(eventCreated: number, allowTie: boolean) {
  const at = new Date(eventCreated * 1000);
  return {
    OR: [
      { lastStripeEventAt: null },
      { lastStripeEventAt: allowTie ? { lte: at } : { lt: at } },
    ],
  };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002";
}

export async function POST(req: NextRequest) {
  const body = await req.text();
  const sig = req.headers.get("stripe-signature");

  if (!sig || !process.env.STRIPE_WEBHOOK_SECRET) {
    return NextResponse.json({ error: "Missing signature" }, { status: 400 });
  }

  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(
      body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch {
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  // Idempotency: claim the event id first. A unique violation means it was already processed.
  try {
    await prisma.stripeEvent.create({ data: { id: event.id, type: event.type } });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return NextResponse.json({ received: true, duplicate: true });
    }
    console.error("[stripe-webhook] failed to record event", event.id, err);
    return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
  }

  try {
    await handleEvent(event);
  } catch (err) {
    console.error("[stripe-webhook] handler failed", event.id, event.type, err);
    // Release the claim so Stripe's retry can process the event again
    await prisma.stripeEvent.delete({ where: { id: event.id } }).catch(() => { /* best-effort */ });
    return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}

async function handleEvent(event: Stripe.Event): Promise<void> {
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      const userId = session.metadata?.userId;
      const subscriptionId =
        typeof session.subscription === "string"
          ? session.subscription
          : session.subscription?.id;

      if (!userId || !subscriptionId) break;

      // Fetch the Stripe subscription to get the accurate period end
      const stripeSub = await getStripe().subscriptions.retrieve(subscriptionId);
      const periodEnd = getSubscriptionPeriodEnd(stripeSub);

      const eventAt = new Date(event.created * 1000);
      const existing = await prisma.subscription.findUnique({ where: { userId } });
      if (!existing) {
        await prisma.subscription.create({
          data: {
            userId,
            stripeCustomerId: session.customer as string,
            stripeSubscriptionId: subscriptionId,
            status: "ACTIVE",
            lastStripeEventAt: eventAt,
            ...(periodEnd ? { currentPeriodEnd: periodEnd } : {}),
          },
        });
      } else {
        const applied = await prisma.subscription.updateMany({
          where: { userId, ...notNewerThan(event.created, false) },
          data: {
            stripeSubscriptionId: subscriptionId,
            status: "ACTIVE",
            lastStripeEventAt: eventAt,
            ...(periodEnd ? { currentPeriodEnd: periodEnd } : {}),
          },
        });
        if (applied.count === 0) {
          console.log("[stripe-webhook] ignoring stale checkout.session.completed", event.id);
          break;
        }
      }

      // Send Pro upgrade confirmation email (best-effort)
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (user?.email) {
        sendEmail(
          user.email,
          "You're now on FormPilot Pro",
          React.createElement(ProUpgradeEmail, { name: user.name ?? undefined, appUrl: APP_URL })
        ).catch(() => { /* best-effort */ });
      }
      break;
    }

    case "invoice.paid": {
      const invoice = event.data.object as Stripe.Invoice;
      const customerId =
        typeof invoice.customer === "string"
          ? invoice.customer
          : (invoice.customer as Stripe.Customer)?.id;
      if (!customerId) break;

      const sub = await prisma.subscription.findUnique({
        where: { stripeCustomerId: customerId },
      });
      if (!sub) break;

      // Fetch subscription's period end from Stripe (not invoice.period_end,
      // which refers to the invoicing period and can be in the past)
      let periodEnd: Date | null = null;
      if (sub.stripeSubscriptionId) {
        const stripeSubObj = await getStripe().subscriptions.retrieve(sub.stripeSubscriptionId);
        periodEnd = getSubscriptionPeriodEnd(stripeSubObj);
      }

      // Status write is ordering-guarded but does not advance lastStripeEventAt
      // (invoice and subscription events race each other within the same second).
      await prisma.subscription.updateMany({
        where: { stripeCustomerId: customerId, ...notNewerThan(event.created, true) },
        data: {
          status: "ACTIVE",
          ...(periodEnd ? { currentPeriodEnd: periodEnd } : {}),
        },
      });

      await resetMonthlyUsage(sub.userId);
      break;
    }

    case "customer.subscription.deleted":
    case "customer.subscription.updated": {
      const stripeSub = event.data.object as Stripe.Subscription;
      const customerId =
        typeof stripeSub.customer === "string"
          ? stripeSub.customer
          : (stripeSub.customer as Stripe.Customer)?.id;
      if (!customerId) break;

      // deleted is always terminal regardless of the embedded status
      const status =
        event.type === "customer.subscription.deleted"
          ? "CANCELED"
          : mapStripeStatus(stripeSub.status);

      // Ignore events for a subscription that is no longer the one we track
      // (e.g. a late deleted event for an old subscription after re-subscribing)
      const current = await prisma.subscription.findUnique({
        where: { stripeCustomerId: customerId },
        select: { stripeSubscriptionId: true },
      });
      if (!current) break;
      if (current.stripeSubscriptionId && current.stripeSubscriptionId !== stripeSub.id) {
        console.log("[stripe-webhook] ignoring event for non-current subscription", event.id);
        break;
      }

      const subPeriodEnd = getSubscriptionPeriodEnd(stripeSub);

      const applied = await prisma.subscription.updateMany({
        where: {
          stripeCustomerId: customerId,
          ...notNewerThan(event.created, event.type === "customer.subscription.deleted"),
        },
        data: {
          status,
          lastStripeEventAt: new Date(event.created * 1000),
          stripeSubscriptionId: stripeSub.id,
          ...(subPeriodEnd ? { currentPeriodEnd: subPeriodEnd } : {}),
        },
      });
      if (applied.count === 0) {
        console.log("[stripe-webhook] ignoring stale subscription event", event.id, event.type);
      }
      break;
    }

    case "invoice.payment_failed": {
      const invoice = event.data.object as Stripe.Invoice;
      const customerId =
        typeof invoice.customer === "string"
          ? invoice.customer
          : (invoice.customer as Stripe.Customer)?.id;
      if (!customerId) break;

      const failed = await prisma.subscription.updateMany({
        where: { stripeCustomerId: customerId, ...notNewerThan(event.created, true) },
        data: { status: "PAST_DUE" },
      });
      if (failed.count === 0) break; // stale or unknown customer: no state change, no email

      // Send payment-failed email (best-effort)
      const sub = await prisma.subscription.findUnique({
        where: { stripeCustomerId: customerId },
        select: { userId: true },
      });
      if (sub?.userId) {
        const user = await prisma.user.findUnique({ where: { id: sub.userId } });
        if (user?.email) {
          sendEmail(
            user.email,
            "Action required: your FormPilot payment failed",
            React.createElement(PaymentFailedEmail, { name: user.name ?? undefined, appUrl: APP_URL })
          ).catch(() => { /* best-effort */ });
        }
      }
      break;
    }

    default:
      // Log unhandled event types but always return 200 to avoid Stripe retries
      console.log(`[stripe-webhook] unhandled event type: ${event.type}`);
      break;
  }
}
