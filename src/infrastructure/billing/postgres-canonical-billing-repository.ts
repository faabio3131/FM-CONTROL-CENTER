import { and, desc, eq } from "drizzle-orm";
import { db } from "@/infrastructure/db/client";
import {
  billingAuditEvents, billingCustomerBindings, billingGatewayAccounts, billingInvoices,
  billingProviderPayments, billingSubscriptions, billingVendeLicenseOutbox,
} from "@/infrastructure/db/billing-schema";
import { assistantPlanRevisions } from "@/infrastructure/db/assistant-plan-schema";
import { productDefinitions } from "@/infrastructure/db/platform-schema";
import type { BillingAttribution } from "@/domain/billing/payment-attribution";
import type { CanonicalBillingRepository } from "@/application/billing/canonical-billing-service";

/** Tenant-scoped PostgreSQL implementation of the FM Command canonical billing port. */
export class PostgresCanonicalBillingRepository implements CanonicalBillingRepository {
  async findInvoice(tenantId: string, invoiceId: string): Promise<BillingAttribution | null> {
    const rows = await db.select({
      invoice: billingInvoices,
      subscription: billingSubscriptions,
      gateway: billingGatewayAccounts,
    }).from(billingInvoices)
      .innerJoin(billingSubscriptions, and(eq(billingInvoices.tenantId, billingSubscriptions.tenantId),eq(billingInvoices.subscriptionId,billingSubscriptions.id),eq(billingInvoices.productId,billingSubscriptions.productId),eq(billingInvoices.customerId,billingSubscriptions.customerId)))
      .innerJoin(billingGatewayAccounts, and(eq(billingInvoices.tenantId,billingGatewayAccounts.tenantId),eq(billingInvoices.gatewayAccountId,billingGatewayAccounts.id)))
      .where(and(eq(billingInvoices.tenantId,tenantId),eq(billingInvoices.id,invoiceId)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return {
      tenantId: row.invoice.tenantId, invoiceId:row.invoice.id,
      productId:row.invoice.productId, customerId:row.invoice.customerId,
      subscriptionId:row.invoice.subscriptionId, gatewayAccountId:row.invoice.gatewayAccountId,
      environment:row.gateway.environment as "sandbox"|"production",
      amountMinor:row.invoice.amountMinor,currency:row.invoice.currency as "BRL",
    };
  }
  async reserveInvoiceForCharge(tenantId:string,invoiceId:string):Promise<boolean> {
    const rows = await db.update(billingInvoices).set({status:"creating"}).where(and(eq(billingInvoices.tenantId,tenantId),eq(billingInvoices.id,invoiceId),eq(billingInvoices.status,"pending"))).returning({id:billingInvoices.id});
    return rows.length === 1;
  }
  async findPayment(tenantId:string,gatewayAccountId:string,externalPaymentId:string) {
    const rows=await db.select({invoiceId:billingProviderPayments.invoiceId,status:billingProviderPayments.status}).from(billingProviderPayments)
      .where(and(eq(billingProviderPayments.tenantId,tenantId),eq(billingProviderPayments.gatewayAccountId,gatewayAccountId),eq(billingProviderPayments.externalPaymentId,externalPaymentId))).limit(1);
    return rows[0]??null;
  }
  async findInvoicePayment(tenantId:string,invoiceId:string) {
    const rows=await db.select({externalPaymentId:billingProviderPayments.externalPaymentId}).from(billingProviderPayments)
      .where(and(eq(billingProviderPayments.tenantId,tenantId),eq(billingProviderPayments.invoiceId,invoiceId))).limit(1);
    return rows[0]??null;
  }
  async recoverPayment(input:{binding:BillingAttribution;externalPaymentId:string;status:string}):Promise<void> {
    const b=input.binding;
    await db.transaction(async tx => {
      const rows=await tx.select({id:billingInvoices.id}).from(billingInvoices)
        .where(and(eq(billingInvoices.tenantId,b.tenantId),eq(billingInvoices.id,b.invoiceId),
          eq(billingInvoices.productId,b.productId),eq(billingInvoices.customerId,b.customerId),
          eq(billingInvoices.subscriptionId,b.subscriptionId),eq(billingInvoices.gatewayAccountId,b.gatewayAccountId),
          eq(billingInvoices.status,"creating"))).for("update").limit(1);
      if (!rows.length) throw new Error("billing.recovery_state_invalid");
      await tx.insert(billingProviderPayments).values({
        tenantId:b.tenantId,invoiceId:b.invoiceId,gatewayAccountId:b.gatewayAccountId,
        externalPaymentId:input.externalPaymentId,status:input.status,
      });
    });
  }
  async recordPayment(input:{binding:BillingAttribution;externalPaymentId:string;status:string}):Promise<void> {
    const b=input.binding;
    await db.transaction(async tx => {
      const invoices=await tx.select({id:billingInvoices.id,gatewayAccountId:billingInvoices.gatewayAccountId}).from(billingInvoices)
        .where(and(eq(billingInvoices.tenantId,b.tenantId),eq(billingInvoices.id,b.invoiceId),eq(billingInvoices.productId,b.productId),eq(billingInvoices.customerId,b.customerId),eq(billingInvoices.subscriptionId,b.subscriptionId),eq(billingInvoices.gatewayAccountId,b.gatewayAccountId))).limit(1);
      if (!invoices.length) throw new Error("billing.payment_binding_mismatch");
      await tx.insert(billingProviderPayments).values({
        tenantId:b.tenantId,invoiceId:b.invoiceId,gatewayAccountId:b.gatewayAccountId,
        externalPaymentId:input.externalPaymentId,status:input.status,
      });
    });
  }
  async markInvoicePaid(tenantId:string,invoiceId:string,externalPaymentId:string):Promise<void> {
    await db.transaction(async tx => {
      const [invoice]=await tx.select().from(billingInvoices)
        .where(and(eq(billingInvoices.tenantId,tenantId),eq(billingInvoices.id,invoiceId))).for("update").limit(1);
      if (!invoice) throw new Error("billing.invoice_not_found");
      if (!["pending","creating","paid"].includes(invoice.status))
        throw new Error("billing.invoice_settlement_state_invalid");
      const [payment]=await tx.select().from(billingProviderPayments)
        .where(and(eq(billingProviderPayments.tenantId,tenantId),eq(billingProviderPayments.gatewayAccountId,invoice.gatewayAccountId),
          eq(billingProviderPayments.invoiceId,invoiceId),eq(billingProviderPayments.externalPaymentId,externalPaymentId))).for("update").limit(1);
      if (!payment) throw new Error("billing.payment_binding_mismatch");
      if (!["pending","overdue","awaiting_risk_analysis","received","confirmed"].includes(payment.status.toLowerCase()))
        throw new Error("billing.payment_settlement_state_invalid");
      if (invoice.status==="paid"&&payment.status!=="received")
        throw new Error("billing.payment_settlement_state_invalid");
      await tx.update(billingProviderPayments).set({status:"received"}).where(and(
        eq(billingProviderPayments.tenantId,tenantId),eq(billingProviderPayments.id,payment.id),
        eq(billingProviderPayments.invoiceId,invoiceId),eq(billingProviderPayments.status,payment.status)));
      await tx.update(billingInvoices).set({status:"paid"}).where(and(
        eq(billingInvoices.tenantId,tenantId),eq(billingInvoices.id,invoiceId),eq(billingInvoices.status,invoice.status)));
      // The payment settlement and Vende license outbox are one atomic DB
      // transaction. No provider callback/body may select a recipient or plan.
      const [issued] = await tx.select({
        slug: productDefinitions.slug,
        productId: billingInvoices.productId,
        subscriptionId: billingInvoices.subscriptionId,
        customerId: billingInvoices.customerId,
      }).from(billingInvoices).innerJoin(productDefinitions,and(
        eq(productDefinitions.tenantId,billingInvoices.tenantId),
        eq(productDefinitions.id,billingInvoices.productId),
      )).where(and(eq(billingInvoices.tenantId,tenantId),
        eq(billingInvoices.id,invoiceId))).limit(1);
      if (issued?.slug === "vendeatendeia") {
        // On replay the committed intent is the authority, not a newly
        // published revision. No additional event or license is generated.
        const [frozen] = await tx.select().from(billingVendeLicenseOutbox).where(and(
          eq(billingVendeLicenseOutbox.tenantId,tenantId),eq(billingVendeLicenseOutbox.invoiceId,invoiceId),
        )).for("update").limit(1);
        if (frozen) {
          if (invoice.status!=="paid"||payment.status!=="received"||
              frozen.productId!==issued.productId||frozen.subscriptionId!==issued.subscriptionId)
            throw new Error("billing.vende_license_replay_conflict");
          return;
        }
        const [recipient] = await tx.select({
          externalTenantId: billingCustomerBindings.externalTenantId,
          planCode: billingSubscriptions.planCode,
        }).from(billingSubscriptions).innerJoin(billingCustomerBindings,and(
          eq(billingCustomerBindings.tenantId,billingSubscriptions.tenantId),
          eq(billingCustomerBindings.productId,billingSubscriptions.productId),
          eq(billingCustomerBindings.customerId,billingSubscriptions.customerId),
        )).where(and(
          eq(billingSubscriptions.tenantId,tenantId),
          eq(billingSubscriptions.id,issued.subscriptionId),
          eq(billingSubscriptions.productId,issued.productId),
          eq(billingSubscriptions.customerId,issued.customerId),
        )).limit(1);
        const [revision] = recipient ? await tx.select().from(assistantPlanRevisions)
          .where(and(
            eq(assistantPlanRevisions.tenantId,tenantId),
            eq(assistantPlanRevisions.productId,issued.productId),
            eq(assistantPlanRevisions.planCode,recipient.planCode),
            eq(assistantPlanRevisions.status,"published"),
          )).orderBy(desc(assistantPlanRevisions.revision)).limit(1) : [];
        if (!recipient || !revision?.publishedAt ||
            !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(recipient.externalTenantId)) {
          // Verified payment remains retrievable from the gateway record;
          // do not invent a tenant license without the FM-published plan.
          throw new Error("billing.vende_license_mapping_unavailable");
        }
        const [enqueued] = await tx.insert(billingVendeLicenseOutbox).values({
          tenantId,productId:issued.productId,invoiceId,
          subscriptionId:issued.subscriptionId,
          externalTenantId:recipient.externalTenantId,
          planCode:revision.planCode,planRevision:revision.revision,
          actorId:revision.actorId,approvedAt:revision.publishedAt,
          state:"pending",
        }).onConflictDoNothing().returning({id:billingVendeLicenseOutbox.id});
        if (enqueued) {
          await tx.insert(billingAuditEvents).values({
            tenantId,actorId:"system-billing",
            action:"vende.license.outbox.enqueued",
            subjectId:issued.productId,correlationId:invoiceId,
          });
        } else {
          const [original] = await tx.select().from(billingVendeLicenseOutbox).where(and(
            eq(billingVendeLicenseOutbox.tenantId,tenantId),
            eq(billingVendeLicenseOutbox.invoiceId,invoiceId),
          )).limit(1);
          if (!original || original.productId!==issued.productId || original.subscriptionId!==issued.subscriptionId ||
              original.externalTenantId!==recipient.externalTenantId ||
              original.planCode!==revision.planCode ||
              original.planRevision!==revision.revision) {
            throw new Error("billing.vende_license_replay_conflict");
          }
        }
      }
    });
  }
}
