import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { TenantContext } from "@/domain/security/tenant-context";
import type { AtendeLicenseSourceService, AtendeLicenseConfigurationPort } from "@/application/billing/atende-license-source-service";
import { ATENDE_LICENSE_CATALOG_SHA256, ATENDE_LICENSE_CATALOG_VERSION, nativeAtendeCatalog } from "@/domain/billing/atende-license-catalog";

/** Synthetic billing ledger only. Production here names the provider account
 * environment; tests inject a fake authenticated GET and never contact a PSP. */
export async function seedAtendeLicenseSource(pool: Pool, options: {
  tenantId?: string; at?: Date; gatewayEnvironment?: "sandbox" | "production";
} = {}) {
  const tenantId = options.tenantId ?? "c04-source-" + randomUUID(), at = options.at ?? new Date();
  const productId = randomUUID(), sourceId = randomUUID(), customerId = randomUUID(), customerBindingId = randomUUID(),
    planId = randomUUID(), gatewayId = randomUUID(), subscriptionId = randomUUID(), invoiceId = randomUUID(), paymentId = randomUUID();
  const localTenantId = "synthetic-" + randomUUID(), providerCustomerRef = "cus_" + randomUUID().replaceAll("-", ""),
    externalPaymentRef = "pay_" + randomUUID().replaceAll("-", "");
  const periodStart = new Date(at.getTime() - 86_400_000).toISOString(), periodEnd = new Date(at.getTime() + 30 * 86_400_000).toISOString();
  await pool.query("INSERT INTO fmcc_product_definition(id,tenant_id,slug,name) VALUES($1,$2,'atendevendeia','Synthetic native Atende')", [productId, tenantId]);
  await pool.query(`INSERT INTO fmcc_source_definition(id,tenant_id,product_id,name,source_type,authoritative_domain,status,sync_mode,secret_ref,mapping_version)
    VALUES($1,$2,$3,'Synthetic Atende commercial','atendevendeia-commercial-v1','commercial','configured','pull','env:FMCC_ATENDEVENDEIA_COMMERCIAL_READ_TOKEN','atendevendeia-commercial-v1')`, [sourceId, tenantId, productId]);
  await pool.query("INSERT INTO fmcc_billing_customer(id,tenant_id,external_customer_id) VALUES($1,$2,$3)", [customerId, tenantId, providerCustomerRef]);
  await pool.query("INSERT INTO fmcc_billing_customer_binding(id,tenant_id,product_id,customer_id,external_tenant_id) VALUES($1,$2,$3,$4,$5)", [customerBindingId, tenantId, productId, customerId, localTenantId]);
  await pool.query("INSERT INTO fmcc_billing_product_plan(id,tenant_id,product_id,plan_code,name,interval,amount_minor,status) VALUES($1,$2,$3,'NATIVE_BASIC_MONTHLY','Synthetic offer','monthly',1000,'active')", [planId, tenantId, productId]);
  await pool.query("INSERT INTO fmcc_billing_gateway_account(id,tenant_id,provider,environment,label,secret_ref,status) VALUES($1,$2,'asaas',$3,'Synthetic C04','env:FMCC_ASAAS_SYNTHETIC_C04_SECRET','enabled')", [gatewayId, tenantId, options.gatewayEnvironment ?? "production"]);
  await pool.query("INSERT INTO fmcc_billing_subscription(id,tenant_id,product_id,customer_id,plan_code,status,paid_through) VALUES($1,$2,$3,$4,'NATIVE_BASIC_MONTHLY','active',$5)", [subscriptionId, tenantId, productId, customerId, periodEnd]);
  await pool.query("INSERT INTO fmcc_billing_invoice(id,tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor,status,period_end) VALUES($1,$2,$3,$4,$5,$6,1000,'paid',$7)", [invoiceId, tenantId, productId, customerId, subscriptionId, gatewayId, periodEnd]);
  await pool.query("INSERT INTO fmcc_billing_provider_payment(id,tenant_id,invoice_id,gateway_account_id,external_payment_id,status) VALUES($1,$2,$3,$4,$5,'received')", [paymentId, tenantId, invoiceId, gatewayId, externalPaymentRef]);
  return { tenantId, productId, sourceId, customerId, customerBindingId, planId, gatewayId, subscriptionId,
    invoiceId, paymentId, localTenantId, providerCustomerRef, externalPaymentRef, periodStart, periodEnd, at };
}
export type AtendeLicenseSourceFixture = Awaited<ReturnType<typeof seedAtendeLicenseSource>>;
export function atendeFixtureContext(fixture: AtendeLicenseSourceFixture): TenantContext {
  return { tenantId: fixture.tenantId, userId: "synthetic-c04-operator", role: "owner", correlationId: "synthetic-c04-" + fixture.invoiceId };
}
export function atendeFixtureConfiguration(): AtendeLicenseConfigurationPort {
  return { resolveWriteTarget: async () => ({ origin: "https://synthetic-atende.invalid", keyId: "synthetic-c04-key",
    secretRef: "file:fmcc-atendevendeia-license-write-binding", configurationVersion: "a".repeat(64) }),
  verifyPublishedCatalog: async input => nativeAtendeCatalog(input.planCode, input.catalogVersion, input.catalogSha256) };
}
export async function registerAtendeLicenseSourceFixture(service: AtendeLicenseSourceService, fixture: AtendeLicenseSourceFixture) {
  const context = atendeFixtureContext(fixture), proof = { userId: context.userId, verifiedAt: fixture.at };
  const bindingInput = { productId: fixture.productId, sourceId: fixture.sourceId, subscriptionId: fixture.subscriptionId, generation: 1, sourceRef: "synthetic:write-scope:approved" };
  const mappingInput = { productId: fixture.productId, sourceId: fixture.sourceId, commercialPlanCode: "NATIVE_BASIC_MONTHLY", mappingRevision: 1,
    offerRevision: 1, planCode: "BASIC" as const, catalogVersion: ATENDE_LICENSE_CATALOG_VERSION,
    catalogSha256: ATENDE_LICENSE_CATALOG_SHA256, sourceRef: "synthetic:offer-version:approved" };
  const binding = await service.registerWriteBinding(context, proof, bindingInput), mapping = await service.registerPlanMapping(context, proof, mappingInput);
  const contractInput = { productId: fixture.productId, invoiceId: fixture.invoiceId, writeBindingId: binding.writeBindingId,
    mappingId: mapping.mappingId, periodStart: fixture.periodStart, periodEnd: fixture.periodEnd, sourceRef: "synthetic:contract-period:approved" };
  const contract = await service.registerContract(context, proof, contractInput);
  return { context, proof, bindingInput, mappingInput, contractInput, ...binding, ...mapping, ...contract,
    selector: { productId: fixture.productId, contractId: contract.contractId } };
}
export async function clearAtendeLicenseSourceFixture(pool: Pool, tenantId: string) {
  for (const table of ["fmcc_atende_license_outbox", "fmcc_atende_license_payment_evidence", "fmcc_atende_license_contract",
    "fmcc_atende_license_plan_mapping", "fmcc_atende_license_write_binding", "fmcc_billing_audit_event", "fmcc_billing_provider_payment",
    "fmcc_billing_invoice", "fmcc_billing_subscription", "fmcc_billing_product_plan", "fmcc_billing_customer_binding",
    "fmcc_billing_gateway_account", "fmcc_billing_customer", "fmcc_source_definition", "fmcc_product_definition"]) {
    await pool.query(`DELETE FROM ${table} WHERE tenant_id=$1`, [tenantId]);
  }
}
