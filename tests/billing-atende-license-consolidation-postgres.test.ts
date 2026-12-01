import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as waitForSessionClose } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
const retired = ["fmcc_atende_license_contract", "fmcc_atende_license_outbox", "fmcc_atende_license_payment_evidence",
  "fmcc_atende_license_plan_mapping", "fmcc_atende_license_write_binding"];
const native = ["mapping", "binding", "decision", "outbox"].map(name => "fmcc_atende_native_license_" + name);
const journal = JSON.parse(readFileSync(resolve("drizzle/meta/_journal.json"), "utf8")) as {
  entries: { idx: number; tag: string; when: number; version: string; breakpoints: boolean }[];
};
const consolidation = readFileSync(resolve("drizzle/0028_atende_native_license_consolidation.sql"), "utf8");
let admin: pg.Pool, pool: pg.Pool;
const databaseName = "fmcc_c04_migration_" + randomUUID().replaceAll("-", "");

async function migrate(sql: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const statement of sql.split("--> statement-breakpoint").filter(part => part.trim())) await client.query(statement);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

describe.skipIf(!databaseUrl)("C04 published0027 to consolidated0028 — isolated PostgreSQL", () => {
  beforeAll(async () => {
    const parsed = new URL(databaseUrl);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !["/fmcc", "/fmcc_billing_ci"].includes(parsed.pathname) ||
      process.env.NODE_ENV !== "test") throw Error("isolated_postgres_required");
    admin = new pg.Pool({ connectionString: databaseUrl, max: 1, allowExitOnIdle: true });
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    parsed.pathname = "/" + databaseName;
    pool = new pg.Pool({ connectionString: parsed.toString(), max: 3, allowExitOnIdle: true });
    for (const migration of journal.entries.filter(entry => entry.idx <= 27)) {
      await migrate(readFileSync(resolve("drizzle", migration.tag + ".sql"), "utf8"));
    }
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
    if (admin) {
      try {
        // pg-pool can resolve end() before the server has finished closing its
        // last idle socket. FORCE at this point can emit an asynchronous 57P01
        // after all assertions passed. Observe actual session removal instead;
        // never kill a connection or suppress an unhandled database error.
        const deadline = Date.now() + 5_000;
        for (;;) {
          const sessions = await admin.query<{ count: number }>(
            "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=$1", [databaseName]);
          if (sessions.rows[0].count === 0) break;
          if (Date.now() >= deadline) throw Error("isolated_migration_sessions_did_not_close");
          await waitForSessionClose(25);
        }
        await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
      }
      finally { await admin.end(); }
    }
  }, 10_000);

  it("preserves the exact previously published migration and snapshot", () => {
    const digest = (path: string) => createHash("sha256").update(readFileSync(resolve(path))).digest("hex");
    expect(digest("drizzle/0027_atende_native_paid_license.sql")).toBe("1838ac5cc20f141955f5465f8667ffb48888d913587d0aa3bd06ec218670556a");
    expect(digest("drizzle/meta/0027_snapshot.json")).toBe("6feee22d29f784dcfe41324166e6ed5eada51eb24b12577aa877eda61edf79e8");
    expect(journal.entries.find(entry => entry.idx === 27)).toEqual({ idx: 27, version: "7", when: 1796089978743,
      tag: "0027_atende_native_paid_license", breakpoints: true });
  });

  it("rolls back consolidation when the old authority has records and leaves them unchanged", async () => {
    const tenant = "migration-synthetic-" + randomUUID(), product = randomUUID(), source = randomUUID(), plan = randomUUID(), mapping = randomUUID();
    await pool.query("INSERT INTO fmcc_product_definition(id,tenant_id,slug,name) VALUES($1,$2,'atendevendeia','Synthetic migration')", [product, tenant]);
    await pool.query(`INSERT INTO fmcc_source_definition(id,tenant_id,product_id,name,source_type,authoritative_domain,sync_mode,mapping_version)
      VALUES($1,$2,$3,'Synthetic legacy source','atendevendeia-commercial-v1','commercial','pull','atendevendeia-commercial-v1')`, [source, tenant, product]);
    await pool.query(`INSERT INTO fmcc_billing_product_plan(id,tenant_id,product_id,plan_code,name,interval,amount_minor)
      VALUES($1,$2,$3,'SYNTHETIC_R1','Synthetic','monthly',1000)`, [plan, tenant, product]);
    await pool.query(`INSERT INTO fmcc_atende_license_plan_mapping(id,tenant_id,product_id,source_id,commercial_plan_id,
      commercial_plan_code,mapping_revision,offer_revision,billing_interval,amount_minor,currency,plan_code,catalog_version,
      catalog_sha256,canonical_catalog,source_ref,actor_id)
      VALUES($1,$2,$3,$4,$5,'SYNTHETIC_R1',1,1,'monthly',1000,'BRL','BASIC','atendevendeia.t12.v1',$6,'{}','synthetic:migration','synthetic-owner')`,
    [mapping, tenant, product, source, plan, "b4af217b5a9d0ad7907bb3d79e6d7ac335242937e526bcfd08d07dc1045be918"]);
    const before = (await pool.query("SELECT to_jsonb(m) value FROM fmcc_atende_license_plan_mapping m WHERE id=$1", [mapping])).rows[0].value;
    await expect(migrate(consolidation)).rejects.toThrow("ATENDE_C04_EXPLICIT_RECONCILIATION_REQUIRED");
    expect((await pool.query("SELECT to_jsonb(m) value FROM fmcc_atende_license_plan_mapping m WHERE id=$1", [mapping])).rows[0].value).toEqual(before);
    for (const table of native) expect((await pool.query("SELECT to_regclass($1) value", [table])).rows[0].value).toBeNull();
    expect((await pool.query("SELECT count(*)::int n FROM pg_trigger WHERE tgname='fmcc_atende_native_retired_candidate_guard'")).rows[0].n).toBe(0);
    // Only the synthetic fixture is removed, before a separate empty-state transition.
    await pool.query("DELETE FROM fmcc_atende_license_plan_mapping WHERE id=$1", [mapping]);
  });

  it("consolidates an empty old authority and rejects every future old-runtime write", async () => {
    await migrate(consolidation);
    for (const table of native) expect((await pool.query("SELECT to_regclass($1) value", [table])).rows[0].value).toBe(table);
    for (const table of retired) {
      expect((await pool.query(`SELECT count(*)::int n FROM ${table}`)).rows[0].n).toBe(0);
      for (const sql of [`INSERT INTO ${table} DEFAULT VALUES`, `UPDATE ${table} SET tenant_id=tenant_id`,
        `DELETE FROM ${table}`, `TRUNCATE TABLE ${table} CASCADE`]) {
        await expect(pool.query(sql)).rejects.toThrow("ATENDE_C04_FIRST_PAID_CANDIDATE_RETIRED");
      }
    }
    expect((await pool.query("SELECT count(*)::int n FROM pg_trigger WHERE tgname='fmcc_atende_native_retired_candidate_guard'")).rows[0].n).toBe(5);
  });
});
