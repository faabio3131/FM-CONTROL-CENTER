import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "@/infrastructure/db/schema";
import { AtendeLicensePreflightService } from "@/application/billing/atende-license-preflight-service";
import type { PostgresAtendeLicensePreflightRepository } from "@/infrastructure/billing/postgres-atende-license-preflight-repository";

// Opt in only to a disposable database. The dedicated Billing CI runs this
// file explicitly; a general suite skip is not evidence for PostgreSQL.
const url = process.env.FMCC_BILLING_INTEGRATION_DATABASE_URL ||
  (process.env.FMCC_ATENDE_PREFLIGHT_PG_TEST === "YES" ? process.env.DATABASE_URL : "");
const tenants = new Set<string>();
const queries: string[] = [];
let pool: pg.Pool;
let repository: PostgresAtendeLicensePreflightRepository;
let service: AtendeLicensePreflightService;

async function fixture(tenantId = "c04-preflight-" + randomUUID()) {
  tenants.add(tenantId);
  const productId = (await pool.query("INSERT INTO fmcc_product_definition(tenant_id,slug,name) VALUES ($1,'atendevendeia','Synthetic C04') RETURNING id", [tenantId])).rows[0].id as string;
  const customerId = (await pool.query("INSERT INTO fmcc_billing_customer(tenant_id,external_customer_id) VALUES ($1,$2) RETURNING id", [tenantId, "sensitive-payer-" + randomUUID()])).rows[0].id as string;
  const bindingId = (await pool.query("INSERT INTO fmcc_billing_customer_binding(tenant_id,product_id,customer_id,external_tenant_id) VALUES ($1,$2,$3,$4) RETURNING id", [tenantId, productId, customerId, "local-" + randomUUID()])).rows[0].id as string;
  const gatewayId = (await pool.query("INSERT INTO fmcc_billing_gateway_account(tenant_id,provider,environment,label,secret_ref,status) VALUES ($1,'asaas','sandbox','Synthetic C04','vault://synthetic/preflight','enabled') RETURNING id", [tenantId])).rows[0].id as string;
  await pool.query("INSERT INTO fmcc_billing_product_plan(tenant_id,product_id,plan_code,name,interval,amount_minor,status) VALUES ($1,$2,'BASIC','Synthetic basic','monthly',1000,'active')", [tenantId, productId]);
  const subscriptionId = (await pool.query("INSERT INTO fmcc_billing_subscription(tenant_id,product_id,customer_id,plan_code,status,paid_through) VALUES ($1,$2,$3,'BASIC','active','2099-12-01T00:00:00Z') RETURNING id", [tenantId, productId, customerId])).rows[0].id as string;
  const invoiceId = (await pool.query("INSERT INTO fmcc_billing_invoice(tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor,status,period_end) VALUES ($1,$2,$3,$4,$5,1000,'paid','2099-12-01T00:00:00Z') RETURNING id", [tenantId, productId, customerId, subscriptionId, gatewayId])).rows[0].id as string;
  await pool.query("INSERT INTO fmcc_billing_provider_payment(tenant_id,invoice_id,gateway_account_id,external_payment_id,status) VALUES ($1,$2,$3,$4,'received')", [tenantId, invoiceId, gatewayId, "sensitive-payment-" + randomUUID()]);
  return { tenantId, productId, customerId, bindingId, gatewayId, subscriptionId, invoiceId };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function context(f: Fixture) {
  vi.stubEnv("FM_COMMAND_PLATFORM_ORGANIZATION_ID", f.tenantId);
  return { tenantId: f.tenantId, userId: "synthetic-operator", role: "owner" as const, correlationId: "synthetic-c04" };
}
const selector = (f: Fixture) => ({ productId: f.productId, subscriptionId: f.subscriptionId, invoiceId: f.invoiceId });
const tables = ["fmcc_billing_audit_event", "fmcc_billing_vende_license_outbox", "fmcc_billing_provider_payment", "fmcc_billing_invoice",
  "fmcc_billing_subscription", "fmcc_billing_product_plan", "fmcc_billing_customer_binding", "fmcc_billing_gateway_account", "fmcc_billing_customer", "fmcc_product_definition"];
async function databaseSnapshot(tenantId: string) {
  const result: Record<string, unknown> = {};
  for (const table of tables) result[table] = (await pool.query(`SELECT * FROM ${table} WHERE tenant_id=$1 ORDER BY id`, [tenantId])).rows;
  return result;
}

describe.skipIf(!url)("Atende C04 preflight on real disposable PostgreSQL", () => {
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) ||
      !["/fmcc", "/fmcc_billing_ci", "/fmcc_c04_test"].includes(parsed.pathname) || process.env.NODE_ENV !== "test") {
      throw new Error("isolated_postgres_required");
    }
    vi.stubEnv("DATABASE_URL", url!);
    if (!process.env.BETTER_AUTH_SECRET) vi.stubEnv("BETTER_AUTH_SECRET", "synthetic-c04-preflight-auth-not-a-real-secret");
    pool = new pg.Pool({ connectionString: url, max: 5, allowExitOnIdle: true });
    const { PostgresAtendeLicensePreflightRepository: Repository } = await import("@/infrastructure/billing/postgres-atende-license-preflight-repository");
    repository = new Repository(drizzle(pool, { schema, logger: { logQuery: query => queries.push(query) } }));
    service = new AtendeLicensePreflightService(repository);
  });
  afterEach(async () => {
    for (const tenantId of tenants) for (const table of tables) await pool.query(`DELETE FROM ${table} WHERE tenant_id=$1`, [tenantId]);
    tenants.clear(); queries.length = 0;
  });
  afterAll(async () => { vi.unstubAllEnvs(); await pool?.end(); });

  it("reads paid/received rows without settlement inference or any mutation", async () => {
    const f = await fixture(), before = await databaseSnapshot(f.tenantId);
    const view = await service.inspect(context(f), selector(f));
    expect(view).toMatchObject({ verdict: "incomplete", deliveryEligible: false, licenseGranted: false, financialSettlementVerified: false });
    expect(view.binding?.bindingId).toBe(f.bindingId);
    expect(view.checks.find(check => check.code === "canonical_settlement")?.status).toBe("not_proven");
    expect(await databaseSnapshot(f.tenantId)).toEqual(before);
    expect(queries.some(query => /begin.*repeatable read.*read only/i.test(query))).toBe(true);
    const serialized = JSON.stringify(await repository.read(f.tenantId, selector(f)));
    expect(serialized).not.toMatch(/sensitive-payer|sensitive-payment|vault:|secretRef|externalPaymentId|externalCustomerId/);
  });

  it("prevents every foreign selector from exposing the other organization's chain", async () => {
    const a = await fixture(), b = await fixture();
    const ownContext = context(a);
    await expect(service.inspect(ownContext, selector(b))).rejects.toThrow("atende_preflight_denied");
    await expect(service.listCandidates(ownContext, b.productId)).rejects.toThrow("atende_preflight_denied");
    const foreignInvoice = await service.inspect(ownContext, { ...selector(a), invoiceId: b.invoiceId });
    expect(foreignInvoice.checks.find(check => check.code === "commercial_invoice")?.status).toBe("missing");
    expect(JSON.stringify(foreignInvoice)).not.toContain(b.customerId);
    expect(JSON.stringify(foreignInvoice)).not.toContain(b.bindingId);
    const foreignSubscription = await repository.read(a.tenantId, { ...selector(a), subscriptionId: b.subscriptionId });
    expect(foreignSubscription.subscription).toBeNull();
    expect(foreignSubscription.customer).toBeNull();
    expect(foreignSubscription.bindings).toEqual([]);
  });

  it("does not substitute a different subscription's invoice or a different gateway's payment", async () => {
    const f = await fixture(), ctx = context(f);
    const otherSubscriptionId = (await pool.query("INSERT INTO fmcc_billing_subscription(tenant_id,product_id,customer_id,plan_code,status) VALUES ($1,$2,$3,'BASIC','pending') RETURNING id", [f.tenantId, f.productId, f.customerId])).rows[0].id as string;
    const absent = await service.inspect(ctx, { ...selector(f), subscriptionId: otherSubscriptionId });
    expect(absent.checks.find(check => check.code === "commercial_invoice")?.status).toBe("missing");
    const secondGateway = (await pool.query("INSERT INTO fmcc_billing_gateway_account(tenant_id,provider,environment,label,secret_ref,status) VALUES ($1,'asaas','sandbox','Second synthetic C04','vault://synthetic/other','enabled') RETURNING id", [f.tenantId])).rows[0].id as string;
    const before = await databaseSnapshot(f.tenantId);
    // Migration 0030 prevents the invalid state at the database boundary.
    await expect(pool.query("UPDATE fmcc_billing_provider_payment SET gateway_account_id=$1 WHERE tenant_id=$2 AND invoice_id=$3", [secondGateway, f.tenantId, f.invoiceId]))
      .rejects.toMatchObject({ code: "23503", constraint: "fmcc_billing_payment_invoice_gateway_fk" });
    expect(await databaseSnapshot(f.tenantId)).toEqual(before);
    const preserved = await service.inspect(ctx, selector(f));
    expect(preserved.deliveryEligible).toBe(false);
    expect(preserved.financialSettlementVerified).toBe(false);
    expect(JSON.stringify(preserved)).not.toContain(secondGateway);
    // Retain a real missing-payment negative, not a fabricated inconsistent row.
    await pool.query("DELETE FROM fmcc_billing_provider_payment WHERE tenant_id=$1 AND invoice_id=$2", [f.tenantId, f.invoiceId]);
    const missing = await service.inspect(ctx, selector(f));
    expect(missing.checks.find(check => check.code === "payment_record")?.status).toBe("missing");
    expect(missing.deliveryEligible).toBe(false);
  });

  it("detects removed bindings, revoked gateways and inactive native products; rejects the old product", async () => {
    const f = await fixture(), ctx = context(f);
    await pool.query("DELETE FROM fmcc_billing_customer_binding WHERE tenant_id=$1 AND id=$2", [f.tenantId, f.bindingId]);
    await pool.query("UPDATE fmcc_billing_gateway_account SET status='revoked' WHERE tenant_id=$1 AND id=$2", [f.tenantId, f.gatewayId]);
    await pool.query("UPDATE fmcc_product_definition SET status='inactive' WHERE tenant_id=$1 AND id=$2", [f.tenantId, f.productId]);
    const view = await service.inspect(ctx, selector(f));
    expect(view.binding).toBeNull();
    expect(view.verdict).toBe("inconsistent");
    expect(view.checks.find(check => check.code === "customer_tenant_binding")?.status).toBe("missing");
    expect(view.checks.find(check => check.code === "payment_gateway")?.status).toBe("inconsistent");
    await pool.query("UPDATE fmcc_product_definition SET slug='vendeatendeia',status='active' WHERE tenant_id=$1 AND id=$2", [f.tenantId, f.productId]);
    await expect(service.inspect(ctx, selector(f))).rejects.toThrow("atende_preflight_denied");
  });

  it("lists only the requested product's bounded invoices and signals truncation", async () => {
    const f = await fixture(), foreign = await fixture(), ctx = context(f);
    for (let n = 0; n < 50; n++) await pool.query("INSERT INTO fmcc_billing_invoice(tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor,status) VALUES ($1,$2,$3,$4,$5,1000,'pending')", [f.tenantId, f.productId, f.customerId, f.subscriptionId, f.gatewayId]);
    const before = await databaseSnapshot(f.tenantId);
    const view = await service.listCandidates(ctx, f.productId);
    expect(view.items).toHaveLength(50);
    expect(view.truncated).toBe(true);
    expect(view.items.every(item => item.subscriptionId === f.subscriptionId)).toBe(true);
    expect(JSON.stringify(view)).not.toContain(foreign.invoiceId);
    expect(JSON.stringify(view)).not.toMatch(/secretRef|externalPaymentId|externalCustomerId|sensitive-/);
    expect(await databaseSnapshot(f.tenantId)).toEqual(before);
  });

  it("keeps one repeatable snapshot while a commercial change commits between its reads", async () => {
    const f = await fixture(), blocker = await pool.connect();
    let pending: ReturnType<PostgresAtendeLicensePreflightRepository["read"]> | undefined;
    try {
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE fmcc_billing_customer_binding IN ACCESS EXCLUSIVE MODE");
      const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      pending = repository.read(f.tenantId, selector(f));
      const until = Date.now() + 5000;
      let blocked = false;
      while (Date.now() < until) {
        const waiters = await pool.query("SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid)) AND query LIKE '%fmcc_billing_customer_binding%'", [pid]);
        if (waiters.rowCount) { blocked = true; break; }
        await delay(10);
      }
      expect(blocked).toBe(true);
      await blocker.query("INSERT INTO fmcc_billing_product_plan(tenant_id,product_id,plan_code,name,interval,amount_minor,status) VALUES ($1,$2,'NEXT','Synthetic next','monthly',2000,'active')", [f.tenantId, f.productId]);
      // Mutate a row that the pending reader has NOT reached yet. A weaker
      // READ COMMITTED transaction would incorrectly combine BASIC from its
      // first subscription read with this newly inactive BASIC plan.
      await blocker.query("UPDATE fmcc_billing_product_plan SET status='inactive' WHERE tenant_id=$1 AND product_id=$2 AND plan_code='BASIC'", [f.tenantId, f.productId]);
      await blocker.query("UPDATE fmcc_billing_subscription SET plan_code='NEXT' WHERE tenant_id=$1 AND id=$2", [f.tenantId, f.subscriptionId]);
      await blocker.query("COMMIT");
      const prior = await pending;
      expect(prior.subscription?.planCode).toBe("BASIC");
      expect(prior.plan?.planCode).toBe("BASIC");
      expect(prior.plan?.status).toBe("active");
      const current = await repository.read(f.tenantId, selector(f));
      expect(current.subscription?.planCode).toBe("NEXT");
      expect(current.plan?.planCode).toBe("NEXT");
    } finally {
      await blocker.query("ROLLBACK"); blocker.release(); await pending?.catch(() => {});
    }
  }, 10_000);
});
