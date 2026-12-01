import type { Pool } from 'pg';
import { pool as defaultPool } from '@/infrastructure/db/client';
import { isAtendeLicenseUuid } from '@/domain/billing/atende-license-contract';
import { AtendeLicenseConsoleDenied, AtendeLicenseConsoleInputError,
  type AtendeLicenseConsoleRepository, type AtendeLicenseConsoleSnapshot, type AtendeLicenseConsoleRawRow } from '@/application/billing/atende-license-console-service';

const nativeSource = `src.source_type='atendevendeia-commercial-v1' AND src.authoritative_domain='commercial'
  AND src.mapping_version='atendevendeia-commercial-v1'`;
const contractJoins = `FROM fmcc_atende_license_contract c
  JOIN fmcc_product_definition p ON p.tenant_id=c.tenant_id AND p.id=c.product_id AND p.slug='atendevendeia'
  JOIN fmcc_source_definition src ON src.tenant_id=c.tenant_id AND src.product_id=c.product_id AND src.id=c.source_id AND ${nativeSource}
  JOIN fmcc_billing_subscription s ON s.tenant_id=c.tenant_id AND s.product_id=c.product_id AND s.id=c.subscription_id AND s.customer_id=c.customer_id
  JOIN fmcc_billing_invoice i ON i.tenant_id=c.tenant_id AND i.product_id=c.product_id AND i.id=c.invoice_id AND i.subscription_id=c.subscription_id AND i.customer_id=c.customer_id
  JOIN fmcc_atende_license_write_binding wb ON wb.tenant_id=c.tenant_id AND wb.product_id=c.product_id AND wb.source_id=c.source_id
    AND wb.binding_id=c.write_binding_id AND wb.generation=c.binding_generation AND wb.subscription_id=c.subscription_id
    AND wb.customer_id=c.customer_id AND wb.customer_binding_id=c.customer_binding_id
  JOIN fmcc_atende_license_plan_mapping m ON m.tenant_id=c.tenant_id AND m.product_id=c.product_id AND m.source_id=c.source_id AND m.id=c.mapping_id`;
const outboxJoin = `JOIN fmcc_atende_license_outbox o ON o.tenant_id=c.tenant_id AND o.product_id=c.product_id AND o.source_id=c.source_id
  AND o.contract_id=c.id AND o.subscription_id=c.subscription_id AND o.invoice_id=c.invoice_id
  AND o.write_binding_id=c.write_binding_id AND o.binding_generation=c.binding_generation`;

/** SELECT-only consistent view. Queries use native-product/source and full
 * tenant joins; limits are applied in PostgreSQL, not after loading a ledger. */
export class PostgresAtendeLicenseConsoleRepository implements AtendeLicenseConsoleRepository {
  constructor(private readonly connectionPool: Pool = defaultPool) {}
  async read(tenantId: string, productId: string): Promise<AtendeLicenseConsoleSnapshot> {
    if (!process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID || tenantId !== process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID) throw new AtendeLicenseConsoleDenied();
    if (!isAtendeLicenseUuid(productId)) throw new AtendeLicenseConsoleInputError();
    const client = await this.connectionPool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout='5s'");
      const product = (await client.query<AtendeLicenseConsoleRawRow>(`SELECT id,tenant_id AS "tenantId",slug,status,transaction_timestamp() AS "asOf"
        FROM fmcc_product_definition WHERE tenant_id=$1 AND id=$2`, [tenantId, productId])).rows[0] ?? null;
      if (!product || product.slug !== 'atendevendeia') throw new AtendeLicenseConsoleDenied();
      const values = [tenantId, productId, 51];
      const query = async (sql: string) => (await client.query<AtendeLicenseConsoleRawRow>(sql, values)).rows;
      const sources = await query(`SELECT src.id,src.tenant_id AS "tenantId",src.product_id AS "productId",src.status
        FROM fmcc_source_definition src JOIN fmcc_product_definition p ON p.tenant_id=src.tenant_id AND p.id=src.product_id AND p.slug='atendevendeia'
        WHERE src.tenant_id=$1 AND src.product_id=$2 AND ${nativeSource} ORDER BY src.created_at DESC,src.id DESC LIMIT $3`);
      const subscriptions = await query(`SELECT s.id,s.tenant_id AS "tenantId",s.product_id AS "productId",s.plan_code AS "planCode",s.status,cb.external_tenant_id AS "localTenantId"
        FROM fmcc_billing_subscription s JOIN fmcc_product_definition p ON p.tenant_id=s.tenant_id AND p.id=s.product_id AND p.slug='atendevendeia'
        JOIN fmcc_billing_customer cu ON cu.tenant_id=s.tenant_id AND cu.id=s.customer_id
        LEFT JOIN fmcc_billing_customer_binding cb ON cb.tenant_id=s.tenant_id AND cb.product_id=s.product_id AND cb.customer_id=s.customer_id
        WHERE s.tenant_id=$1 AND s.product_id=$2 ORDER BY s.created_at DESC,s.id DESC LIMIT $3`);
      const invoices = await query(`SELECT i.id,i.tenant_id AS "tenantId",i.product_id AS "productId",i.subscription_id AS "subscriptionId",s.plan_code AS "planCode",
        i.status,i.amount_minor AS "amountMinor",i.currency,i.period_end AS "periodEnd"
        FROM fmcc_billing_invoice i JOIN fmcc_product_definition p ON p.tenant_id=i.tenant_id AND p.id=i.product_id AND p.slug='atendevendeia'
        JOIN fmcc_billing_subscription s ON s.tenant_id=i.tenant_id AND s.product_id=i.product_id AND s.id=i.subscription_id AND s.customer_id=i.customer_id
        WHERE i.tenant_id=$1 AND i.product_id=$2 ORDER BY i.created_at DESC,i.id DESC LIMIT $3`);
      const plans = await query(`SELECT pl.id,pl.tenant_id AS "tenantId",pl.product_id AS "productId",pl.plan_code AS "commercialPlanCode",pl.interval AS "billingInterval",
        pl.amount_minor AS "amountMinor",pl.currency,pl.status FROM fmcc_billing_product_plan pl
        JOIN fmcc_product_definition p ON p.tenant_id=pl.tenant_id AND p.id=pl.product_id AND p.slug='atendevendeia'
        WHERE pl.tenant_id=$1 AND pl.product_id=$2 ORDER BY pl.created_at DESC,pl.id DESC LIMIT $3`);
      const bindings = await query(`SELECT wb.binding_id AS id,wb.tenant_id AS "tenantId",wb.product_id AS "productId",wb.generation,
        wb.source_id AS "sourceId",wb.subscription_id AS "subscriptionId",wb.local_tenant_id AS "localTenantId",wb.status,wb.created_at AS "createdAt"
        FROM fmcc_atende_license_write_binding wb JOIN fmcc_product_definition p ON p.tenant_id=wb.tenant_id AND p.id=wb.product_id AND p.slug='atendevendeia'
        JOIN fmcc_source_definition src ON src.tenant_id=wb.tenant_id AND src.product_id=wb.product_id AND src.id=wb.source_id AND ${nativeSource}
        JOIN fmcc_billing_subscription s ON s.tenant_id=wb.tenant_id AND s.product_id=wb.product_id AND s.id=wb.subscription_id AND s.customer_id=wb.customer_id
        WHERE wb.tenant_id=$1 AND wb.product_id=$2 ORDER BY wb.created_at DESC,wb.id DESC LIMIT $3`);
      const mappings = await query(`SELECT m.id,m.tenant_id AS "tenantId",m.product_id AS "productId",m.source_id AS "sourceId",m.commercial_plan_code AS "commercialPlanCode",
        m.mapping_revision AS "mappingRevision",m.offer_revision AS "offerRevision",m.plan_code AS "planCode",m.catalog_version AS "catalogVersion",m.catalog_sha256 AS "catalogSha256",m.created_at AS "createdAt"
        FROM fmcc_atende_license_plan_mapping m JOIN fmcc_product_definition p ON p.tenant_id=m.tenant_id AND p.id=m.product_id AND p.slug='atendevendeia'
        JOIN fmcc_source_definition src ON src.tenant_id=m.tenant_id AND src.product_id=m.product_id AND src.id=m.source_id AND ${nativeSource}
        JOIN fmcc_billing_product_plan pl ON pl.tenant_id=m.tenant_id AND pl.product_id=m.product_id AND pl.id=m.commercial_plan_id
        WHERE m.tenant_id=$1 AND m.product_id=$2 ORDER BY m.created_at DESC,m.id DESC LIMIT $3`);
      const contracts = await query(`SELECT c.id,c.tenant_id AS "tenantId",c.product_id AS "productId",c.source_id AS "sourceId",c.subscription_id AS "subscriptionId",
        c.invoice_id AS "invoiceId",c.write_binding_id AS "writeBindingId",c.binding_generation AS "bindingGeneration",c.mapping_id AS "mappingId",
        c.period_start AS "periodStart",c.period_end AS "periodEnd",c.created_at AS "createdAt" ${contractJoins}
        WHERE c.tenant_id=$1 AND c.product_id=$2 ORDER BY c.created_at DESC,c.id DESC LIMIT $3`);
      const evidence = await query(`SELECT e.id,e.tenant_id AS "tenantId",e.product_id AS "productId",e.contract_id AS "contractId",e.invoice_id AS "invoiceId",
        e.state,e.outcome,e.started_at AS "startedAt",e.observed_at AS "observedAt",e.expires_at AS "expiresAt" ${contractJoins}
        JOIN fmcc_atende_license_payment_evidence e ON e.tenant_id=c.tenant_id AND e.product_id=c.product_id AND e.contract_id=c.id AND e.invoice_id=c.invoice_id
        WHERE c.tenant_id=$1 AND c.product_id=$2 AND NOT EXISTS (SELECT 1 FROM fmcc_atende_license_payment_evidence newer
          WHERE newer.tenant_id=e.tenant_id AND newer.contract_id=e.contract_id AND newer.sequence>e.sequence)
        ORDER BY e.sequence DESC LIMIT $3`);
      const outboxes = await query(`SELECT o.id,o.tenant_id AS "tenantId",o.product_id AS "productId",o.contract_id AS "contractId",o.subscription_id AS "subscriptionId",o.invoice_id AS "invoiceId",
        o.command_id AS "commandId",o.license_id AS "licenseId",o.state,o.attempts,o.created_at AS "createdAt",o.updated_at AS "updatedAt",o.lease_until AS "leaseUntil",
        o.last_error AS "lastError",o.body_sha256 AS "bodySha256",o.receipt,
        jsonb_build_object('command_tenant_id',wb.tenant_id,'command_product_id',wb.product_id,'command_source_id',wb.source_id,'customer_id',wb.customer_id,
          'customer_binding_id',wb.customer_binding_id,'subscription_id',wb.subscription_id,'local_tenant_id',wb.local_tenant_id,
          'write_binding_id',wb.binding_id,'binding_generation',wb.generation) AS "receiptScope" ${contractJoins} ${outboxJoin}
        WHERE c.tenant_id=$1 AND c.product_id=$2 ORDER BY o.updated_at DESC,o.id DESC LIMIT $3`);
      const deliveryTotals = (await client.query<AtendeLicenseConsoleRawRow>(`SELECT o.tenant_id AS "tenantId",o.product_id AS "productId",o.state,count(*) AS count
        ${contractJoins} ${outboxJoin} WHERE c.tenant_id=$1 AND c.product_id=$2 GROUP BY o.tenant_id,o.product_id,o.state`, [tenantId, productId])).rows;
      await client.query('COMMIT');
      return { product, asOf: product.asOf, sources, subscriptions, invoices, plans, bindings, mappings, contracts, evidence, outboxes, deliveryTotals };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
}
