import type { PaymentEvent } from "@/domain/billing/cakto-payment-provider-contract";
import { ironUpgradeAtRenewal } from "@/domain/billing/iron-upgrade-at-renewal";
import { createHash } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { CaktoPaymentProvider } from "@/infrastructure/subscription/cakto-payment-provider";
import { db } from "@/infrastructure/db/client";
import { billingGatewayAccounts, billingGatewayEvents, billingInvoices, billingIronEntitlementOutbox, billingProductPlans, billingProviderPayments, billingSubscriptions } from "@/infrastructure/db/billing-schema";

/** Pure Gregorian-UTC month/year addition with end-of-month clamping. */
export function advanceIronPaidCycle(start: Date, interval: "monthly" | "yearly"): Date {
  if (!Number.isFinite(start.getTime()) || !["monthly", "yearly"].includes(interval))
    throw new Error("cakto.period_invalid");
  const end = new Date(start);
  const day = end.getUTCDate();
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + (interval === "monthly" ? 1 : 12));
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, lastDay));
  return end;
}

/** The Command product ledger, never the academy-to-student financial subsystem. */
export class CaktoIronProductBilling {
  private readonly tenantId: string;
  private readonly productId: string;
  private readonly provider: CaktoPaymentProvider;

  constructor(private readonly env: Record<string, string | undefined> = process.env,
    private readonly readTransport: typeof fetch = fetch) {
    this.tenantId = env.FMCC_IRON_BILLING_TENANT_ID ?? "";
    this.productId = env.FMCC_IRON_PRODUCT_ID ?? "";
    if (!/^[A-Za-z0-9._:-]{3,128}$/.test(this.tenantId) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(this.productId))
      throw new Error("cakto.iron_scope_not_configured");
    this.provider = new CaktoPaymentProvider(env);
  }

  private async boundInvoice(invoiceId: string) {
    const rows = await db.select({
      invoice: billingInvoices, subscription: billingSubscriptions,
      gateway: billingGatewayAccounts, plan: billingProductPlans,
    }).from(billingInvoices)
      .innerJoin(billingSubscriptions, and(eq(billingSubscriptions.tenantId, billingInvoices.tenantId),
        eq(billingSubscriptions.id, billingInvoices.subscriptionId),
        eq(billingSubscriptions.productId, billingInvoices.productId),
        eq(billingSubscriptions.customerId, billingInvoices.customerId)))
      .innerJoin(billingGatewayAccounts, and(eq(billingGatewayAccounts.tenantId, billingInvoices.tenantId),
        eq(billingGatewayAccounts.id, billingInvoices.gatewayAccountId)))
      .innerJoin(billingProductPlans, and(eq(billingProductPlans.tenantId, billingInvoices.tenantId),
        eq(billingProductPlans.productId, billingInvoices.productId),
        eq(billingProductPlans.planCode, billingSubscriptions.planCode)))
      .where(and(eq(billingInvoices.tenantId, this.tenantId),
        eq(billingInvoices.productId, this.productId), eq(billingInvoices.id, invoiceId),
        sql`NOT EXISTS (SELECT 1 FROM fmcc_iron_plan_change_request r WHERE r.id = ${billingInvoices.id})`))
      .limit(1);
    const r = rows[0];
    if (!r || r.gateway.provider !== "cakto" || r.gateway.environment !== "production" ||
      r.gateway.status !== "enabled" || r.plan.status !== "active" ||
      r.invoice.amountMinor !== r.plan.amountMinor || r.invoice.currency !== "BRL")
      throw new Error("cakto.invoice_binding_not_ready");
    return r;
  }

  /** Only an authenticated/prepared canonical invoice may enter a real Cakto checkout. */
  async checkoutUrl(invoiceId: string): Promise<string> {
    const r = await this.boundInvoice(invoiceId);
    if (r.invoice.status !== "pending" || r.subscription.status !== "pending")
      throw new Error("cakto.invoice_not_pending");
    if (r.subscription.supersedesSubscriptionId) {
      const [source] = await db.select({ subscription:billingSubscriptions,plan:billingProductPlans })
        .from(billingSubscriptions).innerJoin(billingProductPlans,and(
          eq(billingProductPlans.tenantId,billingSubscriptions.tenantId),
          eq(billingProductPlans.productId,billingSubscriptions.productId),
          eq(billingProductPlans.planCode,billingSubscriptions.planCode)))
        .where(and(eq(billingSubscriptions.tenantId,this.tenantId),
          eq(billingSubscriptions.productId,this.productId),
          eq(billingSubscriptions.customerId,r.subscription.customerId),
          eq(billingSubscriptions.id,r.subscription.supersedesSubscriptionId))).limit(1);
      if(!source || source.subscription.status!=="active" ||
        !ironUpgradeAtRenewal({...source.plan,paidThrough:source.subscription.paidThrough},r.plan,new Date()).allowed)
        throw new Error("cakto.readback_upgrade_authority_changed");
    }
    const interval = r.plan.interval === "monthly" ? "month" : r.plan.interval === "yearly" ? "year" : null;
    if (!interval) throw new Error("cakto.invoice_interval_invalid");
    const result = await this.provider.createSubscription({
      customerRef: r.invoice.customerId, externalReference: invoiceId,
      price: { amountMinor: r.invoice.amountMinor, currency: "BRL" },
      interval, planCode: r.plan.planCode, description: "IRON FIT CORE - " + r.plan.planCode,
      firstDueDate: new Date().toISOString().slice(0, 10),
    });
    if (!result.checkoutUrl) throw new Error("cakto.checkout_not_available");
    return result.checkoutUrl;
  }

  /** Authenticates raw signed notification, reconciles one invoice/cycle and enqueues license changes atomically. */
  async handleWebhook(headers: Headers, raw: string): Promise<"applied" | "duplicate" | "ignored" | "unmatched"> {
    const event = this.provider.verifyWebhook(headers, raw);
    if(!event)return "ignored";
    return this.reconcile(event,String((JSON.parse(raw) as {event?:unknown}).event??""),createHash("sha256").update(raw).digest("hex"));
  }

  /** Internal processor only: READ confirmation is mandatory even for queued observations. */
  async reconcile(observation: PaymentEvent, sourceEvent: string, fingerprint: string): Promise<"applied"|"duplicate"|"ignored"|"unmatched"> {
    const paymentRef=observation.paymentRef;
    if(!paymentRef||observation.offerInterval==="one_time")return "ignored";
    let event=observation;
    const accepted = ["purchase_approved", "subscription_renewed", "subscription_late_recovered", "refund", "chargeback",
      "subscription_canceled", "subscription_late", "subscription_renewal_refused"];
    if (!sourceEvent || !accepted.includes(sourceEvent)) return "ignored";
    let binding: Awaited<ReturnType<typeof this.boundInvoice>>;
    try { binding = await this.boundInvoice(event.subscriptionRef); }
    catch { return "unmatched"; } // Worker retains and retries this observation, never acknowledges settlement.
    const planInterval = binding.plan.interval === "monthly" ? "month" : binding.plan.interval === "yearly" ? "year" : null;
    if (!planInterval || event.offerInterval !== planInterval || event.offerPlanCode !== binding.plan.planCode) return "ignored";
    if (event.type === "payment_confirmed" && (!event.amount ||
      event.amount.currency !== "BRL" || event.amount.amountMinor !== binding.invoice.amountMinor)) return "ignored";

    const proof=await this.provider.confirmFinancialEvent(event,sourceEvent,this.readTransport);
    if(!proof)return "ignored";
    event=proof.event;
    const verifiedFingerprint=createHash("sha256").update(fingerprint+":"+proof.evidence).digest("hex");
    const outcome = await db.transaction(async (tx) => {
      // Anchor is the FIRST, pre-authorized checkout invoice ID from Cakto's sck.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${event.subscriptionRef}, 0))`);
      const [subscription] = await tx.select().from(billingSubscriptions).where(and(
        eq(billingSubscriptions.tenantId, this.tenantId),
        eq(billingSubscriptions.productId, this.productId),
        eq(billingSubscriptions.id, binding.subscription.id),
      )).for("update").limit(1);
      if (!subscription || subscription.customerId !== binding.invoice.customerId)
        throw new Error("cakto.subscription_scope_changed");
      const [anchor] = await tx.select().from(billingInvoices).where(and(
        eq(billingInvoices.tenantId, this.tenantId),
        eq(billingInvoices.id, binding.invoice.id),
        eq(billingInvoices.subscriptionId, subscription.id),
      )).for("update").limit(1);
      if (!anchor || anchor.gatewayAccountId !== binding.gateway.id)
        throw new Error("cakto.anchor_invoice_changed");

      const isPayment = event.type === "payment_confirmed";
      const isRefund = event.type === "payment_refunded";
      const isLate = event.type === "payment_overdue";
      const isCancel = event.type === "subscription_cancelled";
      // A processed receipt is a replay only for the exact immutable binding.
      // A reused provider ID from another invoice must not disappear as duplicate.
      const eventId = "cakto:" + event.type + ":" + paymentRef;
      const existingReceipt = async () => {
        const [existing] = await tx.select().from(billingGatewayEvents).where(and(
          eq(billingGatewayEvents.tenantId,this.tenantId),
          eq(billingGatewayEvents.gatewayAccountId,binding.gateway.id),
          eq(billingGatewayEvents.externalEventId,eventId),
        )).limit(1);
        if (!existing) return false;
        if (existing.status!=="processed"||existing.eventType!==event.type||
            existing.externalPaymentId!==paymentRef||existing.externalReference!==event.subscriptionRef)
          throw new Error("cakto.readback_binding_invalid");
        return true;
      };
      if (await existingReceipt()) return "duplicate" as const;
      if(isPayment){
        const priorReversal=await tx.select({id:billingGatewayEvents.id}).from(billingGatewayEvents).where(and(
          eq(billingGatewayEvents.tenantId,this.tenantId),eq(billingGatewayEvents.gatewayAccountId,binding.gateway.id),
          eq(billingGatewayEvents.externalEventId,"cakto:payment_refunded:"+paymentRef),
          eq(billingGatewayEvents.externalReference,event.subscriptionRef))).limit(1);
        if(priorReversal.length)return "ignored" as const;
      }
      if (isPayment && (subscription.status === "cancelled" || proof.requiresFinancialReview)) {
        // Commit the existing superseded-plan review marker if applicable. Do not
        // write a processed settlement receipt or create paid coverage. The
        // durable inbox will retain the independently verified paid observation.
        if (subscription.providerCancelStatus)
          await tx.update(billingSubscriptions).set({ providerCancelStatus: "review",
            providerCancelError: "cakto.charged_after_upgrade" })
            .where(and(eq(billingSubscriptions.tenantId,this.tenantId),
              eq(billingSubscriptions.productId,this.productId),eq(billingSubscriptions.id,subscription.id)));
        return "paid_cancelled_review" as const;
      }
      if (isPayment && sourceEvent === "purchase_approved" && !(anchor.status === "pending" && subscription.status === "pending"))
        throw new Error("cakto.readback_payment_conflict");
      if (isPayment && (sourceEvent === "subscription_renewed" || sourceEvent === "subscription_late_recovered")) {
        // A reversed initial invoice remains historical proof of an actual first cycle,
        // but a refund-before-payment must never manufacture that proof.
        const [initialPayment] = await tx.select({ id: billingProviderPayments.id })
          .from(billingProviderPayments).where(and(
            eq(billingProviderPayments.tenantId, this.tenantId),
            eq(billingProviderPayments.gatewayAccountId, binding.gateway.id),
            eq(billingProviderPayments.invoiceId, anchor.id),
            inArray(billingProviderPayments.status, ["received", "refunded"]),
          )).limit(1);
        if (!["paid", "refunded"].includes(anchor.status) || !anchor.periodEnd ||
            !initialPayment || !["active", "past_due"].includes(subscription.status))
          throw new Error("cakto.renewal_without_confirmed_initial_cycle");
      }

      // The gateway event is immutable and scoped to FM-owned account, no raw payload or PII.
      const [receipt] = await tx.insert(billingGatewayEvents).values({
        tenantId: this.tenantId, gatewayAccountId: binding.gateway.id,
        externalEventId: eventId,
        status: "processed", eventType: event.type, externalPaymentId: paymentRef,
        externalReference: event.subscriptionRef,
        payloadFingerprint: verifiedFingerprint,
        processedAt: new Date(),
      }).onConflictDoNothing().returning({ id: billingGatewayEvents.id });
      if (!receipt) {
        if (await existingReceipt()) return "duplicate" as const;
        throw new Error("cakto.readback_payment_conflict");
      }

      if (isPayment) {
        let base = subscription.paidThrough && subscription.paidThrough > event.occurredAt
          ? subscription.paidThrough : event.occurredAt;
        // Upgrade at renewal: the higher plan's first paid cycle starts when the
        // replaced plan's paid period ends, so the gym never pays twice for a day.
        let superseded: typeof subscription | undefined;
        if (sourceEvent === "purchase_approved" && subscription.supersedesSubscriptionId) {
          [superseded] = await tx.select().from(billingSubscriptions).where(and(
            eq(billingSubscriptions.tenantId, this.tenantId),
            eq(billingSubscriptions.productId, this.productId),
            eq(billingSubscriptions.customerId, subscription.customerId),
            eq(billingSubscriptions.id, subscription.supersedesSubscriptionId),
          )).for("update").limit(1);
          if (!superseded || superseded.status !== "active" || !superseded.paidThrough ||
              event.occurredAt < anchor.createdAt)
            throw new Error("cakto.readback_upgrade_authority_changed");
          // Checkout is not settlement authority. Revalidate the source and
          // exact paid period under lock, using the authenticated payment date.
          const [sourcePlan] = await tx.select().from(billingProductPlans).where(and(
            eq(billingProductPlans.tenantId,this.tenantId),eq(billingProductPlans.productId,this.productId),
            eq(billingProductPlans.planCode,superseded.planCode))).for("update").limit(1);
          const [targetPlan] = await tx.select().from(billingProductPlans).where(and(
            eq(billingProductPlans.tenantId,this.tenantId),eq(billingProductPlans.productId,this.productId),
            eq(billingProductPlans.planCode,subscription.planCode))).for("update").limit(1);
          if(!sourcePlan || !targetPlan || targetPlan.status!=="active" ||
             targetPlan.amountMinor!==anchor.amountMinor || targetPlan.interval!==binding.plan.interval ||
             !ironUpgradeAtRenewal({...sourcePlan,paidThrough:superseded.paidThrough},targetPlan,event.occurredAt).allowed)
            throw new Error("cakto.readback_upgrade_authority_changed");
          const paidSource = await tx.select({id:billingInvoices.id}).from(billingInvoices)
            .innerJoin(billingProviderPayments,and(eq(billingProviderPayments.tenantId,billingInvoices.tenantId),
              eq(billingProviderPayments.invoiceId,billingInvoices.id),
              eq(billingProviderPayments.gatewayAccountId,billingInvoices.gatewayAccountId)))
            .where(and(eq(billingInvoices.tenantId,this.tenantId),eq(billingInvoices.productId,this.productId),
              eq(billingInvoices.customerId,superseded.customerId),eq(billingInvoices.subscriptionId,superseded.id),
              eq(billingInvoices.status,"paid"),eq(billingInvoices.periodEnd,superseded.paidThrough),
              eq(billingProviderPayments.status,"received"))).limit(2);
          if(paidSource.length!==1) throw new Error("cakto.readback_upgrade_authority_changed");
          base=superseded.paidThrough;
        }
        const periodEnd = advanceIronPaidCycle(base, binding.plan.interval as "monthly" | "yearly");
        const invoiceId = sourceEvent === "purchase_approved" ? anchor.id :
          (await tx.insert(billingInvoices).values({
            tenantId: this.tenantId, productId: this.productId,
            customerId: anchor.customerId, subscriptionId: anchor.subscriptionId,
            gatewayAccountId: anchor.gatewayAccountId, currency: "BRL",
            amountMinor: anchor.amountMinor, status: "paid", periodEnd,
          }).returning({ id: billingInvoices.id }))[0].id;
        const [payment] = await tx.insert(billingProviderPayments).values({
          tenantId: this.tenantId, invoiceId,
          gatewayAccountId: binding.gateway.id, externalPaymentId: paymentRef,
          status: "received",
        }).onConflictDoNothing().returning({ id: billingProviderPayments.id });
        if (!payment) throw new Error("cakto.payment_identity_conflict");
        if (sourceEvent === "purchase_approved") {
          await tx.update(billingInvoices).set({ status: "paid", periodEnd })
            .where(and(eq(billingInvoices.tenantId, this.tenantId), eq(billingInvoices.id, invoiceId)));
        }
        await tx.update(billingSubscriptions).set({ status: "active", paidThrough: periodEnd })
          .where(and(eq(billingSubscriptions.tenantId, this.tenantId), eq(billingSubscriptions.id, subscription.id)));
        if (superseded && ["active", "past_due", "suspended"].includes(superseded.status)) {
          // No LICENSE_CANCEL: the license moves to the new plan through the
          // paid invoice below. Only the provider recurrence is stopped, by a worker.
          await tx.update(billingSubscriptions).set({ status: "cancelled", providerCancelStatus: "pending",
            providerCancelNextAt: new Date() })
            .where(and(eq(billingSubscriptions.tenantId, this.tenantId), eq(billingSubscriptions.id, superseded.id)));
        }
        await tx.insert(billingIronEntitlementOutbox).values({
          tenantId: this.tenantId, productId: this.productId, invoiceId,
          subscriptionId: subscription.id, eventType: "LICENSE_ACTIVATE",
          idempotencyKey: "cakto:paid:" + paymentRef, status: "pending",
        }).onConflictDoNothing();
        return "applied" as const;
      }

      if (isRefund) {
        // Must identify EXACT payment; refund of an older cycle cannot revoke a newer paid term.
        const [payment] = await tx.select().from(billingProviderPayments).where(and(
          eq(billingProviderPayments.tenantId, this.tenantId),
          eq(billingProviderPayments.gatewayAccountId, binding.gateway.id),
          eq(billingProviderPayments.externalPaymentId, paymentRef),
        )).for("update").limit(1);
        if(!payment){
          // Provider-confirmed refund before the original payment observation.
          // The immutable reversal receipt prevents a late PAID for this order.
          // Do not invent a received payment or a paid coverage cycle.
          if(anchor.status==="pending"&&subscription.status==="pending"){
            await tx.update(billingInvoices).set({status:"refunded"}).where(and(
              eq(billingInvoices.tenantId,this.tenantId),eq(billingInvoices.id,anchor.id)));
            await tx.update(billingSubscriptions).set({status:"cancelled"}).where(and(
              eq(billingSubscriptions.tenantId,this.tenantId),eq(billingSubscriptions.id,subscription.id)));
          }
          return "applied" as const;
        }
        if (payment.status !== "received") throw new Error("cakto.refund_payment_not_found");
        const [affected] = await tx.select().from(billingInvoices).where(and(
          eq(billingInvoices.tenantId, this.tenantId),
          eq(billingInvoices.id, payment.invoiceId),
          eq(billingInvoices.subscriptionId, subscription.id),
        )).for("update").limit(1);
        if (!affected || affected.status !== "paid") throw new Error("cakto.refund_invoice_mismatch");
        await tx.update(billingProviderPayments).set({ status: "refunded" }).where(eq(billingProviderPayments.id, payment.id));
        await tx.update(billingInvoices).set({ status: "refunded" })
          .where(and(eq(billingInvoices.tenantId, this.tenantId), eq(billingInvoices.id, affected.id)));
        if (affected.periodEnd && subscription.paidThrough &&
            affected.periodEnd.getTime() === subscription.paidThrough.getTime()) {
          // Paid-through represents surviving paid coverage, not a reversed term.
          const [remaining] = await tx.select({ periodEnd: billingInvoices.periodEnd })
            .from(billingInvoices).where(and(
              eq(billingInvoices.tenantId, this.tenantId),
              eq(billingInvoices.productId, this.productId),
              eq(billingInvoices.subscriptionId, subscription.id),
              eq(billingInvoices.status, "paid"),
              isNotNull(billingInvoices.periodEnd),
            )).orderBy(desc(billingInvoices.periodEnd), desc(billingInvoices.id)).limit(1);
          const paidThrough = remaining?.periodEnd ?? null;
          const cancelled = subscription.status === "cancelled";
          await tx.update(billingSubscriptions).set({
            paidThrough, status: cancelled ? "cancelled" : "past_due",
          }).where(and(eq(billingSubscriptions.tenantId, this.tenantId), eq(billingSubscriptions.id, subscription.id)));
          if (cancelled) {
            // Do not resurrect a cancelled/superseded subscription or emit a new
            // suspension for its old plan. Shorten an existing cancellation's
            // deferred delivery to the surviving paid term, if one exists.
            await tx.update(billingIronEntitlementOutbox).set({
              availableAt: new Date(Math.max(Date.now(), paidThrough?.getTime() ?? Date.now())),
            }).where(and(
              eq(billingIronEntitlementOutbox.tenantId, this.tenantId),
              eq(billingIronEntitlementOutbox.productId, this.productId),
              eq(billingIronEntitlementOutbox.subscriptionId, subscription.id),
              eq(billingIronEntitlementOutbox.eventType, "LICENSE_CANCEL"),
              inArray(billingIronEntitlementOutbox.status, ["pending", "retry"]),
            ));
          } else {
            await tx.insert(billingIronEntitlementOutbox).values({
              tenantId: this.tenantId, productId: this.productId,
              invoiceId: affected.id, subscriptionId: subscription.id,
              eventType: "LICENSE_SUSPEND", idempotencyKey: "cakto:refund:" + paymentRef,
            }).onConflictDoNothing();
          }
        }
        return "applied" as const;
      }

      // A cancellation after a reversal must still reach the license boundary.
      // Prefer the surviving paid term; a fully reversed subscription can use
      // its latest confirmed historical invoice for cancellation only.
      const [latestPaid] = await tx.select().from(billingInvoices).where(and(
        eq(billingInvoices.tenantId, this.tenantId),
        eq(billingInvoices.productId, this.productId),
        eq(billingInvoices.subscriptionId, subscription.id),
        eq(billingInvoices.status, "paid"),
        isNotNull(billingInvoices.periodEnd),
      )).orderBy(desc(billingInvoices.periodEnd), desc(billingInvoices.id)).limit(1);
      if (isLate && !latestPaid) return "ignored" as const;
      if (isLate && latestPaid && ["active", "past_due"].includes(subscription.status)) {
        await tx.update(billingSubscriptions).set({ status: "past_due" })
          .where(and(eq(billingSubscriptions.tenantId, this.tenantId), eq(billingSubscriptions.id, subscription.id)));
        const graceDays = this.env.FMCC_IRON_GRACE_DAYS === undefined ? 3 : Number(this.env.FMCC_IRON_GRACE_DAYS);
        if (!Number.isInteger(graceDays) || graceDays < 0 || graceDays > 30) throw new Error("cakto.grace_config_invalid");
        const limit = subscription.paidThrough?.getTime() ?? Date.now();
        await tx.insert(billingIronEntitlementOutbox).values({
          tenantId: this.tenantId, productId: this.productId,
          invoiceId: latestPaid.id, subscriptionId: subscription.id,
          eventType: "LICENSE_SUSPEND",
          idempotencyKey: "cakto:overdue:" + paymentRef,
          availableAt: new Date(Math.max(Date.now(), limit + graceDays * 86_400_000)),
        }).onConflictDoNothing();
        return "applied" as const;
      }
      if (isCancel && ["active", "past_due"].includes(subscription.status)) {
        const cancellationInvoice = latestPaid ?? (await tx.select().from(billingInvoices).where(and(
          eq(billingInvoices.tenantId, this.tenantId),
          eq(billingInvoices.productId, this.productId),
          eq(billingInvoices.subscriptionId, subscription.id),
          eq(billingInvoices.status, "refunded"),
          isNotNull(billingInvoices.periodEnd),
        )).orderBy(desc(billingInvoices.periodEnd), desc(billingInvoices.id)).limit(1))[0];
        if (!cancellationInvoice) return "ignored" as const;
        await tx.update(billingSubscriptions).set({ status: "cancelled" })
          .where(and(eq(billingSubscriptions.tenantId, this.tenantId), eq(billingSubscriptions.id, subscription.id)));
        await tx.insert(billingIronEntitlementOutbox).values({
          tenantId: this.tenantId, productId: this.productId,
          invoiceId: cancellationInvoice.id, subscriptionId: subscription.id,
          eventType: "LICENSE_CANCEL",
          idempotencyKey: "cakto:cancel:" + paymentRef,
          availableAt: new Date(Math.max(Date.now(), subscription.paidThrough?.getTime() ?? Date.now())),
        }).onConflictDoNothing();
        return "applied" as const;
      }
      return "ignored" as const;
    });
    if (outcome === "paid_cancelled_review") throw new Error("cakto.readback_paid_cancelled_review");
    return outcome;
  }
}
