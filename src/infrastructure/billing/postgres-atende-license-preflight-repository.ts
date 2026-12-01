import { and, desc, eq } from "drizzle-orm";
import type {
  AtendeLicensePreflightInput, AtendeLicensePreflightRepository, AtendeLicensePreflightSnapshot,
} from "@/application/billing/atende-license-preflight-service";
import { db } from "@/infrastructure/db/client";
import {
  billingCustomerBindings, billingCustomers, billingGatewayAccounts, billingInvoices,
  billingProductPlans, billingProviderPayments, billingSubscriptions,
} from "@/infrastructure/db/billing-schema";
import { productDefinitions } from "@/infrastructure/db/platform-schema";

/** Exact, bounded canonical chain. PostgreSQL itself forbids writes in these
 * transactions; repeatable-read avoids combining relations from different
 * moments during concurrent rebinding. No PSP or SaaS network is contacted. */
export class PostgresAtendeLicensePreflightRepository implements AtendeLicensePreflightRepository {
  constructor(private readonly database: typeof db = db) {}

  async read(tenantId: string, input: AtendeLicensePreflightInput): Promise<AtendeLicensePreflightSnapshot> {
    if (!tenantId.trim()) throw new Error("billing.atende_preflight_denied");
    return this.database.transaction(async tx => {
      const [product] = await tx.select({ id: productDefinitions.id, tenantId: productDefinitions.tenantId,
        slug: productDefinitions.slug, status: productDefinitions.status }).from(productDefinitions).where(and(
        eq(productDefinitions.tenantId, tenantId), eq(productDefinitions.id, input.productId),
      )).limit(1);
      const empty: AtendeLicensePreflightSnapshot = { product: product ?? null, subscription: null, customer: null,
        bindings: [], plan: null, invoice: null, gateway: null, payment: null };
      if (!product || product.slug !== "atendevendeia") return empty;
      const [subscription] = await tx.select({ id: billingSubscriptions.id, tenantId: billingSubscriptions.tenantId,
        productId: billingSubscriptions.productId, customerId: billingSubscriptions.customerId,
        planCode: billingSubscriptions.planCode, status: billingSubscriptions.status,
      }).from(billingSubscriptions).where(and(eq(billingSubscriptions.tenantId, tenantId),
        eq(billingSubscriptions.productId, input.productId), eq(billingSubscriptions.id, input.subscriptionId))).limit(1);
      if (!subscription) return empty;
      const [customer] = await tx.select({ id: billingCustomers.id, tenantId: billingCustomers.tenantId })
        .from(billingCustomers).where(and(eq(billingCustomers.tenantId, tenantId), eq(billingCustomers.id, subscription.customerId))).limit(1);
      const bindings = await tx.select({ id: billingCustomerBindings.id, tenantId: billingCustomerBindings.tenantId,
        productId: billingCustomerBindings.productId, customerId: billingCustomerBindings.customerId,
        externalTenantId: billingCustomerBindings.externalTenantId,
      }).from(billingCustomerBindings).where(and(eq(billingCustomerBindings.tenantId, tenantId),
        eq(billingCustomerBindings.productId, input.productId), eq(billingCustomerBindings.customerId, subscription.customerId))).limit(2);
      const [plan] = await tx.select({ id: billingProductPlans.id, tenantId: billingProductPlans.tenantId,
        productId: billingProductPlans.productId, planCode: billingProductPlans.planCode, status: billingProductPlans.status,
      }).from(billingProductPlans).where(and(eq(billingProductPlans.tenantId, tenantId),
        eq(billingProductPlans.productId, input.productId), eq(billingProductPlans.planCode, subscription.planCode))).limit(1);
      const [invoice] = await tx.select({ id: billingInvoices.id, tenantId: billingInvoices.tenantId,
        productId: billingInvoices.productId, customerId: billingInvoices.customerId, subscriptionId: billingInvoices.subscriptionId,
        gatewayAccountId: billingInvoices.gatewayAccountId, status: billingInvoices.status,
        amountMinor: billingInvoices.amountMinor, currency: billingInvoices.currency,
      }).from(billingInvoices).where(and(eq(billingInvoices.tenantId, tenantId), eq(billingInvoices.id, input.invoiceId),
        eq(billingInvoices.productId, input.productId), eq(billingInvoices.subscriptionId, subscription.id),
        eq(billingInvoices.customerId, subscription.customerId))).limit(1);
      if (!invoice) return { ...empty, subscription, customer: customer ?? null, bindings, plan: plan ?? null };
      const [gateway] = await tx.select({ id: billingGatewayAccounts.id, tenantId: billingGatewayAccounts.tenantId,
        provider: billingGatewayAccounts.provider, environment: billingGatewayAccounts.environment, status: billingGatewayAccounts.status,
      }).from(billingGatewayAccounts).where(and(eq(billingGatewayAccounts.tenantId, tenantId),
        eq(billingGatewayAccounts.id, invoice.gatewayAccountId))).limit(1);
      const [payment] = await tx.select({ id: billingProviderPayments.id, tenantId: billingProviderPayments.tenantId,
        invoiceId: billingProviderPayments.invoiceId, gatewayAccountId: billingProviderPayments.gatewayAccountId,
        status: billingProviderPayments.status,
      }).from(billingProviderPayments).where(and(eq(billingProviderPayments.tenantId, tenantId),
        eq(billingProviderPayments.invoiceId, invoice.id), eq(billingProviderPayments.gatewayAccountId, invoice.gatewayAccountId))).limit(1);
      return { product, subscription, customer: customer ?? null, bindings, plan: plan ?? null,
        invoice, gateway: gateway ?? null, payment: payment ?? null };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  async listCandidates(tenantId: string, productId: string, limit: number) {
    if (!tenantId.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 51) {
      throw new Error("billing.atende_preflight_denied");
    }
    return this.database.transaction(async tx => {
      const [product] = await tx.select({ id: productDefinitions.id, tenantId: productDefinitions.tenantId,
        slug: productDefinitions.slug, status: productDefinitions.status }).from(productDefinitions).where(and(
        eq(productDefinitions.tenantId, tenantId), eq(productDefinitions.id, productId),
      )).limit(1);
      if (!product || product.slug !== "atendevendeia" || product.status !== "active") return { product: product ?? null, items: [] };
      const items = await tx.select({ subscriptionId: billingSubscriptions.id, invoiceId: billingInvoices.id,
        planCode: billingSubscriptions.planCode, invoiceStatus: billingInvoices.status,
        externalTenantId: billingCustomerBindings.externalTenantId,
      }).from(billingInvoices).innerJoin(billingSubscriptions, and(
        eq(billingSubscriptions.tenantId, billingInvoices.tenantId), eq(billingSubscriptions.id, billingInvoices.subscriptionId),
        eq(billingSubscriptions.productId, billingInvoices.productId), eq(billingSubscriptions.customerId, billingInvoices.customerId),
      )).innerJoin(billingCustomers, and(eq(billingCustomers.tenantId, billingInvoices.tenantId),
        eq(billingCustomers.id, billingInvoices.customerId),
      )).leftJoin(billingCustomerBindings, and(eq(billingCustomerBindings.tenantId, billingInvoices.tenantId),
        eq(billingCustomerBindings.productId, billingInvoices.productId), eq(billingCustomerBindings.customerId, billingInvoices.customerId),
      )).where(and(eq(billingInvoices.tenantId, tenantId), eq(billingInvoices.productId, productId)))
        .orderBy(desc(billingInvoices.createdAt), desc(billingInvoices.id)).limit(limit);
      return { product, items };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }
}
