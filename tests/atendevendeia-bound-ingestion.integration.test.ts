import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, pool } from "@/infrastructure/db/client";
import { canonicalFacts, productDefinitions, sourceDefinitions } from "@/infrastructure/db/platform-schema";
import { PostgresCanonicalFactRepository, PostgresSourceRepository } from "@/infrastructure/integration/postgres-repositories";
import type { BoundCanonicalFactBatch, ConnectorFact } from "@/domain/integration/contracts";
import { ATENDEVENDEIA_COMMERCIAL_SECRET_REF, ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE } from "@/domain/integration/atendevendeia-read-contract";

// Runs only against the suite's disposable PostgreSQL database. No runtime
// secrets, SaaS network calls, operational migrations or billing writes.
const tenants = new Set<string>();
afterEach(async () => {
  for (const tenantId of tenants) {
    await db.delete(canonicalFacts).where(eq(canonicalFacts.tenantId, tenantId));
    await db.delete(sourceDefinitions).where(eq(sourceDefinitions.tenantId, tenantId));
    await db.delete(productDefinitions).where(eq(productDefinitions.tenantId, tenantId));
  }
  tenants.clear();
});

async function fixture(): Promise<BoundCanonicalFactBatch> {
  const tenantId = "it-atende-bound-" + randomUUID(); tenants.add(tenantId);
  const [product] = await db.insert(productDefinitions).values({ tenantId, slug: "atendevendeia", name: "Synthetic AtendeVendeIA" }).returning();
  const expectedSource = await new PostgresSourceRepository().create(tenantId, {
    productId: product.id, name: "Synthetic native commercial read", sourceType: ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE,
    authoritativeDomain: "commercial", mappingVersion: ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE, syncMode: "pull",
    secretRef: ATENDEVENDEIA_COMMERCIAL_SECRET_REF, config: { baseUrl: "https://atende.example.test" }, freshnessSeconds: 300,
  });
  return { tenantId, expectedSource, correlationId: "synthetic-bound-read", facts: [1, 2].map(n => ({
    externalId: `subscription-${n}`, factType: "atendevendeia.subscription.snapshot", payload: { external_id: `subscription-${n}` },
    sourceTimestamp: new Date("2026-11-30T12:00:00.000Z"),
  })) };
}
async function stored(tenantId: string) {
  return db.select().from(canonicalFacts).where(eq(canonicalFacts.tenantId, tenantId));
}

/** Observe actual PostgreSQL lock waiting, not a timing guess about promises. */
async function waitForBlockedBy(blockerPid: number, relation: string): Promise<number> {
  const until = Date.now() + 4000;
  while (Date.now() < until) {
    const result = await pool.query<{ pid: number }>(
      "select pid from pg_stat_activity where $1::int = any(pg_blocking_pids(pid)) and query like $2",
      [blockerPid, `%${relation}%`],
    );
    if (result.rows.length > 0) return result.rows[0].pid;
    await delay(10);
  }
  throw new Error("Expected a PostgreSQL row/table lock wait");
}

describe("AtendeVendeIA atomic native ingestion in PostgreSQL", () => {
  it("deduplicates a full batch while preserving tenant/product/source provenance", async () => {
    const input = await fixture(), repository = new PostgresCanonicalFactRepository();
    expect(await repository.ingestBoundBatch(input)).toBe(2);
    expect(await repository.ingestBoundBatch(input)).toBe(0);
    const rows = await stored(input.tenantId);
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.productId === input.expectedSource.productId && row.sourceId === input.expectedSource.id &&
      row.mappingVersion === input.expectedSource.mappingVersion && row.provenance.correlationId === input.correlationId)).toBe(true);
    await expect(repository.ingestBoundBatch({ ...input, tenantId: "foreign-tenant" })).rejects.toThrow("source_binding_denied");
  });

  it("refuses inactive products even for an empty pull", async () => {
    const input = await fixture();
    await db.update(productDefinitions).set({ status: "inactive" }).where(eq(productDefinitions.id, input.expectedSource.productId!));
    await expect(new PostgresCanonicalFactRepository().ingestBoundBatch({ ...input, facts: [] })).rejects.toThrow("source_binding_denied");
    expect(await stored(input.tenantId)).toHaveLength(0);
  });

  it("rolls back the entire batch if any fact cannot be stored", async () => {
    const input = await fixture();
    const invalid = { ...input.facts[1], factType: null } as unknown as ConnectorFact;
    await expect(new PostgresCanonicalFactRepository().ingestBoundBatch({ ...input, facts: [input.facts[0], invalid] })).rejects.toThrow();
    expect(await stored(input.tenantId)).toHaveLength(0);
  });

  it("observes a product revocation that commits while ingestion waits for its lock", async () => {
    const input = await fixture(), writer = await pool.connect();
    let batch: Promise<{ error?: unknown; count?: number }> | undefined;
    try {
      await writer.query("begin");
      await writer.query("select id from fmcc_product_definition where tenant_id=$1 and id=$2 for update", [input.tenantId, input.expectedSource.productId]);
      const pid = (await writer.query<{ pid: number }>("select pg_backend_pid() pid")).rows[0].pid;
      batch = new PostgresCanonicalFactRepository().ingestBoundBatch(input).then(count => ({ count }), error => ({ error }));
      await waitForBlockedBy(pid, "fmcc_product_definition");
      await writer.query("update fmcc_product_definition set status='inactive' where tenant_id=$1 and id=$2", [input.tenantId, input.expectedSource.productId]);
      await writer.query("commit");
      const outcome = await batch;
      expect(outcome.error).toMatchObject({ message: "integration.atendevendeia_source_binding_denied" });
      expect(await stored(input.tenantId)).toHaveLength(0);
    } finally {
      await writer.query("rollback"); writer.release(); await batch;
    }
  }, 10_000);

  it("observes a source rebinding that commits after the remote read and before its write lock", async () => {
    const input = await fixture(), writer = await pool.connect();
    let batch: Promise<{ error?: unknown; count?: number }> | undefined;
    try {
      await writer.query("begin");
      await writer.query("select id from fmcc_source_definition where tenant_id=$1 and id=$2 for update", [input.tenantId, input.expectedSource.id]);
      const pid = (await writer.query<{ pid: number }>("select pg_backend_pid() pid")).rows[0].pid;
      batch = new PostgresCanonicalFactRepository().ingestBoundBatch(input).then(count => ({ count }), error => ({ error }));
      await waitForBlockedBy(pid, "fmcc_source_definition");
      await writer.query("update fmcc_source_definition set config=$1 where tenant_id=$2 and id=$3",
        [{ baseUrl: "https://changed.example.test" }, input.tenantId, input.expectedSource.id]);
      await writer.query("commit");
      expect((await batch).error).toMatchObject({ message: "integration.atendevendeia_source_binding_denied" });
      expect(await stored(input.tenantId)).toHaveLength(0);
    } finally {
      await writer.query("rollback"); writer.release(); await batch;
    }
  }, 10_000);

  it("holds the authority locks until every fact commits and admits no later batch after revocation", async () => {
    const input = await fixture(), blocker = await pool.connect(), revoker = await pool.connect();
    let batch: Promise<number> | undefined, revoke: Promise<unknown> | undefined;
    try {
      await blocker.query("begin");
      await blocker.query("lock table fmcc_canonical_fact in access exclusive mode");
      const blockerPid = (await blocker.query<{ pid: number }>("select pg_backend_pid() pid")).rows[0].pid;
      batch = new PostgresCanonicalFactRepository().ingestBoundBatch(input);
      // The insert is now blocked, after both source/product SHARE locks exist.
      const ingestionPid = await waitForBlockedBy(blockerPid, "fmcc_canonical_fact");
      await revoker.query("begin");
      revoke = revoker.query("update fmcc_product_definition set status='inactive' where tenant_id=$1 and id=$2",
        [input.tenantId, input.expectedSource.productId]);
      await waitForBlockedBy(ingestionPid, "fmcc_product_definition");
      await blocker.query("commit");
      expect(await batch).toBe(2);
      await revoke; await revoker.query("commit");
      await expect(new PostgresCanonicalFactRepository().ingestBoundBatch({ ...input,
        facts: [{ ...input.facts[0], externalId: "after-revocation" }] })).rejects.toThrow("source_binding_denied");
      expect(await stored(input.tenantId)).toHaveLength(2);
    } finally {
      await blocker.query("rollback"); blocker.release();
      await batch?.catch(() => {}); await revoke?.catch(() => {});
      await revoker.query("rollback"); revoker.release();
    }
  }, 15_000);
});
