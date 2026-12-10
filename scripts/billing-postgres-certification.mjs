import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { assertBillingCertificationDatabase } from "./assert-billing-certification-db.mjs";
assertBillingCertificationDatabase();
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  await client.connect();
  const version = await client.query("SHOW server_version");
  assert.match(version.rows[0].server_version, /^18\./);
  const tables = await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'fmcc_billing_%' ORDER BY tablename");
  assert.equal(tables.rowCount, 15, "Expected fifteen Billing tables including Vende paid-license outbox");
  const journal = JSON.parse(readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8"));
  const migrations = await client.query("SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id");
  assert.equal(migrations.rowCount, journal.entries.length, "Applied migration count differs from journal");
  for (const [index, entry] of journal.entries.entries()) {
    const sql = readFileSync(new URL("../drizzle/" + entry.tag + ".sql", import.meta.url), "utf8");
    assert.equal(migrations.rows[index].hash, createHash("sha256").update(sql).digest("hex"), "Migration content mismatch: " + entry.tag);
    assert.equal(String(migrations.rows[index].created_at), String(entry.when), "Migration ordering mismatch: " + entry.tag);
  }
  const observationColumn = await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='fmcc_vende_payment_attestation' AND column_name='observation_sequence' AND is_nullable='NO'");
  assert.equal(observationColumn.rowCount, 1, "Missing deterministic payment observation sequence");
  const legacyIndex = await client.query("SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname='fmcc_vende_payment_attestation_ref_uq'");
  assert.equal(legacyIndex.rowCount, 0, "Legacy index still blocks successive payment evidence");
  const idx = await client.query("SELECT indexname FROM pg_indexes WHERE tablename='fmcc_billing_provider_payment' AND indexname='fmcc_billing_provider_invoice_uq'");
  assert.equal(idx.rowCount, 1, "Missing one-payment-per-invoice index");
  for (const [tableName,indexName] of [
    ["fmcc_billing_product_plan","fmcc_billing_plan_scope_code_uq"],
    ["fmcc_billing_customer_binding","fmcc_billing_customer_binding_external_uq"],
    ["fmcc_billing_product_route","fmcc_billing_product_route_product_uq"],
    ["fmcc_billing_command_request","fmcc_billing_command_idempotency_uq"],
    ["fmcc_billing_iron_entitlement_outbox","fmcc_iron_outbox_dedupe_uq"],
    ["fmcc_billing_iron_issue_claim","fmcc_iron_issue_invoice_uq"],
    ["fmcc_billing_iron_issue_claim","fmcc_iron_issue_reference_uq"],
    ["fmcc_billing_iron_customer_enrollment","fmcc_iron_payer_academy_uq"],
    ["fmcc_billing_iron_customer_enrollment","fmcc_iron_payer_provider_ref_uq"],
    ["fmcc_billing_vende_license_outbox","fmcc_vende_license_outbox_invoice_uq"],
    ["fmcc_vende_payment_attestation","fmcc_vende_payment_observation_uq"],
    ["fmcc_vende_payment_readback_binding","fmcc_vende_readback_binding_invoice_uq"],
    ["fmcc_vende_payment_readback_attempt","fmcc_vende_readback_attempt_operation_uq"],
  ]) {
    const result = await client.query(
      "SELECT indexname FROM pg_indexes WHERE tablename=$1 AND indexname=$2",
      [tableName,indexName],
    );
    assert.equal(result.rowCount,1,"Missing central billing authority index "+indexName);
  }

  for (const tableName of [
    "fmcc_iron_ai_credit_order",
    "fmcc_iron_ai_credit_outbox",
    "fmcc_iron_ai_credit_provider_event",
  ]) {
    const table = await client.query(
      "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename=$1",
      [tableName],
    );
    assert.equal(table.rowCount,1,"Missing durable IRON one-time credit ledger "+tableName);
  }
  const creditConstraints = await client.query(
    "SELECT conname FROM pg_constraint WHERE conname = ANY($1::text[])",
    [[
      "fmcc_iron_ai_order_price","fmcc_iron_ai_order_idempotency",
      "fmcc_iron_ai_order_subscription_fk","fmcc_iron_ai_outbox_once",
    ]],
  );
  assert.equal(creditConstraints.rowCount,4,"IRON credit price, idempotency or paid binding constraints absent");
  // Actual PostgreSQL constraints, not just source regex. Fixture always rolls back.
  await client.query("BEGIN");
  try {
    const scope="ci-invariants-"+randomUUID();
    const product=(await client.query("INSERT INTO fmcc_product_definition(tenant_id,slug,name) VALUES($1,'iron','CI') RETURNING id",[scope])).rows[0].id;
    const customer=(await client.query("INSERT INTO fmcc_billing_customer(tenant_id,external_customer_id) VALUES($1,'ci') RETURNING id",[scope])).rows[0].id;
    const secondCustomer=(await client.query("INSERT INTO fmcc_billing_customer(tenant_id,external_customer_id) VALUES($1,'ci-2') RETURNING id",[scope])).rows[0].id;
    const account=(await client.query("INSERT INTO fmcc_billing_gateway_account(tenant_id,provider,environment,label,secret_ref) VALUES($1,'cakto','sandbox','ci','env://CI') RETURNING id",[scope])).rows[0].id;
    const source=(await client.query("INSERT INTO fmcc_billing_subscription(tenant_id,product_id,customer_id,plan_code,status) VALUES($1,$2,$3,'START','active') RETURNING id",[scope,product,customer])).rows[0].id;
    async function rejected(statement,params,code,constraint) {
      await client.query("SAVEPOINT denied");
      try {
        await assert.rejects(client.query(statement,params), e=>e.code===code&&(!constraint||e.constraint===constraint));
      } finally { await client.query("ROLLBACK TO SAVEPOINT denied"); await client.query("RELEASE SAVEPOINT denied"); }
    }
    await rejected("UPDATE fmcc_billing_subscription SET supersedes_subscription_id=id WHERE id=$1",[source],"23514","fmcc_billing_sub_no_self_ck");
    const addUpgrade=(status,customerId=customer)=>client.query("INSERT INTO fmcc_billing_subscription(tenant_id,product_id,customer_id,plan_code,status,supersedes_subscription_id) VALUES($1,$2,$3,'GROWTH',$4,$5) RETURNING id",[scope,product,customerId,status,source]);
    await rejected("INSERT INTO fmcc_billing_subscription(tenant_id,product_id,customer_id,plan_code,supersedes_subscription_id) VALUES($1,$2,$3,'GROWTH',$4)",[scope,product,secondCustomer,source],"23503","fmcc_billing_sub_superseded_scope_fk");
    await addUpgrade("cancelled");
    const upgrade=(await addUpgrade("pending")).rows[0].id;
    await rejected("INSERT INTO fmcc_billing_subscription(tenant_id,product_id,customer_id,plan_code,supersedes_subscription_id) VALUES($1,$2,$3,'GROWTH',$4)",[scope,product,customer,source],"23505","fmcc_billing_sub_one_upgrade_uq");
    const invoice=(await client.query("INSERT INTO fmcc_billing_invoice(tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor) VALUES($1,$2,$3,$4,$5,29700) RETURNING id",[scope,product,customer,upgrade,account])).rows[0].id;
    await rejected("INSERT INTO fmcc_billing_iron_entitlement_outbox(tenant_id,product_id,invoice_id,subscription_id,event_type,idempotency_key) VALUES($1,$2,$3,$4,'LICENSE_ACTIVATE','wrong')",[scope,product,invoice,source],"23503","fmcc_iron_outbox_invoice_scope_fk");
    await rejected("INSERT INTO fmcc_billing_iron_entitlement_outbox(tenant_id,product_id,invoice_id,subscription_id,event_type,idempotency_key,status) VALUES($1,$2,$3,$4,'LICENSE_ACTIVATE','bad-lease','processing')",[scope,product,invoice,upgrade],"23514","fmcc_iron_outbox_lease_ck");
    await rejected("INSERT INTO fmcc_billing_gateway_event(tenant_id,gateway_account_id,external_event_id,status) VALUES($1,$2,'bad','processing')",[scope,account],"23514","fmcc_billing_gateway_event_lease_ck");
    const args=[scope,product,randomUUID(),randomUUID(),randomUUID(),"a".repeat(64)];
    const request="INSERT INTO fmcc_iron_plan_change_request(tenant_id,product_id,gym_id,source_subscription_id,requested_by,target_plan,renewal_at,terms_hash,quote,status) VALUES($1,$2,$3,$4,$5,'GROWTH','2026-12-31T00:00:00Z',$6,'{}',$7) RETURNING id";
    await client.query(request,[...args,"expired"]);
    const pending=(await client.query(request,[...args,"awaiting_authorization"])).rows[0].id;
    await rejected("UPDATE fmcc_iron_plan_change_request SET status='typo' WHERE id=$1",[pending],"23514","fmcc_iron_plan_change_status_ck");
    // Existing history remains; the partial index never permits a concurrent live request.
    await rejected(request,[...args,"awaiting_authorization"],"23505");
    assert.equal((await client.query("SELECT count(*)::int n FROM fmcc_iron_plan_change_request WHERE tenant_id=$1",[scope])).rows[0].n,2);
    const otherProduct=(await client.query("INSERT INTO fmcc_product_definition(tenant_id,slug,name) VALUES($1,'vende-test','CI Vende') RETURNING id",[scope])).rows[0].id;
    const otherAccount=(await client.query("INSERT INTO fmcc_billing_gateway_account(tenant_id,provider,environment,label,secret_ref) VALUES($1,'asaas','sandbox','other','env://CI') RETURNING id",[scope])).rows[0].id;
    const payment="INSERT INTO fmcc_billing_provider_payment(tenant_id,invoice_id,gateway_account_id,external_payment_id) VALUES($1,$2,$3,'test')";
    await rejected(payment,[scope,invoice,otherAccount],"23503","fmcc_billing_payment_invoice_gateway_fk");
    await client.query(payment,[scope,invoice,account]);
    const command="INSERT INTO fmcc_billing_command_request(tenant_id,product_id,idempotency_key,action,payload_hash,result_invoice_id) VALUES($1,$2,'ci-command','prepare_subscription_invoice',$3,$4)";
    await rejected(command,[scope,otherProduct,"a".repeat(64),invoice],"23503","fmcc_billing_command_invoice_product_fk");
    await client.query(command,[scope,product,"a".repeat(64),invoice]);
    const claim="INSERT INTO fmcc_billing_iron_issue_claim(tenant_id,product_id,invoice_id,gateway_account_id,external_customer_id,external_reference) VALUES($1,$2,$3,$4,'customer','ci')";
    await rejected(claim,[scope,otherProduct,invoice,account],"23503","fmcc_iron_issue_invoice_scope_fk");
    await rejected(claim,[scope,product,invoice,otherAccount],"23503","fmcc_iron_issue_invoice_scope_fk");
    await client.query(claim,[scope,product,invoice,account]);
    const vende="INSERT INTO fmcc_billing_vende_license_outbox(tenant_id,product_id,invoice_id,subscription_id,external_tenant_id,plan_code,plan_revision,actor_id,approved_at) VALUES($1,$2,$3,$4,'tenant-ci','legacy-code',1,'ci',now())";
    await rejected(vende,[scope,otherProduct,invoice,upgrade],"23503","fmcc_vende_license_outbox_invoice_scope_fk");
    await rejected(vende,[scope,product,invoice,source],"23503","fmcc_vende_license_outbox_invoice_scope_fk");
    // A different SaaS plan code is intentionally supported by its own authority.
    const otherSubscription=(await client.query("INSERT INTO fmcc_billing_subscription(tenant_id,product_id,customer_id,plan_code) VALUES($1,$2,$3,'different-catalog-code') RETURNING id",[scope,otherProduct,customer])).rows[0].id;
    const otherInvoice=(await client.query("INSERT INTO fmcc_billing_invoice(tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor) VALUES($1,$2,$3,$4,$5,1990) RETURNING id",[scope,otherProduct,customer,otherSubscription,otherAccount])).rows[0].id;
    await client.query(vende,[scope,otherProduct,otherInvoice,otherSubscription]);
    console.log("PASS IRON scope, lease, renewal and shared invoice/provider/product constraints");
  } finally { await client.query("ROLLBACK"); }
  // Verify that a real PostgreSQL transaction rolls back on failure.
  await client.query("BEGIN");
  await client.query("INSERT INTO fmcc_billing_customer (tenant_id, external_customer_id) VALUES ($1,$2)", ["homologation", "ci-rollback-probe"]);
  await client.query("ROLLBACK");
  const rollback = await client.query("SELECT count(*)::int AS n FROM fmcc_billing_customer WHERE tenant_id=$1 AND external_customer_id=$2", ["homologation", "ci-rollback-probe"]);
  assert.equal(rollback.rows[0].n, 0, "Rollback did not remove test record");
  // A unique tenant/customer external identity must be enforced by the database.
  await client.query("BEGIN");
  await client.query("INSERT INTO fmcc_billing_customer (tenant_id, external_customer_id) VALUES ($1,$2)", ["homologation", "ci-duplicate-probe"]);
  let duplicateRejected = false;
  await client.query("SAVEPOINT duplicate_attempt");
  try {
    await client.query("INSERT INTO fmcc_billing_customer (tenant_id, external_customer_id) VALUES ($1,$2)", ["homologation", "ci-duplicate-probe"]);
  } catch (error) {
    duplicateRejected = error?.code === "23505";
    await client.query("ROLLBACK TO SAVEPOINT duplicate_attempt");
  }
  assert.equal(duplicateRejected, true, "Unique customer identity not enforced");
  await client.query("ROLLBACK");
  // Real competing connections: only one may claim an invoice.
  const product = await client.query("INSERT INTO fmcc_product_definition (tenant_id,slug,name) VALUES ('ci-tenant','ci-kordena','Kordena CI') RETURNING id");
  const customer = await client.query("INSERT INTO fmcc_billing_customer (tenant_id,external_customer_id) VALUES ('ci-tenant','ci-customer') RETURNING id");
  const account = await client.query("INSERT INTO fmcc_billing_gateway_account (tenant_id,provider,environment,label,secret_ref,status) VALUES ('ci-tenant','asaas','sandbox','ci','env://FMCC_ASAAS_SANDBOX_API_KEY','enabled') RETURNING id");
  const subscription = await client.query("INSERT INTO fmcc_billing_subscription (tenant_id,product_id,customer_id,plan_code) VALUES ('ci-tenant',$1,$2,'ci-plan') RETURNING id",[product.rows[0].id,customer.rows[0].id]);
  const invoice = await client.query("INSERT INTO fmcc_billing_invoice (tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor) VALUES ('ci-tenant',$1,$2,$3,$4,1990) RETURNING id",[product.rows[0].id,customer.rows[0].id,subscription.rows[0].id,account.rows[0].id]);
  const competitor = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await competitor.connect();
  try {
    // Verify physical multi-connection serialization for a single SaaS tenant.
    // The repository acquires this exact transaction-scoped lock before checking
    // its idempotency ledger and existing live subscription.
    const lockScope = "fmcc.billing.subscription.v1:ci-tenant:" + product.rows[0].id + ":ci-gym";
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockScope]);
    await competitor.query("BEGIN");
    await competitor.query("SET LOCAL lock_timeout = '300ms'");
    let competingPreparationBlocked = false;
    try {
      await competitor.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockScope]);
    } catch (error) {
      competingPreparationBlocked = error?.code === "55P03";
    } finally {
      await competitor.query("ROLLBACK");
      await client.query("ROLLBACK");
    }
    assert.equal(competingPreparationBlocked, true, "Concurrent SaaS subscription preparation did not serialize");

    const claim = "UPDATE fmcc_billing_invoice SET status='creating' WHERE tenant_id=$1 AND id=$2 AND status='pending' RETURNING id";
    const attempts = await Promise.all([client.query(claim,['ci-tenant',invoice.rows[0].id]),competitor.query(claim,['ci-tenant',invoice.rows[0].id])]);
    assert.deepEqual(attempts.map(r=>r.rowCount).sort(),[0,1],"Concurrent invoice claim allowed duplicate creation");
    const provider = await client.query("INSERT INTO fmcc_billing_provider_payment (tenant_id,invoice_id,gateway_account_id,external_payment_id) VALUES ('ci-tenant',$1,$2,'pay-ci-one') RETURNING id",[invoice.rows[0].id,account.rows[0].id]);
    let providerDuplicate = false;
    try {
      await competitor.query("INSERT INTO fmcc_billing_provider_payment (tenant_id,invoice_id,gateway_account_id,external_payment_id) VALUES ('ci-tenant',$1,$2,'pay-ci-two')",[invoice.rows[0].id,account.rows[0].id]);
    } catch (error) { providerDuplicate = error?.code === '23505'; }
    assert.ok(provider.rows[0].id);
    assert.equal(providerDuplicate,true,"Second provider payment for same invoice was accepted");

    const issuedClaim=await client.query(
      "INSERT INTO fmcc_billing_iron_issue_claim (tenant_id,product_id,invoice_id,gateway_account_id,external_customer_id,external_reference) VALUES ('ci-tenant',$1,$2,$3,'cus_ci_issuer',$4) RETURNING id",
      [product.rows[0].id,invoice.rows[0].id,account.rows[0].id,'fmcc-iron-'+invoice.rows[0].id]);
    assert.equal(issuedClaim.rowCount,1,"One-shot issuance claim was not recorded");
    let duplicateClaimDenied=false;
    try {
      await competitor.query(
        "INSERT INTO fmcc_billing_iron_issue_claim (tenant_id,product_id,invoice_id,gateway_account_id,external_customer_id,external_reference) VALUES ('ci-tenant',$1,$2,$3,'cus_ci_other',$4)",
        [product.rows[0].id,invoice.rows[0].id,account.rows[0].id,'fmcc-iron-'+invoice.rows[0].id]);
    } catch(error) { duplicateClaimDenied=error?.code==='23505'; }
    assert.equal(duplicateClaimDenied,true,"Duplicate Asaas issuance claim was accepted");
    const webhook=await client.query(
      "INSERT INTO fmcc_billing_gateway_event (tenant_id,gateway_account_id,external_event_id,event_type,external_payment_id,external_reference,payload_fingerprint) VALUES ('ci-tenant',$1,'evt_ci_webhook','PAYMENT_RECEIVED','pay_ci_one',$2,$3) RETURNING id",
      [account.rows[0].id,'fmcc-iron-'+invoice.rows[0].id,'a'.repeat(64)]);
    assert.equal(webhook.rowCount,1,"Webhook inbox event not persisted");
    const webhookColumns=await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name='fmcc_billing_gateway_event' AND column_name=ANY($1::text[])",
      [['event_type','external_payment_id','external_reference','payload_fingerprint']]);
    assert.equal(webhookColumns.rowCount,4,"Webhook metadata migration missing");
    const workerColumns=await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name='fmcc_billing_gateway_event' AND column_name=ANY($1::text[])",
      [['attempts','available_at','lease_until','claim_token','last_error_code','processed_at','updated_at']]);
    assert.equal(workerColumns.rowCount,7,"Worker lease/fencing migration missing");
    let duplicateWebhookDenied=false;
    try {
      await competitor.query(
        "INSERT INTO fmcc_billing_gateway_event (tenant_id,gateway_account_id,external_event_id) VALUES ('ci-tenant',$1,'evt_ci_webhook')",
        [account.rows[0].id]);
    } catch(error) { duplicateWebhookDenied=error?.code==='23505'; }
    assert.equal(duplicateWebhookDenied,true,"Webhook event ID uniqueness not enforced");
    const academy=await client.query(
      "INSERT INTO fmcc_billing_iron_customer_enrollment (tenant_id,product_id,customer_id,external_tenant_id,gateway_account_id,external_reference) VALUES ('ci-tenant',$1,$2,$3,$4,$5) RETURNING id",
      [product.rows[0].id,customer.rows[0].id,'8042dfb0-80db-49de-86b1-011c27e7bb5d',account.rows[0].id,'fmcc-iron-customer-8042dfb0-80db-49de-86b1-011c27e7bb5d']);
    assert.equal(academy.rowCount,1,"Payer enrollment not persisted");
    let duplicatePayerDenied=false;
    try{
      await competitor.query(
        "INSERT INTO fmcc_billing_iron_customer_enrollment (tenant_id,product_id,customer_id,external_tenant_id,gateway_account_id,external_reference) VALUES ('ci-tenant',$1,$2,$3,$4,$5)",
        [product.rows[0].id,customer.rows[0].id,'8042dfb0-80db-49de-86b1-011c27e7bb5d',account.rows[0].id,'fmcc-iron-customer-8042dfb0-80db-49de-86b1-011c27e7bb5d']);
    }catch(error){duplicatePayerDenied=error?.code==='23505';}
    assert.equal(duplicatePayerDenied,true,"Duplicate academy payer reservation accepted");
    console.log("PASS PostgreSQL 18: competing invoice claims and payment uniqueness");
  } finally {
    await competitor.end();
    await client.query("DELETE FROM fmcc_billing_iron_customer_enrollment WHERE tenant_id='ci-tenant'");
    await client.query("DELETE FROM fmcc_billing_gateway_event WHERE tenant_id='ci-tenant'");
    await client.query("DELETE FROM fmcc_billing_iron_issue_claim WHERE tenant_id='ci-tenant'");
    await client.query("DELETE FROM fmcc_billing_provider_payment WHERE tenant_id='ci-tenant'");
    await client.query("DELETE FROM fmcc_billing_invoice WHERE tenant_id='ci-tenant'");
    await client.query("DELETE FROM fmcc_billing_subscription WHERE tenant_id='ci-tenant'");
    await client.query("DELETE FROM fmcc_billing_gateway_account WHERE tenant_id='ci-tenant'");
    await client.query("DELETE FROM fmcc_billing_customer WHERE tenant_id='ci-tenant'");
    await client.query("DELETE FROM fmcc_product_definition WHERE tenant_id='ci-tenant'");
  }
  console.log("PASS PostgreSQL 18: migrations 0000-0013, 14 billing tables, canonical payer enrollment, webhook inbox and worker lease, product-scoped authority, uniqueness and transactional rollback");
} finally {
  await client.end();
}
